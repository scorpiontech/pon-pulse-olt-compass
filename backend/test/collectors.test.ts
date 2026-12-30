import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { An6001Driver, parseAuthorization, type AuthorizationEntry, type WhitelistEntry } from "../src/driver/an6001.js";
import { ParseError } from "../src/driver/errors.js";
import { OID, type SnmpClient, type SnmpValue } from "../src/driver/snmp.js";
import { applySyslog, clearAlarm, raiseAlarm, type SyslogRule } from "../src/worker/alarms.js";
import { collectDiscoveries, collectHealth, collectInventory, collectOnuOptics, UplinkCollector } from "../src/worker/collectors.js";
import { Scheduler } from "../src/worker/scheduler.js";
import { onuView } from "../src/api/views.js";
import { createTestDb, TEST_DB, type TestDb } from "./helpers.js";

const entry = (pon: number, onuId: number, phyId: string, model = "ONU-B1"): WhitelistEntry => ({ slot: 1, pon, onuId, model, phyId });

describe.skipIf(!TEST_DB)("coletores", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await createTestDb();
  });
  afterAll(() => t.drop());
  const active = async () => (await t.db.query("select o.id, o.serial, p.number as pon, o.onu_number from onus o join pon_ports p on p.id = o.pon_id where o.removed_at is null order by o.serial")).rows;

  describe("descoberta isolada", () => {
    it("atualiza descoberta sem alterar inventário; falha de leitura preserva a lista", async () => {
      const before = await active();
      await collectDiscoveries(t.db, t.oltId, { discoveries: async (pon) => pon === 16 ? [{ phyId: "FHTTTEST0001", model: "5506-SFU", pon: 16, slot: 1 }] : [] });
      expect(await active()).toEqual(before);
      const d = (await t.db.query("select * from discoveries where serial='FHTTTEST0001' and gone_at is null")).rows[0];
      expect(d).toBeTruthy();
      await expect(collectDiscoveries(t.db, t.oltId, { discoveries: async () => { throw new ParseError("inválida"); } })).rejects.toThrow("inválida");
      expect((await t.db.query("select gone_at from discoveries where id=$1", [d.id])).rows[0].gone_at).toBeNull();
      await collectDiscoveries(t.db, t.oltId, { discoveries: async () => [] });
      expect((await t.db.query("select gone_at from discoveries where id=$1", [d.id])).rows[0].gone_at).not.toBeNull();
    });
  });

  describe("inventário", () => {
    let lists: Record<number, WhitelistEntry[] | Error>;
    const driver = {
      whitelist: async (pon: number) => {
        const v = lists[pon] ?? [];
        if (v instanceof Error) throw v;
        return v;
      },
    };

    it("inventaria ONUs em serviço e marca cada PON como coletada", async () => {
      lists = { 1: [entry(1, 1, "SYNT00000001"), entry(1, 2, "SYNT00000002")], 2: [entry(2, 1, "SYNT00000003")] };
      const r = await collectInventory(t.db, t.oltId, driver, "sem fonte");
      expect(r).toEqual({ ok: 16, failed: [] });
      expect(await active()).toHaveLength(3);
      const pons = (await t.db.query("select count(*)::int as n from pon_ports where inventory_at is not null and inventory_error is null")).rows[0].n;
      expect(pons).toBe(16);
    });

    it("resposta incompleta de uma PON preserva o inventário anterior dela", async () => {
      lists[1] = new ParseError("show whitelist phy-id: resposta incompleta");
      const r = await collectInventory(t.db, t.oltId, driver, "sem fonte");
      expect(r.failed).toEqual([{ pon: 1, error: "show whitelist phy-id: resposta incompleta" }]);
      expect((await active()).filter((o) => o.pon === 1)).toHaveLength(2);
      const pon = (await t.db.query("select inventory_error, inventory_at from pon_ports where number = 1")).rows[0];
      expect(pon.inventory_error).toContain("incompleta");
      expect(pon.inventory_at).not.toBeNull();
    });

    it("mesmo serial em outro endereço mantém a identidade e registra o histórico", async () => {
      const before = (await active()).find((o) => o.serial === "SYNT00000002");
      lists[1] = [entry(1, 1, "SYNT00000001")];
      lists[2] = [entry(2, 1, "SYNT00000003"), entry(2, 5, "SYNT00000002")];
      await collectInventory(t.db, t.oltId, driver, "sem fonte");
      const after = (await active()).find((o) => o.serial === "SYNT00000002");
      expect(after).toMatchObject({ id: before.id, pon: 2, onu_number: 5 });
      const hist = await t.db.query("select pon_label, onu_number, valid_to is null as open from onu_address_history where onu_id = $1 order by id", [before.id]);
      expect(hist.rows).toEqual([
        { pon_label: "1/1/1", onu_number: 2, open: false },
        { pon_label: "1/1/2", onu_number: 5, open: true },
      ]);
    });

    it("troca de ONU-ID entre duas ONUs da mesma PON é aplicada", async () => {
      lists[2] = [entry(2, 5, "SYNT00000003"), entry(2, 1, "SYNT00000002")];
      const r = await collectInventory(t.db, t.oltId, driver, "sem fonte");
      expect(r.failed).toEqual([]);
      expect((await active()).filter((o) => o.pon === 2).map((o) => [o.serial, o.onu_number])).toEqual([["SYNT00000002", 1], ["SYNT00000003", 5]]);
    });

    it("PON lida e vazia remove as ONUs dela sem apagar o histórico", async () => {
      lists[2] = [];
      await collectInventory(t.db, t.oltId, driver, "sem fonte");
      expect((await active()).map((o) => o.serial)).toEqual(["SYNT00000001"]);
      expect((await t.db.query("select count(*)::int as n from onus")).rows[0].n).toBe(3);
    });
  });

  describe("óptica", () => {
    it("grava RX da ONU, RX da OLT e TX em campos separados; falha preserva a última leitura", async () => {
      const id = (await active())[0].id as number;
      const calls: [number, number][] = [];
      const ok = { opticalInfo: async (pon: number, onu: number) => (calls.push([pon, onu]), { rxOnuDbm: -21.85, rxOltDbm: -23.4, txOnuDbm: 2.31 }) };
      expect(await collectOnuOptics(t.db, ok, id)).toEqual({ ok: true, error: null });
      expect(calls).toEqual([[1, 1]]);
      const bad = { opticalInfo: async () => Promise.reject(new ParseError("show onu optical-info: valor não numérico")) };
      expect((await collectOnuOptics(t.db, bad, id)).ok).toBe(false);
      const row = (await t.db.query("select rx_onu_dbm, rx_olt_dbm, tx_onu_dbm, optics_error, optics_at from onus where id = $1", [id])).rows[0];
      expect(row).toMatchObject({ rx_onu_dbm: -21.85, rx_olt_dbm: -23.4, tx_onu_dbm: 2.31 });
      expect(row.optics_error).toContain("não numérico");
      expect((await t.db.query("select count(*)::int as n from optics_samples where onu_id = $1", [id])).rows[0].n).toBe(1);
    });
  });

  describe("uplink e saúde", () => {
    const names = new Map<string, SnmpValue>([["17", "xge0/1"], ["21", "ge0/1"]]);
    let counters: Record<string, SnmpValue> = {};
    let fail = false;
    const snmp: SnmpClient = {
      get: async (oids) => {
        if (fail) throw new Error("timeout");
        return new Map(oids.map((o) => [o, o.startsWith(`${OID.ifName}.`) ? (names.get(o.slice(OID.ifName.length + 1)) ?? null) : (counters[o] ?? null)]));
      },
      walk: async (oid) => (oid === OID.ifName ? new Map(names) : new Map()),
      close: () => undefined,
    };
    const set = (index: number, inO: bigint, oper: number) => {
      counters = { [`${OID.ifHCInOctets}.${index}`]: inO, [`${OID.ifHCOutOctets}.${index}`]: inO, [`${OID.ifOperStatus}.${index}`]: oper, [`${OID.ifHighSpeed}.${index}`]: 10_000, [`${OID.ifCounterDiscontinuityTime}.${index}`]: 0, [OID.sysUpTime]: 360_000 };
    };

    it("localiza a porta pelo nome, grava contadores de 64 bits e segue a mudança de ifIndex", async () => {
      const c = new UplinkCollector(t.db, t.oltId, snmp);
      await c.syncDefinitions([{ name: "XGE 1", ifMatch: "xge0/1", physicalPort: "Uplink 10G porta 1" }]);
      set(17, 18_000_000_000_000_000_000n, 1);
      await c.collect();
      let u = (await t.db.query("select * from uplinks")).rows[0];
      expect(u).toMatchObject({ if_index: 17, oper_status: "up", speed_bps: 10_000_000_000 });
      // A interface foi renumerada: o nome não bate mais com o ifIndex guardado.
      names.delete("17");
      names.set("33", "xge0/1");
      set(33, 500n, 1);
      await c.collect();
      u = (await t.db.query("select * from uplinks")).rows[0];
      expect(u.if_index).toBe(33);
      const samples = (await t.db.query("select if_index, in_octets from traffic_samples order by t")).rows;
      expect(samples).toEqual([{ if_index: 17, in_octets: "18000000000000000000" }, { if_index: 33, in_octets: "500" }]);
    });

    it("uplink down abre um único alarme, deduplica e normaliza quando volta", async () => {
      const c = new UplinkCollector(t.db, t.oltId, snmp);
      set(33, 600n, 2);
      await c.collect();
      await c.collect();
      let a = (await t.db.query("select type, occurrences, cleared_at from alarms where type = 'UPLINK_DOWN'")).rows;
      expect(a).toEqual([{ type: "UPLINK_DOWN", occurrences: 2, cleared_at: null }]);
      set(33, 700n, 1);
      await c.collect();
      a = (await t.db.query("select cleared_at from alarms where type = 'UPLINK_DOWN'")).rows;
      expect(a).toHaveLength(1);
      expect(a[0].cleared_at).not.toBeNull();
    });

    it("saúde: sysUpTime.0 vira tempo do agente; sem resposta registra OLT inacessível sem inventar valores", async () => {
      await collectHealth(t.db, t.oltId, snmp, { agentUptime: true, cpuOid: null, cpuScope: "" });
      fail = true;
      await new Promise((r) => setTimeout(r, 5));
      await expect(collectHealth(t.db, t.oltId, snmp, { agentUptime: true, cpuOid: null, cpuScope: "" })).rejects.toThrow();
      fail = false;
      const rows = (await t.db.query("select reachable, agent_uptime_s, cpu_percent from health_samples order by t")).rows;
      expect(rows).toEqual([
        { reachable: true, agent_uptime_s: 3600, cpu_percent: null },
        { reachable: false, agent_uptime_s: null, cpu_percent: null },
      ]);
    });
    it("CPU Fiberhome em centésimos: 2142 vira 21,42%, inclusive valores abaixo de 100", async () => {
      const cpuOid = "1.3.6.1.4.1.5875.800.3.9.8.1.1.5.9";
      for (const [raw, expected] of [[2142, 21.42], [42, 0.42], [0, 0], [10000, 100]]) {
        counters[cpuOid] = raw!;
        await collectHealth(t.db, t.oltId, snmp, { agentUptime: true, cpuOid, cpuScope: "Controladora slot 9", cpuDivisor: 100 });
        const row = (await t.db.query("select cpu_percent, cpu_scope from health_samples order by t desc limit 1")).rows[0];
        expect(row.cpu_percent).toBeCloseTo(expected!, 2);
        expect(row.cpu_scope).toBe("Controladora slot 9");
      }
    });

    it("CPU direta não muda de escala e leitura inválida nunca vira zero", async () => {
      const cpuOid = "1.2.3.4";
      counters[cpuOid] = 42;
      await collectHealth(t.db, t.oltId, snmp, { agentUptime: true, cpuOid, cpuScope: "CPU" });
      expect((await t.db.query("select cpu_percent from health_samples order by t desc limit 1")).rows[0].cpu_percent).toBe(42);
      for (const raw of [10001, -1, "2142", null]) {
        counters[cpuOid] = raw;
        await expect(collectHealth(t.db, t.oltId, snmp, { agentUptime: true, cpuOid, cpuScope: "CPU", cpuDivisor: 100 })).rejects.toThrow("percentual entre 0 e 100");
        expect((await t.db.query("select cpu_percent, reachable from health_samples order by t desc limit 1")).rows[0]).toEqual({ cpu_percent: null, reachable: true });
      }
    });

  });

  describe("agendador e alarmes", () => {
    it("três falhas seguidas abrem alarme de coleta; o sucesso normaliza", async () => {
      let ok = false;
      const def = { id: "teste", label: "Coletor de teste", source: "teste", intervalS: 60, enabled: true, timeoutMs: 1000, run: async () => (ok ? undefined : Promise.reject(new Error("sem resposta"))) };
      const s = new Scheduler(t.db, t.oltId, [def]);
      await s.register();
      for (let i = 0; i < 3; i++) await s.runOne(def);
      const col = (await t.db.query("select failures, last_error, last_success_at from collectors where id = 'teste'")).rows[0];
      expect(col).toMatchObject({ failures: 3, last_error: "sem resposta", last_success_at: null });
      const open = () => t.db.query("select occurrences, cleared_at from alarms where type = 'COLLECTION_FAILED'");
      expect((await open()).rows).toEqual([{ occurrences: 1, cleared_at: null }]);
      ok = true;
      await s.runOne(def);
      expect((await open()).rows[0].cleared_at).not.toBeNull();
    });

    it("coletor que não responde é interrompido pelo timeout", async () => {
      const def = { id: "lento", label: "Lento", source: "teste", intervalS: 60, enabled: true, timeoutMs: 50, run: () => new Promise<void>(() => undefined) };
      const s = new Scheduler(t.db, t.oltId, [def]);
      await s.register();
      await s.runOne(def);
      expect((await t.db.query("select last_error from collectors where id = 'lento'")).rows[0].last_error).toContain("tempo limite");
    });

    it("syslog só vira alarme com regra correspondente; abertura e normalização são correlacionadas", async () => {
      const signal = (m: RegExpExecArray, oltId: number) => ({ oltId, dedupKey: `syslog:onu:${m[1]}:LOS`, severity: "major" as const, source: "Syslog", scope: "onu" as const, scopeLabel: `ONU ${m[1]}`, entityId: null, type: "LOS", typeLabel: "LOS", evidence: m[0] });
      const rules: SyslogRule[] = [
        { pattern: /ONU (\S+) LOS alarm/, kind: "raise", build: signal },
        { pattern: /ONU (\S+) LOS recover/, kind: "clear", build: signal },
      ];
      expect(await applySyslog(t.db, t.oltId, "ONU 1/1/3:7 LOS alarm", [])).toBe("unmatched");
      expect(await applySyslog(t.db, t.oltId, "ONU 1/1/3:7 LOS alarm", rules)).toBe("raised");
      expect(await applySyslog(t.db, t.oltId, "ONU 1/1/3:7 LOS alarm", rules)).toBe("raised");
      expect(await applySyslog(t.db, t.oltId, "ONU 1/1/3:7 LOS recover", rules)).toBe("cleared");
      expect(await applySyslog(t.db, t.oltId, "ONU 1/1/3:7 LOS alarm", rules)).toBe("raised");
      const rows = (await t.db.query("select occurrences, cleared_at is null as open from alarms where type = 'LOS' order by id")).rows;
      expect(rows).toEqual([{ occurrences: 2, open: false }, { occurrences: 1, open: true }]);
      expect(await clearAlarm(t.db, t.oltId, "nao-existe")).toBe(false);
      await raiseAlarm(t.db, signal(/ONU (\S+)/.exec("ONU x") as RegExpExecArray, t.oltId));
    });
  });
});

