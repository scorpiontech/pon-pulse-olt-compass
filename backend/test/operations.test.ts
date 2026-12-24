import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/api/app.js";
import { loadWorkerConfig, type WorkerConfig } from "../src/config.js";
import { parseDiscovery } from "../src/driver/an6001.js";
import { DeviceError, ParseError, TransportError, ValidationError } from "../src/driver/errors.js";
import type { CommandRunner } from "../src/driver/telnet.js";
import { checkWriteSettings, renderCommands, renderPattern, serviceTemplates } from "../src/driver/templates.js";
import { capabilitiesFor, publishCapabilities } from "../src/worker/capabilities.js";
import { collectInventory } from "../src/worker/collectors.js";
import { nextOperation, runOperation, type OperationDeps } from "../src/worker/operations.js";
import { createTestDb, createUser, ORIGIN, TEST_DB, type TestDb } from "./helpers.js";

const PASSWORD = "senha-de-teste-123";
// Sequências sintéticas, só para os testes: não representam a sintaxe homologada do firmware.
const WRITE_ENV = {
  DATABASE_URL: "x",
  OLT_HOST: "192.0.2.1",
  CAP_UPLINK: "false",
  CAP_AGENT_UPTIME: "false",
  CAP_INVENTORY: "true",
  CAP_DISCOVERY: "true",
  OLT_TELNET_USER: "u",
  OLT_TELNET_PASSWORD: "p",
  OLT_CLI_DISCOVERY: "show discovery {frame}/{slot}/{pon}",
  WRITE_HOMOLOGATION_REF: "TESTE-SINTETICO-0001",
  OLT_READ_AUTH_MODE: "show auth-mode {frame}/{slot}/{pon}",
  OLT_READ_AUTH_MODE_EXPECT: "auth mode\\s*:\\s*phy-id",
  OLT_WRITE_AUTHORIZE: "whitelist add phy-id {serial} type {model} slot {slot} pon {pon} onuid {onu}",
  OLT_WRITE_SERVICE: "interface pon {frame}/{slot}/{pon};onu service {onu} vlan {vlan} lan {lan};exit",
  OLT_WRITE_DEAUTHORIZE: "no onu service {pon} {onu};no whitelist phy-id {serial} pon {pon} onuid {onu}",
  OLT_WRITE_SAVE: "save",
  OLT_READ_SERVICE: "show onu service {pon} {onu}",
  OLT_READ_SERVICE_EXPECT: "^onu {onu} vlan \\d+",
  OLT_READ_PERSISTENCE: "show saved {pon}",
  OLT_READ_PERSISTENCE_EXPECT: "saved: yes",
};
// Tipos de serviço opcionais (também sintéticos).
const ROUTER_ENV = {
  OLT_WRITE_SERVICE_ROUTER: "interface pon {frame}/{slot}/{pon};onu wan-cfg {onu} vlan {vlan} user {pppoe_user} pass {pppoe_password};onu wifi {onu} ssid {wifi_ssid} key {wifi_password};onu wifi5g {onu} ssid {wifi_ssid_5g} key {wifi_password};exit",
  OLT_READ_SERVICE_ROUTER: "show onu wan {pon} {onu}",
  OLT_READ_SERVICE_ROUTER_EXPECT: "^onu {onu} pppoe {pppoe_user}$",
};
// Mesma ONT com rádio só de 2,4 GHz: a sequência não leva o comando do 5 GHz.
const ROUTER_2G_ENV = {
  OLT_WRITE_SERVICE_ROUTER_2G: "interface pon {frame}/{slot}/{pon};onu wan-cfg {onu} vlan {vlan} user {pppoe_user} pass {pppoe_password};onu wifi {onu} ssid {wifi_ssid} key {wifi_password};exit",
};
const VEIP_ENV = {
  OLT_WRITE_SERVICE_VEIP: "interface pon {frame}/{slot}/{pon};onu veip {onu} vlan {vlan};exit",
  OLT_READ_SERVICE_VEIP: "show onu veip {pon} {onu}",
  OLT_READ_SERVICE_VEIP_EXPECT: "^onu {onu} veip {vlan}$",
};
const CUSTOMER = { pppoeUser: "cliente.teste@gtech", pppoePassword: "Pppoe$Segredo-1", wifiSsid: "Casa_Teste", wifiSsid5g: "Casa_Teste_5G", wifiPassword: "Wifi$Segredo-2" };
const workerCfg = (over: Record<string, string> = {}): WorkerConfig => loadWorkerConfig({ ...WRITE_ENV, CAP_PROVISION: "true", CAP_DEPROVISION: "true", ...over });

/** OLT sintética em memória: mantém whitelist, descobertas, serviços e gravação, com falhas injetáveis. */
class FakeOlt implements CommandRunner {
  whitelist = new Map<number, { serial: string; model: string }>();
  discovered = new Map<string, string>();
  services = new Map<number, number>();
  wan = new Map<number, string>();
  veip = new Map<number, number>();
  saved = true;
  /** Texto a mais na leitura do serviço (ex.: linhas de Wi-Fi e PPPoE de uma ONT roteada). */
  serviceNote = "";
  firmware = "RP1300-IB";
  /** Resposta completa de show version, quando o teste precisa do formato por placa. */
  versionText: string | null = null;
  authMode = "phy-id";
  sent: string[] = [];
  /** Falha única por prefixo de comando: recusa, queda antes do efeito ou queda depois do efeito. */
  faults = new Map<string, "refuse" | "drop_before" | "drop_after" | "unreadable">();
  /** Quantas leituras da whitelist voltam vazias depois de uma remoção (resposta ilegível, não lista vazia). */
  blankAfterRemoval = 0;
  private removed = false;

  close() {}
  async exec(command: string): Promise<string> {
    this.sent.push(command);
    const hit = [...this.faults.keys()].find((k) => command.startsWith(k));
    const fault = hit ? this.faults.get(hit) : undefined;
    if (hit && fault !== "unreadable") this.faults.delete(hit);
    if (fault === "refuse") throw new DeviceError(`A OLT recusou o comando "${command}": % Invalid parameter`);
    if (fault === "drop_before") throw new TransportError("Conexão Telnet encerrada pela OLT.", "closed", true);
    if (fault === "unreadable") throw new TransportError("Timeout aguardando resposta da OLT.", "timeout", true);
    const out = this.apply(command);
    if (fault === "drop_after") throw new TransportError("Conexão Telnet encerrada pela OLT.", "closed", true);
    return out;
  }
  private apply(c: string): string {
    let m: RegExpExecArray | null;
    if (c === "show version") return this.versionText ?? `Product Name     : AN6001-G16\nSoftware Version : ${this.firmware}`;
    if (/^show whitelist phy-id 1\/1\/3$/.test(c)) {
      if (this.removed && this.blankAfterRemoval > 0) {
        this.blankAfterRemoval -= 1;
        return "";
      }
      const rows = [...this.whitelist.entries()].sort((a, b) => a[0] - b[0]).map(([id, e]) => `1     3    ${id}    ${e.model}   ${e.serial}`);
      return ["Slot  Pon  Onu  Type     Phy-ID", "----  ---  ---  -------  ------------", ...rows, `Total: ${rows.length}`].join("\n");
    }
    if (c === "show discovery 1/1/3") return ["Phy-ID        Type", ...[...this.discovered.entries()].map(([s, t]) => `${s}  ${t}`)].join("\n");
    if (c === "show auth-mode 1/1/3") return `auth mode : ${this.authMode}`;
    if ((m = /^whitelist add phy-id (\S+) type (\S+) slot 1 pon 3 onuid (\d+)$/.exec(c))) {
      this.whitelist.set(Number(m[3]), { serial: m[1] as string, model: m[2] as string });
      this.discovered.delete(m[1] as string);
      this.saved = false;
      return "";
    }
    if (c === "interface pon 1/1/3" || c === "exit") return "";
    if ((m = /^onu service (\d+) vlan (\d+) lan \d+$/.exec(c))) {
      this.services.set(Number(m[1]), Number(m[2]));
      this.saved = false;
      return "";
    }
    if ((m = /^onu wan-cfg (\d+) vlan \d+ user (\S+) pass \S+$/.exec(c))) {
      this.wan.set(Number(m[1]), m[2] as string);
      return "";
    }
    if (/^onu wifi(?:5g)? \d+ ssid \S+ key \S+$/.test(c)) return "";
    if ((m = /^show onu wan 3 (\d+)$/.exec(c))) return this.wan.has(Number(m[1])) ? `onu ${m[1]} pppoe ${this.wan.get(Number(m[1]))}` : "no wan configured";
    if ((m = /^onu veip (\d+) vlan (\d+)$/.exec(c))) {
      this.veip.set(Number(m[1]), Number(m[2]));
      return "";
    }
    if ((m = /^show onu veip 3 (\d+)$/.exec(c))) return this.veip.has(Number(m[1])) ? `onu ${m[1]} veip ${this.veip.get(Number(m[1]))}` : "no veip configured";
    if ((m = /^show onu service 3 (\d+)$/.exec(c))) return this.services.has(Number(m[1])) ? `onu ${m[1]} vlan ${this.services.get(Number(m[1]))}${this.serviceNote}` : "no service configured";
    if ((m = /^no onu service 3 (\d+)$/.exec(c))) {
      this.services.delete(Number(m[1]));
      return "";
    }
    if ((m = /^no whitelist phy-id (\S+) pon 3 onuid (\d+)$/.exec(c))) {
      this.whitelist.delete(Number(m[2]));
      this.removed = true;
      this.saved = false;
      return "";
    }
    if (c === "save") {
      this.saved = true;
      return "";
    }
    if (c === "show saved 3") return `saved: ${this.saved ? "yes" : "no"}`;
    throw new DeviceError(`A OLT recusou o comando "${c}": % Unknown command.`);
  }
  writes() {
    return this.sent.filter((c) => !c.startsWith("show") && c !== "exit" && !c.startsWith("interface"));
  }
}

