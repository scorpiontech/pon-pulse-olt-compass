import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bucketRates } from "../src/api/app.js";
import { loadApiConfig, loadWorkerConfig, parseUplinks } from "../src/config.js";
import { decodeValue } from "../src/driver/snmp.js";
import { anonymize } from "../src/tools/anonymize.js";
import { buildOnuOfflineAlarm, classifyOnuOfflineReason, sanitizeSyslogPayload } from "../src/worker/alarms.js";
import { capabilitiesFor } from "../src/worker/capabilities.js";
import { OltQueue } from "../src/worker/queue.js";
import { checkWriteSettings, renderCommands, serviceTemplates } from "../src/driver/templates.js";
import { serviceCapabilityId } from "../src/operations/plan.js";
import { nextDelayS } from "../src/worker/scheduler.js";

const root = path.resolve(import.meta.dirname, "../..");

describe.skipIf(!existsSync(path.join(root, "src/lib/olt/types.ts")))("contrato", () => {
  it("o contrato do backend é idêntico ao do frontend (rode scripts/sync-contract.sh)", () => {
    const read = (p: string) => readFileSync(path.join(root, p), "utf8");
    expect(read("backend/src/contract/types.ts")).toBe(read("src/lib/olt/types.ts"));
    expect(read("backend/src/contract/traffic.ts")).toBe(read("src/lib/olt/traffic.ts").replace('from "./types";', 'from "./types.js";'));
  });
});