describe.skipIf(!TEST_DB)("inventário com estado de autorização", () => {
  let t: TestDb;
  const serial = "ANONE139C6A6";
  let states: AuthorizationEntry[];
  let fail: Error | null;
  const driver = {
    whitelist: async (pon: number) => pon === 1 ? [entry(1, 1, serial, "5506-01-A1")] : [],
    authorization: async () => {
      if (fail) throw fail;
      return states;
    },
  };
  const collect = () => collectInventory(t.db, t.oltId, driver, "Estado ainda não coletado.", false, true);
  const row = async () => (await t.db.query("select * from onus where serial = $1", [serial])).rows[0];
  beforeEach(async () => {
    t = await createTestDb();
    states = parseAuthorization(readFileSync(new URL("../fixtures/real/show-authorization.1-1.2026-12-20.txt", import.meta.url), "utf8"), { frame: 1, slot: 1, pon: 1 });
    fail = null;
  });
  afterEach(() => t.drop());

  it("captura real A/up registra Online e preserva nome do cliente após novas coletas", async () => {
    expect(await collect()).toEqual({ ok: 16, failed: [] });
    expect(await row()).toMatchObject({ status: "online", status_reason: null });
    expect((await row()).status_at).toBeInstanceOf(Date);
    await t.db.query("update onus set label = 'Onu Cliente Teste' where serial = $1", [serial]);
    await collect();
    expect(await row()).toMatchObject({ status: "online", label: "Onu Cliente Teste" });
  });
  it("A/down registra Offline e A/up recupera para Online", async () => {
    states = states.map((a) => ({ ...a, link: "down" }));
    await collect();
    expect((await row()).status).toBe("offline");
    states = states.map((a) => ({ ...a, link: "up" }));
    await collect();
    expect((await row()).status).toBe("online");
  });
  it("falha preserva último estado e horário, sinaliza stale e sucesso limpa motivo", async () => {
    await collect();
    const before = await row();
    fail = new ParseError("show authorization: resposta incompleta");
    expect((await collect()).failed).toHaveLength(1);
    const after = await row();
    expect(after).toMatchObject({ status: "online", status_at: before.status_at, removed_at: null });
    expect(after.status_reason).toContain("resposta incompleta");
    const ctx = { cfg: t.cfg, opticsIntervalS: 600, opticsDisabledReason: "Desligada", inventoryIntervalS: 300, stateDisabledReason: null, now: Date.now() };
    expect(onuView(after, ctx)).toMatchObject({ status: "online", statusQuality: "stale" });
    expect(onuView(before, { ...ctx, stateDisabledReason: "CAP_ONU_STATE desligada" })).toMatchObject({ status: "online", statusQuality: "stale", statusReason: "CAP_ONU_STATE desligada" });
    fail = null;
    await collect();
    expect(onuView(await row(), ctx)).toMatchObject({ status: "online", statusQuality: "available", statusReason: null });
  });
  it("primeira leitura falha não cria ONU offline nem marca PON vazia", async () => {
    fail = new ParseError("resposta cortada");
    await collect();
    expect(await row()).toBeUndefined();
    const pon = (await t.db.query("select inventory_at, inventory_error from pon_ports where number = 1")).rows[0];
    expect(pon.inventory_at).toBeNull();
    expect(pon.inventory_error).toContain("cortada");
  });
  it("serial ou ONU-ID divergente e ONU ausente não sobrescrevem estado válido", async () => {
    await collect();
    const original = states;
    for (const changed of [original.map((a) => ({ ...a, phyId: "ANON99999999" })), original.map((a) => ({ ...a, onuId: 2 })), []]) {
      states = changed;
      expect((await collect()).failed[0]?.error).toContain("divergentes");
      expect((await row()).status).toBe("online");
    }
  });
  it("P/R não são interpretados como Online nem Offline", async () => {
    for (const status of ["P", "R"] as const) {
      states = states.map((a) => ({ ...a, status }));
      await collect();
      expect(await row()).toMatchObject({ status: "unknown", status_reason: "ONU não está autorizada (ST diferente de A)." });
    }
  });
  it("flag desligada não consulta autorização e mantém comportamento do inventário", async () => {
    fail = new Error("não deve consultar");
    expect(await collectInventory(t.db, t.oltId, driver, "sem fonte")).toEqual({ ok: 16, failed: [] });
    expect(await row()).toMatchObject({ status: "unknown", status_at: null });
  });
  it("PON vazia confirmada não consulta autorização nem inventa ONU offline", async () => {
    const calls: number[] = [];
    const empty = { whitelist: async () => [], authorization: async (pon: number) => (calls.push(pon), states) };
    expect(await collectInventory(t.db, t.oltId, empty, "sem fonte", false, true)).toEqual({ ok: 16, failed: [] });
    expect(calls).toEqual([]);
    expect((await t.db.query("select * from onus")).rows).toEqual([]);
    expect((await t.db.query("select count(*)::int as n from pon_ports where inventory_at is not null")).rows[0].n).toBe(16);
  });
  it("driver envia consulta correta e aplica parser real por PON", async () => {
    const calls: string[] = [];
    const raw = readFileSync(new URL("../fixtures/real/show-authorization.1-1.2026-12-20.txt", import.meta.url), "utf8");
    const d = new An6001Driver({ exec: async (cmd) => (calls.push(cmd), raw), close: () => undefined }, { frame: 1, slot: 1, ponContext: "interface pon {frame}/{slot}/{pon}" });
    expect(await d.authorization(1)).toEqual(states);
    expect(calls).toEqual(["show authorization 1/1/1"]);
    await expect(d.authorization(2)).rejects.toThrow("outra PON");
  });

  it("CAP_ONU_EVENTS abre LOS e ONU inativa com evidência real, não repete consulta e normaliza ao voltar online", async () => {
    const stateCalls: string[] = [];
    let stateReply: { no: number; reason: string | null; lastOffTime: string | null; lastOnTime: string | null }[] = [
      { no: 1, reason: "Onu loss", lastOffTime: "2026-12-30 09:46:55", lastOnTime: "2026-12-30 09:46:24" },
    ];
    let stateError: Error | null = null;
    const evDriver = {
      ...driver,
      onuState: async (pon: number, onuId: number) => {
        stateCalls.push(`${pon}:${onuId}`);
        if (stateError) throw stateError;
        return stateReply;
      },
    };
    const run = () => collectInventory(t.db, t.oltId, evDriver, "Estado ainda não coletado.", false, true, true);

    // Online: não chama show onu state nem abre alarme.
    await run();
    expect(stateCalls).toEqual([]);
    expect((await t.db.query("select * from alarms")).rows).toEqual([]);

    // Cai por fibra (Onu loss), mas na primeira tentativa show onu state falha: inventário segue OK e tenta de novo no próximo ciclo.
    states = states.map((a) => ({ ...a, link: "down" as const }));
    stateError = new ParseError("resposta cortada");
    expect((await run()).failed).toEqual([]);
    expect((await row()).status).toBe("offline");
    expect((await t.db.query("select * from alarms")).rows).toEqual([]);

    // Próximo ciclo: show onu state responde Onu loss -> abre LOS.
    stateError = null;
    await run();
    expect(stateCalls).toEqual(["1:1", "1:1"]);
    let alarms = (await t.db.query("select type, type_label, evidence, entity_id, cleared_at from alarms order by id")).rows;
    expect(alarms).toHaveLength(1);
    expect(alarms[0]).toMatchObject({ type: "LOS", type_label: "Perda de sinal (LOS)", cleared_at: null });
    expect(alarms[0].evidence).toContain("Onu loss");

    // Continua offline com alarme aberto: não refaz Telnet de show onu state.
    await run();
    expect(stateCalls).toEqual(["1:1", "1:1"]);

    // Volta online: normaliza o alarme usando a mesma chave.
    states = states.map((a) => ({ ...a, link: "up" as const }));
    await run();
    alarms = (await t.db.query("select type, cleared_at from alarms order by id")).rows;
    expect(alarms[0].cleared_at).not.toBeNull();

    // Cai por energia (Onu inactive): abre novo alarme ONU_INACTIVE.
    states = states.map((a) => ({ ...a, link: "down" as const }));
    stateReply = [{ no: 1, reason: "Onu inactive", lastOffTime: "2026-12-30 09:44:45", lastOnTime: "2026-12-30 09:25:46" }];
    await run();
    alarms = (await t.db.query("select type, type_label, cleared_at from alarms order by id")).rows;
    expect(alarms).toHaveLength(2);
    expect(alarms[1]).toMatchObject({ type: "ONU_INACTIVE", type_label: "ONU inativa (possível queda de energia)", cleared_at: null });
  });
});