describe("sequências e liberação de escrita", () => {
  it("escritas ficam desligadas por padrão e cada tipo é liberado separadamente", () => {
    const off = capabilitiesFor(loadWorkerConfig({ ...WRITE_ENV }));
    expect(off.filter((c) => c.kind === "write").every((c) => c.state === "disabled")).toBe(true);
    const only = capabilitiesFor(workerCfg({ CAP_DEPROVISION: "false" }));
    expect(only.find((c) => c.id === "provision")?.state).toBe("verified");
    expect(only.find((c) => c.id === "deprovision")?.state).toBe("disabled");
    expect(only.find((c) => c.id === "batch")?.state).toBe("disabled");
  });
  it("não liga escrita sem registro de homologação, sem sequências ou sem alvo único", () => {
    expect(() => workerCfg({ WRITE_HOMOLOGATION_REF: "" })).toThrow(/WRITE_HOMOLOGATION_REF/);
    expect(() => workerCfg({ OLT_WRITE_AUTHORIZE: "" })).toThrow(/OLT_WRITE_AUTHORIZE/);
    expect(() => workerCfg({ OLT_WRITE_DEAUTHORIZE: "no whitelist all" })).toThrow(/\{onu\}/);
    expect(() => workerCfg({ CAP_DISCOVERY: "false" })).toThrow(/CAP_DISCOVERY/);
    expect(checkWriteSettings(workerCfg())).toEqual([]);
  });
  it("sequência dual band antiga não pode ignorar o nome digitado para o 5 GHz", () => {
    expect(() => workerCfg({ ...ROUTER_ENV, OLT_WRITE_SERVICE_ROUTER: ROUTER_ENV.OLT_WRITE_SERVICE_ROUTER.replace("{wifi_ssid_5g}", "{wifi_ssid}") })).toThrow(/wifi_ssid_5g/);
  });
  it("valores do alvo são validados antes de montar o comando", () => {
    const v = { frame: 1, slot: 1, pon: 3, onu: 5, serial: "SYNT00000A01", model: "ONU-B1" };
    expect(renderCommands("a {serial} {onu};b {pon}", v)).toEqual(["a SYNT00000A01 5", "b 3"]);
    expect(() => renderCommands("a {serial}", { ...v, serial: "X;reboot" })).toThrow(ValidationError);
    expect(() => renderCommands("a {onu}", { ...v, onu: 129 })).toThrow(ValidationError);
    expect(() => renderCommands("a {vlan}", v)).toThrow(ValidationError);
    expect(() => renderCommands("a {senha}", v)).toThrow(ValidationError);
    expect(renderPattern("^onu {onu} ", v).test("onu 5 vlan 100")).toBe(true);
    expect(renderPattern("^onu {onu} ", v).test("onu 55 vlan 100")).toBe(false);
  });
  it("modo de autenticação: a PON tem de estar no comando ou no texto esperado", () => {
    const all = "show port authentication-mode all";
    const expectPon = "^slot {slot} pon {pon} ,auth mode is physical id[.]";
    expect(checkWriteSettings(workerCfg({ OLT_READ_AUTH_MODE: all, OLT_READ_AUTH_MODE_EXPECT: expectPon }))).toEqual([]);
    expect(() => workerCfg({ OLT_READ_AUTH_MODE: all, OLT_READ_AUTH_MODE_EXPECT: "auth mode is physical id" })).toThrow(/precisa conter \{pon\}/);
    // Resposta real lista todas as PONs: só a linha da PON da operação aprova.
    const v = { frame: 1, slot: 1, pon: 1, onu: 5, serial: "SYNT00000A01", model: "ONU-B1" };
    const out = "slot 1 pon 1 ,auth mode is password.\r\nslot 1 pon 10 ,auth mode is physical id.\r\nslot 1 pon 2 ,auth mode is physical id.\r\n";
    expect(renderPattern(expectPon, v).test(out)).toBe(false);
    expect(renderPattern(expectPon, { ...v, pon: 2 }).test(out)).toBe(true);
    expect(renderPattern(expectPon, { ...v, pon: 10 }).test(out)).toBe(true);
  });
  it("tipos de serviço opcionais: ficam bloqueados sem sequência completa e exigem o login do cliente no roteador", () => {
    const base = capabilitiesFor(workerCfg());
    expect(base.find((c) => c.id === "service_bridge")?.state).toBe("verified");
    expect(base.find((c) => c.id === "service_router")?.state).toBe("disabled");
    expect(base.find((c) => c.id === "service_veip")?.state).toBe("disabled");
    const all = capabilitiesFor(workerCfg({ ...ROUTER_ENV, ...VEIP_ENV }));
    expect(["service_bridge", "service_veip", "service_router"].map((id) => all.find((c) => c.id === id)?.state)).toEqual(["verified", "verified", "verified"]);
    // Provisionamento desligado: nenhum tipo de serviço fica liberado.
    expect(capabilitiesFor(workerCfg({ ...ROUTER_ENV, CAP_PROVISION: "false" })).filter((c) => c.id.startsWith("service_")).every((c) => c.state === "disabled")).toBe(true);
    expect(() => workerCfg({ ...ROUTER_ENV, OLT_READ_SERVICE_ROUTER_EXPECT: "" })).toThrow(/OLT_READ_SERVICE_ROUTER_EXPECT/);
    expect(() => workerCfg({ ...ROUTER_ENV, OLT_WRITE_SERVICE_ROUTER: "onu wan-cfg {onu} vlan {vlan}" })).toThrow(/\{pppoe_user\}/);
    expect(() => workerCfg({ ...VEIP_ENV, OLT_WRITE_SERVICE_VEIP: "onu veip all" })).toThrow(/\{onu\}/);
  });
  it("ONT roteada: cada rádio Wi-Fi tem a sua sequência e só o que está configurado fica liberado", () => {
    const state = (over: Record<string, string>) => Object.fromEntries(capabilitiesFor(workerCfg(over)).filter((c) => c.id.startsWith("service_router")).map((c) => [c.id, c.state]));
    expect(state({ ...ROUTER_ENV })).toEqual({ service_router_manual: "disabled", service_router: "verified", service_router_wifi5: "disabled", service_router_2g: "disabled" });
    // Só a banda única configurada (a leitura é a mesma): o Wi-Fi 6 de duas bandas continua bloqueado.
    const only2g = { ...ROUTER_ENV, ...ROUTER_2G_ENV, OLT_WRITE_SERVICE_ROUTER: "" };
    expect(state(only2g)).toEqual({ service_router_manual: "disabled", service_router: "disabled", service_router_wifi5: "disabled", service_router_2g: "verified" });
    expect(state({ ...ROUTER_ENV, ...ROUTER_2G_ENV, OLT_WRITE_SERVICE_ROUTER_WIFI5: ROUTER_ENV.OLT_WRITE_SERVICE_ROUTER })).toEqual({ service_router_manual: "disabled", service_router: "verified", service_router_wifi5: "verified", service_router_2g: "verified" });
    // Leitura sem nenhuma sequência de escrita, ou sequência sem o login do cliente, não liga.
    expect(() => workerCfg({ ...ROUTER_ENV, OLT_WRITE_SERVICE_ROUTER: "" })).toThrow(/OLT_WRITE_SERVICE_ROUTER ou OLT_WRITE_SERVICE_ROUTER_WIFI5 ou OLT_WRITE_SERVICE_ROUTER_2G/);
    expect(() => workerCfg({ ...only2g, OLT_WRITE_SERVICE_ROUTER_2G: "onu wan-cfg {onu} vlan {vlan}" })).toThrow(/OLT_WRITE_SERVICE_ROUTER_2G precisa conter \{pppoe_user\}/);
    expect(() => workerCfg({ ...ROUTER_2G_ENV })).toThrow(/OLT_READ_SERVICE_ROUTER/);
  });
  it("ONT roteada: o texto esperado da leitura pode ser próprio do rádio; vazio, vale o geral", () => {
    const base = { ...ROUTER_ENV, ...ROUTER_2G_ENV };
    const expectOf = (over: Record<string, string>, radio: "dual_wifi6" | "dual_wifi5" | "single_2g") => serviceTemplates(workerCfg({ ...base, ...over }), "router", radio).expect;
    expect(expectOf({}, "single_2g")).toBe(ROUTER_ENV.OLT_READ_SERVICE_ROUTER_EXPECT);
    const own = { OLT_READ_SERVICE_ROUTER_EXPECT_2G: "^onu {onu} pppoe {pppoe_user} 2g$" };
    expect(expectOf(own, "single_2g")).toBe(own.OLT_READ_SERVICE_ROUTER_EXPECT_2G);
    expect(expectOf(own, "dual_wifi6")).toBe(ROUTER_ENV.OLT_READ_SERVICE_ROUTER_EXPECT);
    expect(expectOf(own, "dual_wifi5")).toBe(ROUTER_ENV.OLT_READ_SERVICE_ROUTER_EXPECT);
    expect(() => workerCfg({ ...base, OLT_READ_SERVICE_ROUTER_EXPECT_2G: "onu (" })).toThrow(/OLT_READ_SERVICE_ROUTER_EXPECT_2G/);
  });
  it("'no whitelist phy-id' sem o serial é recusado: nesta CLI ele apaga todas as ONUs da PON", () => {
    expect(() => workerCfg({ OLT_WRITE_DEAUTHORIZE: "interface pon 1/1/{pon};no whitelist phy-id;no whitelist {onu};exit" })).toThrow(/todas as ONUs/);
    expect(() => workerCfg({ OLT_WRITE_DEAUTHORIZE: "interface pon 1/1/{pon};no whitelist phy-id {onu};exit" })).toThrow(/todas as ONUs/);
    expect(checkWriteSettings(workerCfg({ OLT_WRITE_DEAUTHORIZE: "interface pon 1/1/{pon};no whitelist {onu};exit" }))).toEqual([]);
  });
  it("acesso do cliente: valores com espaço, ';' ou '?' não montam comando e as senhas saem mascaradas no texto gravado", () => {
    const v = { frame: 1, slot: 1, pon: 3, onu: 5, pppoe_user: "cliente@gtech", pppoe_password: "Abc$123", wifi_ssid: "Casa", wifi_password: "12345678" };
    const tpl = "wan {onu} {pppoe_user} {pppoe_password};wifi {onu} {wifi_ssid} {wifi_password}";
    expect(renderCommands(tpl, v)).toEqual(["wan 5 cliente@gtech Abc$123", "wifi 5 Casa 12345678"]);
    expect(renderCommands(tpl, v, true)).toEqual(["wan 5 cliente@gtech ***", "wifi 5 Casa ***"]);
    for (const bad of [{ pppoe_password: "a;reboot" }, { pppoe_password: "duas palavras" }, { wifi_ssid: "Casa?" }, { wifi_password: "curta" }, { pppoe_user: "" }])
      expect(() => renderCommands(tpl, { ...v, ...bad })).toThrow(ValidationError);
    // O serial vai como a OLT o exibe.
    expect(renderCommands("a {serial}", { ...v, serial: "ITBSf1a6f900" })).toEqual(["a ITBSf1a6f900"]);
  });
  it("descobertas: resposta fora do formato é erro, nunca lista vazia", () => {
    const a = { frame: 1, slot: 1, pon: 3 };
    expect(parseDiscovery("Phy-ID  Type\nSYNT00000B01 ONU-B1", a)).toEqual([{ phyId: "SYNT00000B01", model: "ONU-B1" }]);
    expect(parseDiscovery("Phy-ID  Type\nSYNTab00cd01 ONU-B1", a)).toEqual([{ phyId: "SYNTAB00CD01", phyIdRaw: "SYNTab00cd01", model: "ONU-B1" }]);
    expect(parseDiscovery("Phy-ID  Type\nTotal: 0", a)).toEqual([]);
    expect(() => parseDiscovery("", a)).toThrow(ParseError);
    expect(() => parseDiscovery("Slot Pon Phy-ID Type\n1 4 SYNT00000B01 ONU-B1", a)).toThrow(ParseError);
  });
});