describe("fila da OLT", () => {
  it("pedido de operador passa à frente do lote sem interromper a tarefa em voo", async () => {
    const q = new OltQueue();
    const order: string[] = [];
    let release!: () => void;
    const first = q.push("low", () => new Promise<void>((r) => (release = () => (order.push("lote 1 fim"), r()))));
    const second = q.push("low", async () => void order.push("lote 2"));
    const urgent = q.push("high", async () => void order.push("pedido"));
    order.push("pedido enfileirado");
    release();
    await Promise.all([first, second, urgent]);
    expect(order).toEqual(["pedido enfileirado", "lote 1 fim", "pedido", "lote 2"]);
  });

  it("uma tarefa que falha não trava a fila", async () => {
    const q = new OltQueue();
    await expect(q.push("low", async () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect(await q.push("low", async () => 7)).toBe(7);
  });
});

describe("recuo dos coletores", () => {
  it("dobra a espera a cada falha, até 15 minutos", () => {
    expect(nextDelayS(60, 0)).toBe(60);
    expect(nextDelayS(60, 1)).toBe(120);
    expect(nextDelayS(60, 3)).toBe(480);
    expect(nextDelayS(60, 10)).toBe(900);
  });
});

describe("agrupamento de tráfego", () => {
  const p = (min: number, rx: number | null, gap: string | null = null) => ({ t: new Date(Date.UTC(2026, 0, 1, 0, min)).toISOString(), rxBps: rx, txBps: rx, gapReason: gap });
  it("faz a média só das amostras válidas e mantém lacuna como null", () => {
    const out = bucketRates([p(0, 100), p(1, 300), p(5, null, "Redução ou reinício de contador"), p(16, 50)], 300_000);
    expect(out.map((x) => x.rxBps)).toEqual([200, null, null, 50]);
    expect(out[1]?.gapReason).toBe("Redução ou reinício de contador");
    expect(out[2]?.gapReason).toBe("Amostras ausentes");
  });
});

describe("SNMP", () => {
  it("Counter64 vira bigint sem perder precisão", () => {
    expect(decodeValue({ type: 70, value: Buffer.from("f9ccd8a1c5080000", "hex") })).toBe(18_000_000_000_000_000_000n);
    expect(decodeValue({ type: 129, value: null })).toBeNull();
  });
});

describe("configuração", () => {
  const base = { DATABASE_URL: "postgres://x", OLT_HOST: "192.0.2.10", SNMP_USER: "ro", SNMP_AUTH_KEY: "12345678", SNMP_PRIV_KEY: "12345678" };
  it("leituras por Telnet e CPU começam desligadas; escritas nunca são habilitadas", () => {
    const cfg = loadWorkerConfig(base);
    expect(cfg).toMatchObject({ CAP_INVENTORY: false, CAP_OPTICS: false, CAP_CPU: false, CAP_UPLINK: true });
    const caps = capabilitiesFor(loadWorkerConfig({ ...base, CAP_INVENTORY: "true", CAP_OPTICS: "true", OLT_TELNET_USER: "u", OLT_TELNET_PASSWORD: "p" }));
    expect(caps.filter((c) => c.kind === "write").every((c) => c.state === "disabled" && c.reason)).toBe(true);
    expect(caps.find((c) => c.id === "onu_state")?.state).toBe("unverified");
  });
  it("escala de CPU é explícita, preserva percentual direto e rejeita divisores arbitrários", () => {
    expect(loadWorkerConfig(base).SNMP_CPU_DIVISOR).toBe(1);
    expect(loadWorkerConfig({ ...base, SNMP_CPU_DIVISOR: "100" }).SNMP_CPU_DIVISOR).toBe(100);
    for (const value of ["0", "10", "-100", "abc"]) {
      expect(() => loadWorkerConfig({ ...base, SNMP_CPU_DIVISOR: value })).toThrow();
    }
  });
  it("exige SNMPv3 authPriv completo e credenciais para o que estiver ligado", () => {
    expect(() => loadWorkerConfig({ ...base, SNMP_PRIV_KEY: "" })).toThrow(/authPriv/);
    expect(() => loadWorkerConfig({ ...base, CAP_INVENTORY: "true" })).toThrow(/Telnet/);
    expect(() => loadWorkerConfig({ ...base, CAP_CPU: "true" })).toThrow(/SNMP_CPU_OID/);
    expect(() => loadApiConfig({ DATABASE_URL: "postgres://x" })).toThrow(/PUBLIC_ORIGIN/);
  });
  it("status começa desligado, exige inventário e publica a fonte validada quando ligado", () => {
    expect(loadWorkerConfig(base).CAP_ONU_STATE).toBe(false);
    expect(() => loadWorkerConfig({ ...base, CAP_ONU_STATE: "true" })).toThrow("CAP_ONU_STATE exige CAP_INVENTORY");
    const cfg = loadWorkerConfig({ ...base, CAP_ONU_STATE: "true", CAP_INVENTORY: "true", OLT_TELNET_USER: "u", OLT_TELNET_PASSWORD: "p" });
    expect(capabilitiesFor(cfg).find((c) => c.id === "onu_state")).toMatchObject({ state: "verified", source: "Telnet: show authorization", reason: null });
  });
  it("eventos de queda começam desligados, exigem CAP_ONU_STATE e publicam cobertura das regras validadas", () => {
    expect(loadWorkerConfig(base).CAP_ONU_EVENTS).toBe(false);
    expect(() => loadWorkerConfig({ ...base, CAP_ONU_EVENTS: "true", CAP_INVENTORY: "true", OLT_TELNET_USER: "u", OLT_TELNET_PASSWORD: "p" })).toThrow("CAP_ONU_EVENTS exige CAP_ONU_STATE");
    const cfg = loadWorkerConfig({ ...base, CAP_ONU_EVENTS: "true", CAP_ONU_STATE: "true", CAP_INVENTORY: "true", OLT_TELNET_USER: "u", OLT_TELNET_PASSWORD: "p" });
    const cap = capabilitiesFor(cfg).find((c) => c.id === "alarm_events");
    expect(cap).toMatchObject({ state: "verified", source: "Telnet: show onu state", reason: null });
    expect(cap?.label).toContain("Perda de sinal (LOS)");
    expect(cap?.label).toContain("ONU inativa");
  });
  it("interpreta o mapeamento de uplinks", () => {
    expect(parseUplinks("XGE 1=xge0/1|Uplink 10G porta 1; GE 1=ge0/1")).toEqual([
      { name: "XGE 1", ifMatch: "xge0/1", physicalPort: "Uplink 10G porta 1" },
      { name: "GE 1", ifMatch: "ge0/1", physicalPort: "GE 1" },
    ]);
    expect(() => parseUplinks("sem-igual")).toThrow();
  });
});

describe("anonimização de capturas", () => {
  it("troca seriais, MACs e IPs mantendo o formato", () => {
    const out = anonymize("1 3 1 ONU-B1 FHTT1234ABCD 00:1A:2B:3C:4D:5E 10.20.30.40");
    expect(out).not.toMatch(/FHTT1234ABCD|00:1A:2B|10\.20\.30\.40/);
    expect(out).toMatch(/^1 3 1 ONU-B1 ANON[0-9A-F]{8} /);
    expect(anonymize("x FHTT1234ABCD")).toBe(anonymize("x FHTT1234ABCD"));
  });

  it("mascara as colunas de senha e de identificação lógica das tabelas", () => {
    const table = ["No  OnuType     PhyId        PhyPwd     LogicId    LogicPwd  Why", "--- ----------- ------------ ---------- ---------- --------- ---", "1   5506-01-A1  FHTT1234ABCD 123456789  cliente7   s3nha     1", "2   5506-01-A1  FHTT1234ABCE                                 1", "", "Command executes success."].join("\n");
    const out = anonymize(table).split("\n");
    expect(out[2]).toMatch(/^1   5506-01-A1  ANON[0-9A-F]{8} \*\*\*        \*\*\*        \*\*\*       1$/);
    expect(out.join("\n")).not.toMatch(/123456789|cliente7|s3nha/);
    expect(out[3]).not.toContain("***");
    expect(out[5]).toBe("Command executes success.");
  });
});


describe("sequência PPPoE sem Wi-Fi", () => {
  it("não usa fallback de Wi-Fi e tem capacidade independente", () => {
    const cfg = loadWorkerConfig({ DATABASE_URL: "postgresql://test", OLT_HOST: "127.0.0.1", CAP_UPLINK: "false", CAP_AGENT_UPTIME: "false" });
    expect(serviceTemplates(cfg, "router", "manual")).toEqual({ write: "", read: "", expect: "" });
    expect(serviceCapabilityId("router", "manual")).toBe("service_router_manual");
    const configured = { ...cfg, OLT_WRITE_SERVICE_ROUTER_MANUAL: "onu wan-cfg {onu} vlan {vlan} user {pppoe_user} pass {pppoe_password}", OLT_READ_SERVICE_ROUTER: "show onu wan-service {frame}/{slot}/{pon} {onu}", OLT_READ_SERVICE_ROUTER_EXPECT_MANUAL: "wan vlan: {vlan}" };
    expect(serviceTemplates(configured, "router", "manual").expect).toBe("wan vlan: {vlan}");
    const cmds = renderCommands(serviceTemplates(configured, "router", "manual").write, { frame: 1, slot: 1, pon: 1, onu: 3, vlan: 3001, pppoe_user: "teste@gtech", pppoe_password: "Teste123" });
    expect(cmds).toEqual(["onu wan-cfg 3 vlan 3001 user teste@gtech pass Teste123"]);
    expect(cmds.some((c) => c.includes("wifi"))).toBe(false);
  });
});

describe("alarmes de queda da ONU e filtro do syslog", () => {
  it("classifica Onu loss, Onu inactive e preserva motivo desconhecido com evidência original", () => {
    expect(classifyOnuOfflineReason("Onu loss")).toEqual({ type: "LOS", typeLabel: "Perda de sinal (LOS)", severity: "major" });
    expect(classifyOnuOfflineReason("Onu inactive")).toEqual({ type: "ONU_INACTIVE", typeLabel: "ONU inativa (possível queda de energia)", severity: "major" });
    expect(classifyOnuOfflineReason("Onu deregister")).toEqual({ type: "ONU_OFFLINE", typeLabel: "Queda da ONU (Onu deregister)", severity: "major" });

    const signal = buildOnuOfflineAlarm(1, 42, "1/1/1", 2, "ITBSF1A6F900", { no: 1, reason: "Onu inactive", lastOffTime: "2026-12-30 09:44:45", lastOnTime: "2026-12-30 09:25:46" });
    expect(signal).toMatchObject({
      dedupKey: "onu_state:onu:42:offline",
      entityId: "onu_42",
      type: "ONU_INACTIVE",
      scopeLabel: "ONU 1/1/1:2 · ITBSF1A6F900",
      source: "Telnet: show onu state",
    });
    expect(signal.evidence).toContain('"Onu inactive"');
    expect(signal.evidence).toContain("2026-12-30 09:44:45");
  });

  it("ignora linhas [M12] de auditoria da CLI e mascara segredos nas demais linhas de syslog", () => {
    expect(sanitizeSyslogPayload("<14>Dec 30 09:40:00 OLT [M12][PL]172.17.17.14|gepon|onu wifi connection 2 wpakey MinhaSenha123")).toBeNull();
    const kept = sanitizeSyslogPayload("<14>Dec 30 09:40:00 OLT onu wan-cfg 2 proxy disable cliente@gtech Segredo99 wpakey ChaveWifi");
    expect(kept).not.toBeNull();
    expect(kept).not.toContain("Segredo99");
    expect(kept).not.toContain("ChaveWifi");
    expect(kept).toContain("cliente@gtech ***");
    expect(kept).toContain("wpakey ***");
  });
});