describe.skipIf(!TEST_DB)("operações de escrita", () => {
  let t: TestDb;
  let app: FastifyInstance;
  let olt: FakeOlt;
  let ponId: number;
  let profileId: number;
  let seq = 0;

  async function signIn(username: string) {
    const res = await app.inject({ method: "POST", url: "/api/v1/session", headers: { origin: ORIGIN }, payload: { username, password: PASSWORD } });
    return { cookie: String(res.headers["set-cookie"]).split(";")[0] as string, csrf: res.json().csrfToken as string };
  }
  type S = Awaited<ReturnType<typeof signIn>>;
  const post = (url: string, s: S, payload: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: "POST", url: `/api/v1${url}`, headers: { cookie: s.cookie, "x-csrf-token": s.csrf, origin: ORIGIN, ...headers }, payload: payload as object });
  const key = () => `chave-teste-${++seq}`;
  const enable = (over: Record<string, string> = {}) => publishCapabilities(t.db, t.oltId, capabilitiesFor(workerCfg(over)));
  const deps = (over: Record<string, string> = {}, extra: Partial<OperationDeps> = {}): OperationDeps => ({ db: t.db, oltId: t.oltId, cli: (fn) => fn(olt), settings: workerCfg(over), optics: null, stateReason: "sem fonte", ...extra });
  const opRow = async (id: string) => (await t.db.query("select * from operations where id = $1", [Number(id.slice(3))])).rows[0];
  const stepsOf = async (id: string) => (await t.db.query("select key, status, detail from operation_steps where operation_id = $1 order by idx", [Number(id.slice(3))])).rows;
  const run = (id: string, d = deps()) => runOperation(d, Number(id.slice(3)));

  let admin: S;
  let operator: S;
  let viewer: S;

  async function discover(serial: string, model = "ONU-B1") {
    olt.discovered.set(serial, model);
    const r = await t.db.query("insert into discoveries (olt_id, serial, model, pon_id) values ($1, $2, $3, $4) returning id", [t.oltId, serial, model, ponId]);
    return `dsc_${r.rows[0].id}`;
  }
  async function authorized(serial: string, onuId: number) {
    olt.whitelist.set(onuId, { serial, model: "ONU-B1" });
    olt.services.set(onuId, 100);
    const r = await t.db.query("insert into onus (olt_id, serial, model, pon_id, onu_number, profile_id, profile_version) values ($1, $2, 'ONU-B1', $3, $4, $5, 1) returning id", [t.oltId, serial, ponId, onuId, profileId]);
    return `onu_${r.rows[0].id}`;
  }
  const previewProvision = async (s: S, discoveryId: string) => (await post("/operations/preview", s, { kind: "provision", discoveryId, profileId: `prf_${profileId}` })).json();
  const previewRemove = async (s: S, onuId: string) => (await post("/operations/preview", s, { kind: "deprovision", onuId })).json();
  async function queueProvision(serial: string) {
    const p = await previewProvision(operator, await discover(serial));
    const res = await post("/operations", operator, { previewToken: p.previewToken }, { "idempotency-key": key() });
    expect(res.statusCode, res.body).toBe(201);
    return res.json() as { id: string; target: { onuId: number } };
  }

  beforeAll(async () => {
    t = await createTestDb();
    app = await buildApp({ db: t.db, cfg: t.cfg, oltId: t.oltId });
    for (const [u, r] of [["leitor", "viewer"], ["operador", "operator"], ["chefe", "admin"], ["outro", "operator"]] as const) await createUser(t.db, u, r);
    admin = await signIn("chefe");
    operator = await signIn("operador");
    viewer = await signIn("leitor");
    ponId = (await t.db.query("select id from pon_ports where olt_id = $1 and number = 3", [t.oltId])).rows[0].id;
    profileId = (await t.db.query("insert into profiles (name) values ('Residencial') returning id")).rows[0].id;
    await t.db.query(
      "insert into profile_versions (profile_id, version, models, auth_mode, vlan_mode, vlan, lan_port, homologation, homologation_note, thresholds) values ($1, 1, '{ONU-B1}', 'Whitelist física (PHY-ID)', 'tag', 100, 1, 'approved', 'teste sintético', '{}')",
      [profileId],
    );
  });
  afterAll(async () => {
    await app.close();
    await t.drop();
  });
  beforeEach(async () => {
    olt = new FakeOlt();
    // Cada teste parte de fila vazia, inventário recente e as duas escritas liberadas.
    await t.db.query("update operations set status = 'failed' where status in ('queued', 'running')");
    await t.db.query("update discoveries set gone_at = now() where gone_at is null");
    await t.db.query("update onus set removed_at = now() where removed_at is null");
    await t.db.query("update pon_ports set inventory_at = now(), inventory_error = null");
    await t.db.query("delete from service_vlans");
    await enable();
  });

  describe("VLAN por porta PON", () => {
    // Os testes usam a PON 3: 3003 é a dela, 3004 a da PON 4 e 1001 a coringa.
    beforeEach(async () => {
      await t.db.query(
        "insert into service_vlans (olt_id, vlan, description, pon_id) select $1, 3000 + number, '', id from pon_ports where olt_id = $1 and number in (3, 4) union all select $1, 1001, 'Coringa', null",
        [t.oltId],
      );
    });
    const preview = async (discoveryId: string, vlan?: number) => (await post("/operations/preview", operator, { kind: "provision", discoveryId, profileId: `prf_${profileId}`, ...(vlan ? { vlan } : {}) })).json();
    const confirm = (p: { previewToken: string }) => post("/operations", operator, { previewToken: p.previewToken }, { "idempotency-key": key() });

    it("sem escolha, vale a VLAN da porta: é ela que vai à OLT, fica na ONU e é usada na remoção", async () => {
      const p = await preview(await discover("SYNT00000V01"));
      expect(p).toMatchObject({ vlan: 3003, blockedReason: null });
      expect(p.services.join(" ")).toContain("VLAN 3003");
      const res = await confirm(p);
      expect(res.statusCode, res.body).toBe(201);
      expect(await run(res.json().id)).toBe("succeeded");
      expect(olt.sent).toContain("onu service 1 vlan 3003 lan 1");
      const onu = (await t.db.query("select id, service_vlan from onus where serial = 'SYNT00000V01' and removed_at is null")).rows[0];
      expect(onu.service_vlan).toBe(3003);
      expect((await app.inject({ method: "GET", url: `/api/v1/onus/onu_${onu.id}`, headers: { cookie: viewer.cookie } })).json().serviceVlan).toBe(3003);
      const rm = await previewRemove(admin, `onu_${onu.id}`);
      expect(rm.vlan).toBe(3003);
      const del = await post("/operations", admin, { previewToken: rm.previewToken, confirmSerial: "SYNT00000V01" }, { "idempotency-key": key() });
      expect(del.statusCode, del.body).toBe(201);
      expect(del.json().recovery.settings.join(" ")).toContain("VLAN 3003");
      expect((await opRow(del.json().id)).vlan).toBe(3003);
    });

    it("a coringa 1001 é aceita em qualquer PON e é a VLAN aplicada", async () => {
      const p = await preview(await discover("SYNT00000V02"), 1001);
      expect(p).toMatchObject({ vlan: 1001, blockedReason: null });
      const res = await confirm(p);
      expect(res.statusCode, res.body).toBe(201);
      expect(await run(res.json().id)).toBe("succeeded");
      expect(olt.services.get(1)).toBe(1001);
      expect((await t.db.query("select service_vlan from onus where serial = 'SYNT00000V02'")).rows[0].service_vlan).toBe(1001);
    });

    it("VLAN de outra porta ou fora do cadastro bloqueia a prévia e a confirmação; nada é enfileirado", async () => {
      const d = await discover("SYNT00000V03");
      const other = await preview(d, 3004);
      expect(other.blockedReason).toMatch(/outra porta PON/);
      expect((await preview(d, 2500)).blockedReason).toMatch(/não está cadastrada/);
      // Com VLAN cadastrada na porta, a do perfil (100) também não é aceita.
      expect((await preview(d, 100)).blockedReason).toMatch(/não está cadastrada/);
      const res = await confirm(other);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("vlan_changed");
      expect((await t.db.query("select count(*)::int as n from operations where serial = 'SYNT00000V03'")).rows[0].n).toBe(0);
    });

    it("VLAN retirada do cadastro depois da prévia: a confirmação é recusada", async () => {
      const p = await preview(await discover("SYNT00000V04"), 1001);
      await t.db.query("delete from service_vlans where vlan = 1001");
      const res = await confirm(p);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("vlan_changed");
    });
  });

  describe("permissões e liberação", () => {
    it("com a escrita desligada na configuração nada é criado nem enfileirado", async () => {
      await publishCapabilities(t.db, t.oltId, capabilitiesFor(loadWorkerConfig({ ...WRITE_ENV })));
      const p = await previewProvision(operator, await discover("SYNT00000C01"));
      expect(p.blockedReason).toMatch(/não está liberado/);
      const before = (await t.db.query("select count(*)::int as n from operations")).rows[0].n;
      const res = await post("/operations", operator, { previewToken: p.previewToken }, { "idempotency-key": key() });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("write_disabled");
      expect((await t.db.query("select count(*)::int as n from operations")).rows[0].n).toBe(before);
      expect((await app.inject({ method: "GET", url: "/api/v1/system", headers: { cookie: viewer.cookie } })).json().writeMode).toBe("read_only");
    });

    it("liberar só o provisionamento mantém o desprovisionamento bloqueado", async () => {
      await enable({ CAP_DEPROVISION: "false" });
      const p = await previewRemove(admin, await authorized("SYNT00000C02", 9));
      const res = await post("/operations", admin, { previewToken: p.previewToken, confirmSerial: "SYNT00000C02" }, { "idempotency-key": key() });
      expect(res.json().error.code).toBe("write_disabled");
      const ok = await post("/operations", operator, { previewToken: (await previewProvision(operator, await discover("SYNT00000C03"))).previewToken }, { "idempotency-key": key() });
      expect(ok.statusCode).toBe(201);
    });

    it("acesso negado: visualizador não confirma e operador não desprovisiona, com registro na auditoria", async () => {
      const pv = await previewProvision(viewer, await discover("SYNT00000C04"));
      expect(pv.blockedReason).toMatch(/visualizador/);
      expect((await post("/operations", viewer, { previewToken: pv.previewToken }, { "idempotency-key": key() })).statusCode).toBe(403);
      const onu = await authorized("SYNT00000C05", 9);
      const po = await previewRemove(operator, onu);
      expect(po.blockedReason).toMatch(/administradores/);
      const res = await post("/operations", operator, { previewToken: po.previewToken, confirmSerial: "SYNT00000C05" }, { "idempotency-key": key() });
      expect(res.statusCode).toBe(403);
      expect((await t.db.query("select count(*)::int as n from operations where serial in ('SYNT00000C04', 'SYNT00000C05')")).rows[0].n).toBe(0);
      expect((await t.db.query("select count(*)::int as n from audit_log where action = 'operation.create' and outcome = 'denied' and username = 'operador'")).rows[0].n).toBeGreaterThan(0);
    });

    it("a prévia vale só para quem a gerou, expira e exige o serial na remoção", async () => {
      const p = await previewProvision(operator, await discover("SYNT00000C06"));
      const other = await signIn("outro");
      expect((await post("/operations", other, { previewToken: p.previewToken }, { "idempotency-key": key() })).json().error.code).toBe("invalid_preview");
      await t.db.query("update operation_previews set expires_at = now() - interval '1 second' where serial = 'SYNT00000C06'");
      expect((await post("/operations", operator, { previewToken: p.previewToken }, { "idempotency-key": key() })).json().error.code).toBe("preview_expired");
      const r = await previewRemove(admin, await authorized("SYNT00000C07", 9));
      expect(r.requiresSerialConfirmation).toBe(true);
      expect((await post("/operations", admin, { previewToken: r.previewToken, confirmSerial: "SYNT00000C08" }, { "idempotency-key": key() })).json().error.code).toBe("serial_mismatch");
      expect((await post("/operations", admin, { previewToken: r.previewToken }, { "idempotency-key": key() })).json().error.code).toBe("serial_mismatch");
    });

    it("só aceita uma ONU por pedido", async () => {
      const res = await post("/operations/preview", operator, { kind: "provision", discoveryId: ["dsc_1", "dsc_2"], profileId: `prf_${profileId}` });
      expect(res.statusCode).toBe(400);
      const extra = await post("/operations", operator, { previewToken: "x", previewTokens: ["a", "b"] }, { "idempotency-key": key() });
      expect(extra.statusCode).toBe(400);
    });
  });

  describe("confirmação vinculada à prévia", () => {
    it("pedido duplicado com a mesma chave devolve a mesma operação, sem duplicar a fila", async () => {
      const p = await previewProvision(operator, await discover("SYNT00000D01"));
      const k = key();
      const [a, b] = await Promise.all([post("/operations", operator, { previewToken: p.previewToken }, { "idempotency-key": k }), post("/operations", operator, { previewToken: p.previewToken }, { "idempotency-key": k })]);
      const c = await post("/operations", operator, { previewToken: p.previewToken }, { "idempotency-key": k });
      expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201]);
      expect(c.statusCode).toBe(200);
      expect(new Set([a.json().id, b.json().id, c.json().id]).size).toBe(1);
      expect((await t.db.query("select count(*)::int as n from operations where serial = 'SYNT00000D01'")).rows[0].n).toBe(1);
      expect(await stepsOf(a.json().id)).toHaveLength(7);
      // A mesma prévia com outra chave, ou a mesma chave com outra prévia, não cria nada.
      expect((await post("/operations", operator, { previewToken: p.previewToken }, { "idempotency-key": key() })).json().error.code).toBe("preview_used");
      const p2 = await previewProvision(operator, await discover("SYNT00000D02"));
      expect((await post("/operations", operator, { previewToken: p2.previewToken }, { "idempotency-key": k })).json().error.code).toBe("idempotency_conflict");
    });

    it("ONU-ID ocupado depois da prévia: a confirmação é recusada e a vaga reservada não é reutilizada", async () => {
      const p1 = await previewProvision(operator, await discover("SYNT00000D03"));
      const p2 = await previewProvision(operator, await discover("SYNT00000D04"));
      expect(p1.target.onuId).toBe(1);
      expect(p2.target.onuId).toBe(1);
      expect((await post("/operations", operator, { previewToken: p1.previewToken }, { "idempotency-key": key() })).statusCode).toBe(201);
      const taken = await post("/operations", operator, { previewToken: p2.previewToken }, { "idempotency-key": key() });
      expect(taken.statusCode).toBe(409);
      expect(taken.json().error.code).toBe("onu_id_taken");
      // Nova prévia já considera a reserva.
      expect((await previewProvision(operator, `dsc_${(await t.db.query("select id from discoveries where serial = 'SYNT00000D04' and gone_at is null")).rows[0].id}`)).target.onuId).toBe(2);
      // Vaga tomada no inventário entre a prévia e a confirmação.
      const p3 = await previewProvision(operator, await discover("SYNT00000D05"));
      await authorized("SYNT00000D06", p3.target.onuId);
      expect((await post("/operations", operator, { previewToken: p3.previewToken }, { "idempotency-key": key() })).json().error.code).toBe("onu_id_taken");
    });

    it("alvo alterado depois da prévia: descoberta, endereço da ONU ou versão do perfil", async () => {
      const p = await previewProvision(operator, await discover("SYNT00000D07"));
      await t.db.query("update discoveries set gone_at = now() where serial = 'SYNT00000D07'");
      expect((await post("/operations", operator, { previewToken: p.previewToken }, { "idempotency-key": key() })).json().error.code).toBe("target_changed");

      const onu = await authorized("SYNT00000D08", 9);
      const r = await previewRemove(admin, onu);
      await t.db.query("update onus set onu_number = 10 where serial = 'SYNT00000D08'");
      expect((await post("/operations", admin, { previewToken: r.previewToken, confirmSerial: "SYNT00000D08" }, { "idempotency-key": key() })).json().error.code).toBe("target_changed");

      const pv = await previewProvision(operator, await discover("SYNT00000D09"));
      await t.db.query("insert into profile_versions (profile_id, version, models, auth_mode, vlan_mode, vlan, lan_port, homologation, thresholds) values ($1, 2, '{ONU-B1}', 'x', 'tag', 200, 1, 'approved', '{}')", [profileId]);
      expect((await post("/operations", operator, { previewToken: pv.previewToken }, { "idempotency-key": key() })).json().error.code).toBe("profile_changed");
      await t.db.query("delete from profile_versions where profile_id = $1 and version = 2", [profileId]);
      expect((await t.db.query("select count(*)::int as n from operations where serial in ('SYNT00000D07', 'SYNT00000D08', 'SYNT00000D09')")).rows[0].n).toBe(0);
    });

    it("a prévia mostra serial, modelo, PON, ONU-ID, perfil e VLAN, sem expor comandos", async () => {
      const p = await previewProvision(operator, await discover("SYNT00000D10"));
      expect(p).toMatchObject({ target: { serial: "SYNT00000D10", model: "ONU-B1", ponLabel: "1/1/3", onuId: 1 }, profile: { name: "Residencial", version: 1 }, vlan: 100, blockedReason: null });
      expect(p.steps.every((s: { command: string | null }) => s.command === null)).toBe(true);
    });
  });

  describe("execução pelo worker", () => {
    it("identificação do provisionamento permanece no inventário após nova coleta e nunca vai à CLI", async () => {
      const label = "Maria da Silva — Casa 4";
      const p = await previewProvision(operator, await discover("SYNTCLIENTE02"));
      const res = await post("/operations", operator, { previewToken: p.previewToken, label: `  ${label}  ` }, { "idempotency-key": key() });
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().target.label).toBe(label);
      expect(await run(res.json().id)).toBe("succeeded");
      expect((await t.db.query("select label from onus where serial = 'SYNTCLIENTE02'")).rows[0].label).toBe(label);
      await collectInventory(t.db, t.oltId, { whitelist: async (pon) => pon === 3 ? [{ slot: 1, pon: 3, onuId: res.json().target.onuId, model: "ONU-B1", phyId: "SYNTCLIENTE02" }] : [] }, "sem fonte");
      expect((await t.db.query("select label from onus where serial = 'SYNTCLIENTE02'")).rows[0].label).toBe(label);
      expect(olt.sent.some((command) => command.includes(label))).toBe(false);
    });
    it("provisiona: relê antes, autoriza, confere por leitura, grava e registra cada etapa", async () => {
      const op = await queueProvision("SYNT00000E01");
      const optics = async () => ({ rxOnuDbm: -20.1, rxOltDbm: -22.3, txOnuDbm: 2.1 });
      expect(await run(op.id, deps({}, { optics }))).toBe("succeeded");
      expect((await stepsOf(op.id)).map((s) => s.status)).toEqual(Array(7).fill("ok"));
      expect(olt.sent.indexOf("show whitelist phy-id 1/1/3")).toBeLessThan(olt.sent.findIndex((c) => c.startsWith("whitelist add")));
      expect(olt.whitelist.get(1)).toEqual({ serial: "SYNT00000E01", model: "ONU-B1" });
      const view = (await app.inject({ method: "GET", url: `/api/v1/operations/${op.id}`, headers: { cookie: viewer.cookie } })).json();
      expect(view).toMatchObject({ status: "succeeded", simulated: false, persistence: "confirmed", requestedBy: { name: "operador", role: "operator" }, profile: { name: "Residencial", version: 1 } });
      // Serviço, ativação óptica e PPPoE são resultados independentes.
      expect(view.checks.service.state).toBe("confirmed");
      expect(view.checks.opticalActivation.state).toBe("confirmed");
      expect(view.checks.pppoe.state).toBe("not_checked");
      expect(view.steps.every((s: { startedAt: string | null; finishedAt: string | null }) => s.startedAt && s.finishedAt)).toBe(true);
      const onu = (await t.db.query("select onu_number, profile_version, removed_at from onus where serial = 'SYNT00000E01'")).rows[0];
      expect(onu).toMatchObject({ onu_number: 1, profile_version: 1, removed_at: null });
      expect((await t.db.query("select count(*)::int as n from discoveries where serial = 'SYNT00000E01' and gone_at is null")).rows[0].n).toBe(0);
      expect((await t.db.query("select outcome from audit_log where target = $1 and action = 'operation.provision'", [op.id])).rows[0].outcome).toBe("succeeded");
    });

    it("serviço confirmado não implica ativação óptica: sem leitura óptica fica 'não confirmada'", async () => {
      const op = await queueProvision("SYNT00000E02");
      await run(op.id, deps({}, { optics: async () => Promise.reject(new ParseError("RECV POWER ausente")) }));
      const checks = (await opRow(op.id)).checks;
      expect(checks.service.state).toBe("confirmed");
      expect(checks.opticalActivation.state).toBe("not_confirmed");
    });

    it("ONU-ID ocupado na OLT: interrompe na releitura, sem enviar nenhuma escrita", async () => {
      const op = await queueProvision("SYNT00000E03");
      olt.whitelist.set(op.target.onuId, { serial: "SYNT0000FFFF", model: "ONU-B1" });
      expect(await run(op.id)).toBe("failed");
      expect(olt.writes()).toEqual([]);
      const s = await stepsOf(op.id);
      expect(s[0]).toMatchObject({ key: "precheck", status: "failed" });
      expect(s[0].detail).toMatch(/ocupado/);
      expect(s.slice(1).every((x) => x.status === "skipped")).toBe(true);
      expect((await opRow(op.id)).summary).toMatch(/Nenhuma alteração/);
    });

    it("alvo alterado na OLT depois da prévia (serial não descoberto, modo de autenticação ou firmware): nada é escrito", async () => {
      const a = await queueProvision("SYNT00000E04");
      olt.discovered.delete("SYNT00000E04");
      expect(await run(a.id)).toBe("failed");
      const b = await queueProvision("SYNT00000E05");
      olt.authMode = "password";
      expect(await run(b.id)).toBe("failed");
      const c = await queueProvision("SYNT00000E06");
      olt.authMode = "phy-id";
      olt.firmware = "RP1400";
      expect(await run(c.id)).toBe("failed");
      expect(olt.writes()).toEqual([]);
      expect((await stepsOf(b.id))[0].detail).toMatch(/modo de autenticação/);
      expect((await stepsOf(c.id))[0].detail).toMatch(/Firmware/);
    });

    it("placas com firmwares diferentes: basta uma fora do homologado para nada ser escrito", async () => {
      const op = await queueProvision("SYNT00000E16");
      olt.versionText = "CARD NAME HARDVER SOFEVER\n 1 GPOP WKE2.202.795R1B RP1300-IB\n 9 HSCP WKE2.202.795R1B RP1400-IB";
      expect(await run(op.id)).toBe("failed");
      expect(olt.writes()).toEqual([]);
      expect((await stepsOf(op.id))[0].detail).toMatch(/Firmware "RP1300-IB, RP1400-IB"/);
    });

    it("falha parcial: serviço recusado depois da autorização fica registrado como alteração aplicada", async () => {
      const op = await queueProvision("SYNT00000E07");
      olt.faults.set("onu service", "refuse");
      expect(await run(op.id)).toBe("failed");
      expect((await stepsOf(op.id)).map((s) => s.status)).toEqual(["ok", "ok", "ok", "failed", "skipped", "skipped", "skipped"]);
      const row = await opRow(op.id);
      expect(row.applied_changes).toEqual(["Autorizar a ONU com o ONU-ID reservado"]);
      expect(row.summary).toMatch(/autorizada sem o serviço completo/);
      expect(row.persistence).toBe("not_confirmed");
      expect(olt.sent).not.toContain("save");
      // A ONU não entra no inventário como provisionada com perfil.
      expect((await t.db.query("select count(*)::int as n from onus where serial = 'SYNT00000E07' and removed_at is null")).rows[0].n).toBe(0);
    });

    it("queda do Telnet depois do envio: a releitura confirma a etapa e a operação continua sem reenviar", async () => {
      const op = await queueProvision("SYNT00000E08");
      olt.faults.set("whitelist add", "drop_after");
      expect(await run(op.id)).toBe("succeeded");
      expect(olt.sent.filter((c) => c.startsWith("whitelist add"))).toHaveLength(1);
      expect((await stepsOf(op.id))[1].detail).toMatch(/releitura da OLT confirmou/);
    });

    it("queda do Telnet antes do efeito: a releitura mostra que não valeu e o comando único é reenviado uma vez", async () => {
      const op = await queueProvision("SYNT00000E09");
      olt.faults.set("whitelist add", "drop_before");
      expect(await run(op.id)).toBe("succeeded");
      expect(olt.sent.filter((c) => c.startsWith("whitelist add"))).toHaveLength(2);
    });

    it("queda do Telnet sem releitura conclusiva: marca 'Requer revisão' e para", async () => {
      const op = await queueProvision("SYNT00000E10");
      olt.faults.set("whitelist add", "drop_after");
      olt.faults.set("show whitelist", "unreadable");
      // A releitura anterior à escrita precisa funcionar: a falha de leitura entra só depois do envio.
      const cli: OperationDeps["cli"] = async (fn) => {
        if (!olt.sent.some((c) => c.startsWith("whitelist add"))) {
          const saved = olt.faults.get("show whitelist");
          olt.faults.delete("show whitelist");
          try {
            return await fn(olt);
          } finally {
            if (saved) olt.faults.set("show whitelist", saved);
          }
        }
        return fn(olt);
      };
      expect(await run(op.id, deps({}, { cli }))).toBe("needs_review");
      const s = await stepsOf(op.id);
      expect(s[1]).toMatchObject({ key: "authorize", status: "indeterminate" });
      expect(s.slice(2).every((x) => x.status === "skipped")).toBe(true);
      expect(olt.sent.filter((c) => c.startsWith("whitelist add"))).toHaveLength(1);
      expect((await opRow(op.id)).summary).toMatch(/Requer revisão/);
    });

    it("sequência de vários comandos interrompida pelo Telnet não é reenviada às cegas", async () => {
      const op = await queueProvision("SYNT00000E11");
      olt.faults.set("onu service", "drop_before");
      expect(await run(op.id)).toBe("needs_review");
      expect(olt.sent.filter((c) => c.startsWith("onu service"))).toHaveLength(1);
    });

    it("reinício do worker durante uma escrita: relê a OLT e segue sem repetir o que já valeu", async () => {
      const op = await queueProvision("SYNT00000E12");
      const id = Number(op.id.slice(3));
      // Estado deixado por um worker que caiu logo depois de enviar a autorização.
      olt.whitelist.set(op.target.onuId, { serial: "SYNT00000E12", model: "ONU-B1" });
      await t.db.query("update operations set status = 'running', started_at = now() where id = $1", [id]);
      await t.db.query("update operation_steps set status = 'ok' where operation_id = $1 and idx = 1", [id]);
      await t.db.query("update operation_steps set status = 'running', started_at = now() where operation_id = $1 and idx = 2", [id]);
      expect(await nextOperation(t.db, t.oltId)).toBe(id);
      expect(await run(op.id)).toBe("succeeded");
      expect(olt.sent.some((c) => c.startsWith("whitelist add"))).toBe(false);
      expect((await stepsOf(op.id))[1].detail).toMatch(/reiniciou/);
    });

    it("reinício do worker no meio de uma sequência de vários comandos: 'Requer revisão'", async () => {
      const op = await queueProvision("SYNT00000E13");
      const id = Number(op.id.slice(3));
      olt.whitelist.set(op.target.onuId, { serial: "SYNT00000E13", model: "ONU-B1" });
      await t.db.query("update operations set status = 'running', started_at = now() where id = $1", [id]);
      await t.db.query("update operation_steps set status = 'ok' where operation_id = $1 and idx <= 3", [id]);
      await t.db.query("update operation_steps set status = 'running', started_at = now() where operation_id = $1 and idx = 4", [id]);
      expect(await run(op.id)).toBe("needs_review");
      expect(olt.writes()).toEqual([]);
    });

    it("escrita desligada depois do pedido: a operação da fila é cancelada sem tocar na OLT", async () => {
      const op = await queueProvision("SYNT00000E14");
      expect(await run(op.id, deps({ CAP_PROVISION: "false" }))).toBe("failed");
      expect(olt.sent).toEqual([]);
    });

    it("uma operação por vez, na ordem do pedido", async () => {
      const a = await queueProvision("SYNT00000E15");
      const b = await queueProvision("SYNT00000E16");
      expect(b.target.onuId).toBe(a.target.onuId + 1);
      expect(await nextOperation(t.db, t.oltId)).toBe(Number(a.id.slice(3)));
      await run(a.id);
      expect(await nextOperation(t.db, t.oltId)).toBe(Number(b.id.slice(3)));
      await run(b.id);
      expect(await nextOperation(t.db, t.oltId)).toBeNull();
    });

    it("desprovisiona: reconfirma o alvo, registra o perfil para recuperação, confere a remoção e preserva o histórico", async () => {
      const onu = await authorized("SYNT00000F01", 9);
      const onuDb = Number(onu.slice(4));
      await t.db.query("insert into onu_address_history (onu_id, pon_label, onu_number) values ($1, '1/1/3', 9)", [onuDb]);
      const p = await previewRemove(admin, onu);
      expect(p.warnings.join(" ")).toMatch(/Impacto/);
      const res = await post("/operations", admin, { previewToken: p.previewToken, confirmSerial: " synt00000f01 " }, { "idempotency-key": key() });
      expect(res.statusCode, res.body).toBe(201);
      const op = res.json();
      expect(await run(op.id)).toBe("succeeded");
      expect(olt.whitelist.has(9)).toBe(false);
      expect(olt.services.has(9)).toBe(false);
      const row = await opRow(op.id);
      expect(row.recovery.profile).toMatchObject({ name: "Residencial", version: 1 });
      expect(row.recovery.settings.join(" ")).toMatch(/VLAN 100/);
      expect(row.recovery.settings.join(" ")).toMatch(/Serviço lido antes da remoção: onu 9 vlan 100/);
      expect(row.checks.service.state).toBe("confirmed");
      const kept = (await t.db.query("select removed_at is not null as removed, (select count(*)::int from onu_address_history where onu_id = o.id) as hist, (select count(*)::int from onu_events where onu_id = o.id and kind = 'operation') as ev from onus o where id = $1", [onuDb])).rows[0];
      expect(kept).toEqual({ removed: true, hist: 1, ev: 1 });
      expect((await app.inject({ method: "GET", url: `/api/v1/operations/${op.id}`, headers: { cookie: viewer.cookie } })).json().recovery.profile.name).toBe("Residencial");
    });

    it("leitura ilegível depois da remoção: é repetida uma vez; se continuar ilegível, 'Requer revisão' sem gravar", async () => {
      const queue = async (serial: string, onuId: number) => {
        const p = await previewRemove(admin, await authorized(serial, onuId));
        const res = await post("/operations", admin, { previewToken: p.previewToken, confirmSerial: serial }, { "idempotency-key": key() });
        expect(res.statusCode, res.body).toBe(201);
        return res.json().id as string;
      };
      // Uma resposta vazia: a segunda leitura comprova a remoção e a operação termina.
      olt.blankAfterRemoval = 1;
      const first = await queue("SYNT00000F21", 21);
      expect(await run(first)).toBe("succeeded");
      expect(olt.sent.filter((c) => c === "save")).toHaveLength(1);
      // Duas respostas vazias seguidas: nada é presumido e a gravação não é enviada.
      olt = new FakeOlt();
      olt.blankAfterRemoval = 2;
      const second = await queue("SYNT00000F22", 22);
      expect(await run(second)).toBe("needs_review");
      expect((await stepsOf(second)).find((s) => s.key === "verify_removed")).toMatchObject({ status: "indeterminate", detail: expect.stringMatching(/resposta vazia/) });
      expect(olt.sent).not.toContain("save");
    });

    it("ONU cadastrada fora do painel (sem perfil): a remoção confere a whitelist e não inventa conferência de serviço", async () => {
      olt.whitelist.set(11, { serial: "SYNTab00cf02", model: "ONU-B1" });
      const id = (await t.db.query("insert into onus (olt_id, serial, model, pon_id, onu_number) values ($1, 'SYNTAB00CF02', 'ONU-B1', $2, 11) returning id", [t.oltId, ponId])).rows[0].id;
      const p = await previewRemove(admin, `onu_${id}`);
      const res = await post("/operations", admin, { previewToken: p.previewToken, confirmSerial: "SYNTAB00CF02" }, { "idempotency-key": key() });
      expect(res.statusCode, res.body).toBe(201);
      expect(await run(res.json().id)).toBe("succeeded");
      expect(olt.whitelist.has(11)).toBe(false);
      // O comando leva o serial como a OLT o exibe (minúsculas preservadas).
      expect(olt.sent).toContain("no whitelist phy-id SYNTab00cf02 pon 3 onuid 11");
      expect((await opRow(res.json().id)).checks.service.state).toBe("not_checked");
    });

    it("serial com minúsculas na OLT: a autorização envia o serial como a OLT o exibe", async () => {
      olt.discovered.set("SYNTab00cf03", "ONU-B1");
      const d = (await t.db.query("insert into discoveries (olt_id, serial, model, pon_id) values ($1, 'SYNTAB00CF03', 'ONU-B1', $2) returning id", [t.oltId, ponId])).rows[0].id;
      const p = await previewProvision(operator, `dsc_${d}`);
      const res = await post("/operations", operator, { previewToken: p.previewToken }, { "idempotency-key": key() });
      expect(res.statusCode, res.body).toBe(201);
      expect(await run(res.json().id)).toBe("succeeded");
      expect(olt.sent.some((c) => c.startsWith("whitelist add phy-id SYNTab00cf03 "))).toBe(true);
      expect((await opRow(res.json().id)).serial).toBe("SYNTAB00CF03");
    });

    describe("ONT com PPPoE e Wi-Fi pela OLT e ONT de outro fabricante", () => {
      let routerProfile: number;
      let router2gProfile: number;
      let veipProfile: number;
      const SECRETS = [CUSTOMER.pppoePassword, CUSTOMER.wifiPassword];
      const previewWith = async (profile: number, serial: string) => (await post("/operations/preview", operator, { kind: "provision", discoveryId: await discover(serial), profileId: `prf_${profile}` })).json();
      beforeAll(async () => {
        for (const [name, type] of [["Roteador", "router"], ["Outro fabricante", "veip"]] as const) {
          const id = (await t.db.query("insert into profiles (name) values ($1) returning id", [name])).rows[0].id as number;
          await t.db.query(
            "insert into profile_versions (profile_id, version, models, auth_mode, vlan_mode, vlan, lan_port, homologation, homologation_note, thresholds, service_type) values ($1, 1, '{ONU-B1}', 'Whitelist física (PHY-ID)', 'tag', 2003, 1, 'approved', 'teste sintético', '{}', $2)",
            [id, type],
          );
          if (type === "router") routerProfile = id;
          else veipProfile = id;
        }
        router2gProfile = (await t.db.query("insert into profiles (name) values ('Roteador banda única') returning id")).rows[0].id as number;
        await t.db.query(
          "insert into profile_versions (profile_id, version, models, auth_mode, vlan_mode, vlan, lan_port, homologation, homologation_note, thresholds, service_type, wifi_radio) values ($1, 1, '{ONU-B1}', 'Whitelist física (PHY-ID)', 'tag', 2003, 1, 'approved', 'teste sintético', '{}', 'router', 'single_2g')",
          [router2gProfile],
        );
      });

      it("ONT de banda única: bloqueada sem a sequência dela; com ela, a OLT não recebe o comando do 5 GHz", async () => {
        // Só a sequência de duas bandas configurada: o perfil de banda única não pode usá-la.
        await enable(ROUTER_ENV);
        const blocked = await previewWith(router2gProfile, "SYNT00000H01");
        expect(blocked.blockedReason).toMatch(/banda única.*não tem sequência configurada/);
        expect((await post("/operations", operator, { previewToken: blocked.previewToken, customer: CUSTOMER }, { "idempotency-key": key() })).statusCode).toBe(409);

        const env = { ...ROUTER_ENV, ...ROUTER_2G_ENV };
        await enable(env);
        const p = await previewWith(router2gProfile, "SYNT00000H02");
        expect(p.blockedReason).toBeNull();
        expect(p.requiresCustomerAccess).toBe(true);
        expect(p.services.join(" ")).toMatch(/Wi-Fi só em 2,4 GHz/);
        const op = (await post("/operations", operator, { previewToken: p.previewToken, customer: CUSTOMER }, { "idempotency-key": key() })).json();
        expect(await run(op.id, deps(env))).toBe("succeeded");
        expect(olt.sent).toContain(`onu wifi ${op.target.onuId} ssid ${CUSTOMER.wifiSsid} key ${CUSTOMER.wifiPassword}`);
        expect(olt.sent.some((c) => c.startsWith("onu wifi5g"))).toBe(false);
        expect((await opRow(op.id)).checks.service.state).toBe("confirmed");

        // O perfil de duas bandas, na mesma configuração, continua enviando o 5 GHz.
        const dual = await previewWith(routerProfile, "SYNT00000H03");
        expect(dual.services.join(" ")).toMatch(/Wi-Fi 6 em 2,4 e 5 GHz/);
        const opDual = (await post("/operations", operator, { previewToken: dual.previewToken, customer: CUSTOMER }, { "idempotency-key": key() })).json();
        expect(await run(opDual.id, deps(env))).toBe("succeeded");
        expect(olt.sent).toContain(`onu wifi5g ${opDual.target.onuId} ssid ${CUSTOMER.wifiSsid5g} key ${CUSTOMER.wifiPassword}`);
      });

      it("perfil manual: confirma só PPPoE e não envia nenhum comando Wi-Fi", async () => {
        const id = (await t.db.query("insert into profiles (name) values ('HG6145D manual') returning id")).rows[0].id;
        await t.db.query("insert into profile_versions (profile_id, version, models, auth_mode, vlan_mode, vlan, lan_port, homologation, homologation_note, thresholds, service_type, wifi_radio) values ($1, 1, '{ONU-B1}', 'Whitelist física (PHY-ID)', 'tag', 2003, 1, 'approved', 'teste sintético', '{}', 'router', 'manual')", [id]);
        const env = { OLT_READ_SERVICE_ROUTER: ROUTER_ENV.OLT_READ_SERVICE_ROUTER, OLT_WRITE_SERVICE_ROUTER_MANUAL: "interface pon {frame}/{slot}/{pon};onu wan-cfg {onu} vlan {vlan} user {pppoe_user} pass {pppoe_password};exit", OLT_READ_SERVICE_ROUTER_EXPECT_MANUAL: ROUTER_ENV.OLT_READ_SERVICE_ROUTER_EXPECT };
        await enable(env);
        const p = await previewWith(id, "SYNT00000M01");
        expect(p.blockedReason).toBeNull();
        const response = await post("/operations", operator, { previewToken: p.previewToken, customer: { pppoeUser: CUSTOMER.pppoeUser, pppoePassword: CUSTOMER.pppoePassword } }, { "idempotency-key": key() });
        expect(response.statusCode, response.body).toBe(201);
        const op = response.json();
        expect(await run(op.id, deps(env))).toBe("succeeded");
        expect(olt.sent.some((cmd) => cmd.startsWith("onu wan-cfg"))).toBe(true);
        expect(olt.sent.some((cmd) => /wifi/i.test(cmd))).toBe(false);
        expect((await opRow(op.id)).customer).toBeNull();
        expect(() => workerCfg({ ...env, OLT_WRITE_SERVICE_ROUTER_MANUAL: env.OLT_WRITE_SERVICE_ROUTER_MANUAL + ";onu wifi {onu}" })).toThrow(/não pode conter comandos Wi-Fi/);
      });

      it("perfil com tipo de autorização: a ONU é autorizada com o tipo do perfil, não com o que a OLT sugeriu", async () => {
        const id = (await t.db.query("insert into profiles (name) values ('Roteador tipo fixo') returning id")).rows[0].id as number;
        await t.db.query(
          "insert into profile_versions (profile_id, version, models, auth_mode, vlan_mode, vlan, lan_port, homologation, homologation_note, thresholds, service_type, wifi_radio, onu_type) values ($1, 1, '{ONU-B1}', 'Whitelist física (PHY-ID)', 'tag', 2003, 1, 'approved', 'teste sintético', '{}', 'router', 'dual_wifi6', 'ONT-DUAL')",
          [id],
        );
        await enable(ROUTER_ENV);
        const p = await previewWith(id, "SYNT00000J01");
        expect(p.blockedReason).toBeNull();
        expect(p.target.model).toBe("ONU-B1");
        expect(p.services.join(" ")).toContain("Autorizada na OLT como tipo ONT-DUAL (a OLT informou ONU-B1)");
        const op = (await post("/operations", operator, { previewToken: p.previewToken, customer: CUSTOMER }, { "idempotency-key": key() })).json();
        expect(await run(op.id, deps(ROUTER_ENV))).toBe("succeeded");
        expect(olt.sent).toContain(`whitelist add phy-id SYNT00000J01 type ONT-DUAL slot 1 pon 3 onuid ${op.target.onuId}`);
        expect(olt.sent.some((c) => c.startsWith("whitelist add phy-id SYNT00000J01 type ONU-B1 "))).toBe(false);
        // O inventário guarda o tipo com que a OLT passa a listar a ONU.
        expect((await t.db.query("select model from onus where serial = 'SYNT00000J01' and removed_at is null")).rows[0].model).toBe("ONT-DUAL");
        // Perfil sem tipo fixo: segue o tipo da descoberta.
        const plain = await previewWith(routerProfile, "SYNT00000J02");
        expect(plain.services.join(" ")).not.toMatch(/Autorizada na OLT como tipo/);
        const opPlain = (await post("/operations", operator, { previewToken: plain.previewToken, customer: CUSTOMER }, { "idempotency-key": key() })).json();
        expect(await run(opPlain.id, deps(ROUTER_ENV))).toBe("succeeded");
        expect(olt.sent).toContain(`whitelist add phy-id SYNT00000J02 type ONU-B1 slot 1 pon 3 onuid ${opPlain.target.onuId}`);
      });

      it("perfil de um tipo sem sequência configurada fica bloqueado na prévia e na confirmação", async () => {
        const p = await previewWith(routerProfile, "SYNT00000G01");
        expect(p.blockedReason).toMatch(/não tem sequência configurada/);
        const res = await post("/operations", operator, { previewToken: p.previewToken, customer: CUSTOMER }, { "idempotency-key": key() });
        expect(res.statusCode).toBe(409);
        expect((await t.db.query("select count(*)::int as n from operations where serial = 'SYNT00000G01'")).rows[0].n).toBe(0);
      });

      it("roteador: exige o acesso do cliente válido na confirmação; bridge recusa esses dados", async () => {
        await enable(ROUTER_ENV);
        const p = await previewWith(routerProfile, "SYNT00000G02");
        expect(p.blockedReason).toBeNull();
        expect(p.requiresCustomerAccess).toBe(true);
        expect(JSON.stringify(p)).not.toMatch(/wan-cfg/);
        expect((await post("/operations", operator, { previewToken: p.previewToken }, { "idempotency-key": key() })).json().error.code).toBe("customer_required");
        for (const bad of [{ wifiSsid5g: "" }, { wifiSsid5g: "Casa;reboot" }, { wifiPassword: "curta" }, { pppoePassword: "duas palavras" }, { wifiSsid: "Casa;reboot" }, { pppoeUser: "" }])
          expect((await post("/operations", operator, { previewToken: p.previewToken, customer: { ...CUSTOMER, ...bad } }, { "idempotency-key": key() })).json().error.code).toBe("customer_required");
        expect((await t.db.query("select count(*)::int as n from operations where serial = 'SYNT00000G02'")).rows[0].n).toBe(0);
        const bridge = await previewProvision(operator, await discover("SYNT00000G03"));
        expect(bridge.requiresCustomerAccess).toBe(false);
        expect((await post("/operations", operator, { previewToken: bridge.previewToken, customer: CUSTOMER }, { "idempotency-key": key() })).json().error.code).toBe("customer_not_applicable");
      });

      it("roteador: aplica PPPoE e Wi-Fi, confere por leitura e não guarda nem exibe as senhas", async () => {
        await enable(ROUTER_ENV);
        const p = await previewWith(routerProfile, "SYNT00000G04");
        const res = await post("/operations", operator, { previewToken: p.previewToken, customer: CUSTOMER }, { "idempotency-key": key() });
        expect(res.statusCode, res.body).toBe(201);
        const op = res.json();
        for (const s of SECRETS) expect(res.body).not.toContain(s);
        expect(await run(op.id, deps(ROUTER_ENV))).toBe("succeeded");
        // A OLT recebeu os valores reais...
        expect(olt.sent).toContain(`onu wan-cfg ${op.target.onuId} vlan 2003 user ${CUSTOMER.pppoeUser} pass ${CUSTOMER.pppoePassword}`);
        expect(olt.sent).toContain(`onu wifi ${op.target.onuId} ssid ${CUSTOMER.wifiSsid} key ${CUSTOMER.wifiPassword}`);
        expect(olt.wan.get(op.target.onuId)).toBe(CUSTOMER.pppoeUser);
        // Perfil criado antes da escolha do rádio: continua na sequência de duas bandas.
        expect(olt.sent).toContain(`onu wifi5g ${op.target.onuId} ssid ${CUSTOMER.wifiSsid5g} key ${CUSTOMER.wifiPassword}`);
        // ...e nada gravado no banco ou devolvido pela API traz as senhas.
        const row = await opRow(op.id);
        expect(row.customer).toBeNull();
        expect(row.checks.service.state).toBe("confirmed");
        const stored = JSON.stringify([row, await t.db.query("select * from operation_steps where operation_id = $1", [row.id]).then((r) => r.rows), await t.db.query("select * from audit_log").then((r) => r.rows)]);
        const view = (await app.inject({ method: "GET", url: `/api/v1/operations/${op.id}`, headers: { cookie: viewer.cookie } })).body;
        for (const s of SECRETS) {
          expect(stored).not.toContain(s);
          expect(view).not.toContain(s);
        }
        expect(view).toContain("pass ***");
        expect(view).toContain("key ***");
      });

      it("roteador: comando recusado pela OLT falha sem expor a senha na mensagem e apaga o acesso do cliente", async () => {
        await enable(ROUTER_ENV);
        const p = await previewWith(routerProfile, "SYNT00000G05");
        const op = (await post("/operations", operator, { previewToken: p.previewToken, customer: CUSTOMER }, { "idempotency-key": key() })).json();
        expect((await opRow(op.id)).customer).toMatchObject({ pppoeUser: CUSTOMER.pppoeUser });
        olt.faults.set("onu wifi", "refuse");
        expect(await run(op.id, deps(ROUTER_ENV))).toBe("failed");
        const row = await opRow(op.id);
        expect(row.customer).toBeNull();
        expect(row.summary).toMatch(/A OLT recusou o comando/);
        const text = JSON.stringify([row, await stepsOf(op.id)]);
        for (const s of SECRETS) expect(text).not.toContain(s);
        expect(row.applied_changes.join(" ")).toMatch(/Autorizar/);
      });

      it("roteador desligado depois do pedido: a etapa do serviço não envia nada", async () => {
        await enable(ROUTER_ENV);
        const p = await previewWith(routerProfile, "SYNT00000G06");
        const op = (await post("/operations", operator, { previewToken: p.previewToken, customer: CUSTOMER }, { "idempotency-key": key() })).json();
        expect(await run(op.id, deps())).toBe("failed");
        expect(olt.sent.some((c) => c.startsWith("onu wan-cfg") || c.startsWith("onu wifi"))).toBe(false);
        expect((await opRow(op.id)).customer).toBeNull();
      });

      it("ONT de outro fabricante: a OLT só entrega a VLAN e o painel avisa que PPPoE e Wi-Fi ficam na ONT", async () => {
        await enable(VEIP_ENV);
        const p = await previewWith(veipProfile, "SYNT00000G07");
        expect(p.blockedReason).toBeNull();
        expect(p.requiresCustomerAccess).toBe(false);
        expect(p.warnings.join(" ")).toMatch(/própria ONT/);
        const op = (await post("/operations", operator, { previewToken: p.previewToken }, { "idempotency-key": key() })).json();
        expect(await run(op.id, deps(VEIP_ENV))).toBe("succeeded");
        expect(olt.veip.get(op.target.onuId)).toBe(2003);
        expect(olt.services.size).toBe(0);
        expect((await opRow(op.id)).checks.pppoe.detail).toMatch(/própria ONT/);
      });
    });

    it("desprovisionamento: a leitura guardada para recuperação não leva a chave do Wi-Fi nem a senha PPPoE", async () => {
      const onu = await authorized("SYNT00000F09", 14);
      olt.serviceNote = "\nonu wan-cfg 14 ind 1 mode inter ty r 100 0 nat en qos dis dsp pppoe pro dis cliente@gtech key:mnlnkn null auto\nonu wifi connection 14 serv-no 1 index 1 ssid enable Casa_Teste hide disable authmode wpa2psk encrypt-type aes wpakey Chave$Wifi-99 interval 0\nwan pppoe pwd : mnlnkn";
      try {
        const p = await previewRemove(admin, onu);
        const op = (await post("/operations", admin, { previewToken: p.previewToken, confirmSerial: "SYNT00000F09" }, { "idempotency-key": key() })).json();
        expect(await run(op.id)).toBe("succeeded");
        const row = await opRow(op.id);
        const kept = row.recovery.settings.join(" ");
        expect(kept).toMatch(/Serviço lido antes da remoção: onu 14 vlan 100/);
        expect(kept).toMatch(/wpakey \*\*\* interval 0/);
        expect(kept).toMatch(/key:\*\*\* null/);
        const all = JSON.stringify([row, await stepsOf(op.id)]) + (await app.inject({ method: "GET", url: `/api/v1/operations/${op.id}`, headers: { cookie: viewer.cookie } })).body;
        expect(all).not.toContain("Chave$Wifi-99");
        expect(all).not.toContain("mnlnkn");
      } finally {
        olt.serviceNote = "";
      }
    });

    it("desprovisionamento: alvo que mudou de ONU-ID na OLT interrompe antes de qualquer escrita", async () => {
      const onu = await authorized("SYNT00000F02", 9);
      const p = await previewRemove(admin, onu);
      const op = (await post("/operations", admin, { previewToken: p.previewToken, confirmSerial: "SYNT00000F02" }, { "idempotency-key": key() })).json();
      olt.whitelist.delete(9);
      olt.whitelist.set(12, { serial: "SYNT00000F02", model: "ONU-B1" });
      expect(await run(op.id)).toBe("failed");
      expect(olt.writes()).toEqual([]);
      expect((await t.db.query("select removed_at from onus where id = $1", [Number(onu.slice(4))])).rows[0].removed_at).toBeNull();
    });
  });

  describe("descobertas", () => {
    it("ONU vista e não autorizada vira descoberta; some quando deixa a lista ou é autorizada", async () => {
      const lists = { whitelist: [{ slot: 1, pon: 3, onuId: 1, model: "ONU-B1", phyId: "SYNT00000G01" }], found: [{ phyId: "SYNT00000G01", model: "ONU-B1" }, { phyId: "SYNT00000G02", model: "ONU-B1" }] };
      const driver = { whitelist: async (pon: number) => (pon === 3 ? lists.whitelist : []), discoveries: async (pon: number) => (pon === 3 ? lists.found : []) };
      const pending = async () => (await t.db.query("select serial from discoveries where gone_at is null order by serial")).rows.map((r) => r.serial);
      await collectInventory(t.db, t.oltId, driver, "sem fonte", true);
      expect(await pending()).toEqual(["SYNT00000G02"]);
      lists.found = [];
      await collectInventory(t.db, t.oltId, driver, "sem fonte", true);
      expect(await pending()).toEqual([]);
    });
  });
});
