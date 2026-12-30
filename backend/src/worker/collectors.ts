import type { UplinkDef } from "../config.js";
import type { Db } from "../db.js";
import { tx } from "../db.js";
import type { An6001Driver } from "../driver/an6001.js";
import { OID, type SnmpClient } from "../driver/snmp.js";
import { PON_COUNT } from "../olt.js";
import { buildOnuOfflineAlarm, clearAlarm, onuOfflineAlarmKey, raiseAlarm } from "./alarms.js";

export const SOURCES = {
  inventory: "Telnet: show whitelist phy-id",
  state: "Telnet: show authorization",
  optics: "Telnet: show onu optical-info",
  ifmib: "SNMP IF-MIB",
  health: "SNMP sysUpTime.0",
} as const;

const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

// ---- Inventário ----

export interface InventoryResult {
  ok: number;
  failed: { pon: number; error: string }[];
}

/**
 * Lê a whitelist de cada PON e reconcilia. Uma PON só é alterada quando a resposta dela
 * foi lida e interpretada por completo; em falha, o último inventário fica intacto.
 */
export async function collectInventory(
  db: Db,
  oltId: number,
  driver: Pick<An6001Driver, "whitelist"> & Partial<Pick<An6001Driver, "discoveries" | "authorization" | "onuState">>,
  stateReason: string,
  withDiscoveries = false,
  withState = false,
  withEvents = false,
): Promise<InventoryResult> {
  const pons = (await db.query("select id, number, label from pon_ports where olt_id = $1 order by number", [oltId])).rows;
  const result: InventoryResult = { ok: 0, failed: [] };
  for (const pon of pons) {
    try {
      const entries = await driver.whitelist(pon.number);
      // As duas leituras da PON valem juntas: sem a de descobertas, nada da PON é alterado.
      const found = withDiscoveries && driver.discoveries ? await driver.discoveries(pon.number) : null;
      if (withState && !driver.authorization) throw new Error("Leitura de autorização não configurada.");
      const states = withState && entries.length ? await driver.authorization!(pon.number) : null;
      if (states && (states.length !== entries.length || entries.some((e) => !states.some((a) => a.onuId === e.onuId && a.phyId === e.phyId))))
        throw new Error("show authorization: cadastro e autorização divergentes; estado não atualizado.");
      const offlineTargets: { id: number; onuId: number; serial: string }[] = [];
      await tx(db, async (c) => {
        const current = (await c.query("select id, serial, pon_id, onu_number, model from onus where olt_id = $1 and removed_at is null", [oltId])).rows;
        const bySerial = new Map(current.map((o) => [o.serial as string, o]));
        const seen = new Set<string>();
        // Libera primeiro os endereços que mudaram de dono, para não violar a unicidade.
        const serials = new Set(entries.map((e) => e.phyId));
        for (const o of current)
          if (o.pon_id === pon.id && !serials.has(o.serial)) {
            await c.query("update onus set removed_at = now() where id = $1", [o.id]);
            await c.query("update onu_address_history set valid_to = now() where onu_id = $1 and valid_to is null", [o.id]);
            await c.query("insert into onu_events (onu_id, kind, message, source) values ($1, 'inventory', $2, $3)", [o.id, `ONU deixou a whitelist de ${pon.label}.`, SOURCES.inventory]);
            if (withEvents) await clearAlarm(c, oltId, onuOfflineAlarmKey(o.id));
          }
        // Trocas de endereço dentro da mesma resposta: tira os envolvidos do caminho antes.
        const moved = entries.map((e) => bySerial.get(e.phyId)).filter((o, i) => o && (o.pon_id !== pon.id || o.onu_number !== (entries[i] as (typeof entries)[number]).onuId));
        for (const o of moved) await c.query("update onus set onu_number = -id where id = $1", [o.id]);
        for (const e of entries) {
          seen.add(e.phyId);
          const o = bySerial.get(e.phyId);
          // Serial que já esteve no inventário volta com a mesma identidade e histórico.
          const old = o ? null : (await c.query("select id from onus where olt_id = $1 and serial = $2 and removed_at is not null order by removed_at desc limit 1", [oltId, e.phyId])).rows[0];
          if (old) {
            await c.query("update onus set removed_at = null, pon_id = $2, onu_number = $3, model = $4 where id = $1", [old.id, pon.id, e.onuId, e.model]);
            await c.query("insert into onu_address_history (onu_id, pon_label, onu_number) values ($1, $2, $3)", [old.id, pon.label, e.onuId]);
            await c.query("insert into onu_events (onu_id, kind, message, source) values ($1, 'inventory', $2, $3)", [old.id, `ONU voltou ao inventário em ${pon.label}, ONU-ID ${e.onuId}.`, SOURCES.inventory]);
          } else if (!o) {
            const id = (
              await c.query("insert into onus (olt_id, serial, model, pon_id, onu_number, status, status_reason) values ($1, $2, $3, $4, $5, 'unknown', $6) returning id", [oltId, e.phyId, e.model, pon.id, e.onuId, stateReason])
            ).rows[0].id;
            await c.query("insert into onu_address_history (onu_id, pon_label, onu_number) values ($1, $2, $3)", [id, pon.label, e.onuId]);
            await c.query("insert into onu_events (onu_id, kind, message, source) values ($1, 'inventory', $2, $3)", [id, `ONU inventariada em ${pon.label}, ONU-ID ${e.onuId}.`, SOURCES.inventory]);
          } else if (o.pon_id !== pon.id || o.onu_number !== e.onuId) {
            // Mesmo serial em outro endereço: mantém a identidade e registra a mudança.
            await c.query("update onus set pon_id = $2, onu_number = $3, model = $4 where id = $1", [o.id, pon.id, e.onuId, e.model]);
            await c.query("update onu_address_history set valid_to = now() where onu_id = $1 and valid_to is null", [o.id]);
            await c.query("insert into onu_address_history (onu_id, pon_label, onu_number) values ($1, $2, $3)", [o.id, pon.label, e.onuId]);
            await c.query("insert into onu_events (onu_id, kind, message, source) values ($1, 'inventory', $2, $3)", [o.id, `Endereço alterado para ${pon.label}, ONU-ID ${e.onuId}.`, SOURCES.inventory]);
          } else if (o.model !== e.model) await c.query("update onus set model = $2 where id = $1", [o.id, e.model]);
        }
        if (states) {
          for (const a of states) {
            const status = a.status === "A" ? (a.link === "up" ? "online" : "offline") : "unknown";
            const reason = a.status === "A" ? null : "ONU não está autorizada (ST diferente de A).";
            const updated = await c.query(
              "update onus set status = $4, status_at = now(), status_reason = $5 where olt_id = $1 and pon_id = $2 and serial = $3 and removed_at is null returning id",
              [oltId, pon.id, a.phyId, status, reason],
            );
            const onuDbId = updated.rows[0]?.id as number | undefined;
            if (withEvents && onuDbId !== undefined) {
              if (status === "online") await clearAlarm(c, oltId, onuOfflineAlarmKey(onuDbId));
              else if (status === "offline") offlineTargets.push({ id: onuDbId, onuId: a.onuId, serial: a.phyId });
            }
          }
        }
        if (found) {
          // Descoberta é a ONU vista na PON e ainda não autorizada; fica fora da soma do inventário.
          const pending = found.filter((d) => !serials.has(d.phyId));
          await c.query("update discoveries set gone_at = now() where olt_id = $1 and pon_id = $2 and gone_at is null and serial <> all($3)", [oltId, pon.id, pending.map((d) => d.phyId)]);
          for (const d of pending) {
            const hit = await c.query("update discoveries set last_seen_at = now(), model = $3, pon_id = $4 where olt_id = $1 and serial = $2 and gone_at is null", [oltId, d.phyId, d.model, pon.id]);
            if (!hit.rowCount) await c.query("insert into discoveries (olt_id, serial, model, pon_id) values ($1, $2, $3, $4)", [oltId, d.phyId, d.model, pon.id]);
          }
        }
        await c.query("update pon_ports set inventory_at = now(), inventory_attempt_at = now(), inventory_error = null, auth_mode = 'Whitelist física (PHY-ID)' where id = $1", [pon.id]);
      });
      // Consulta o motivo da queda fora da transação e só para ONUs offline sem alarme aberto.
      if (withEvents && driver.onuState && offlineTargets.length > 0) {
        const keys = offlineTargets.map((t) => onuOfflineAlarmKey(t.id));
        const open = new Set(
          (await db.query("select dedup_key from alarms where olt_id = $1 and cleared_at is null and dedup_key = any($2)", [oltId, keys])).rows.map((r) => r.dedup_key as string),
        );
        for (const t of offlineTargets) {
          if (open.has(onuOfflineAlarmKey(t.id))) continue;
          try {
            const latest = (await driver.onuState(pon.number, t.onuId))[0];
            if (latest?.reason) await raiseAlarm(db, buildOnuOfflineAlarm(oltId, t.id, pon.label, t.onuId, t.serial, latest));
          } catch {
            // Falha pontual em `show onu state` não invalida o inventário; tenta de novo no próximo ciclo.
          }
        }
      }
      result.ok += 1;
    } catch (e) {
      const error = short(e);
      await db.query("update pon_ports set inventory_attempt_at = now(), inventory_error = $2 where id = $1", [pon.id, error]);
      if (withState) await db.query("update onus set status_reason = $3 where olt_id = $1 and pon_id = $2 and removed_at is null", [oltId, pon.id, `Falha na coleta de estado: ${error}`]);
      result.failed.push({ pon: pon.number, error });
    }
  }
  return result;
}

/** Descoberta sob demanda não altera inventário nem estado das ONUs autorizadas. */
export async function collectDiscoveries(db: Db, oltId: number, driver: Pick<An6001Driver, "discoveries">): Promise<void> {
  const pons = (await db.query("select id, number from pon_ports where olt_id = $1 order by number", [oltId])).rows;
  // Só reconcilia quando todas as respostas forem válidas: falha nunca limpa a lista.
  const readings: { pon: (typeof pons)[number]; found: Awaited<ReturnType<An6001Driver["discoveries"]>> }[] = [];
  for (const pon of pons) readings.push({ pon, found: await driver.discoveries(pon.number) });
  await tx(db, async (c) => {
    for (const { pon, found } of readings) {
      const authorized = (await c.query("select serial from onus where olt_id = $1 and pon_id = $2 and removed_at is null", [oltId, pon.id])).rows;
      const pending = found.filter((d) => !authorized.some((o) => o.serial === d.phyId));
      await c.query("update discoveries set gone_at = now() where olt_id = $1 and pon_id = $2 and gone_at is null and serial <> all($3)", [oltId, pon.id, pending.map((d) => d.phyId)]);
      for (const d of pending) {
        const hit = await c.query("update discoveries set last_seen_at = now(), model = $3, pon_id = $4 where olt_id = $1 and serial = $2 and gone_at is null", [oltId, d.phyId, d.model, pon.id]);
        if (!hit.rowCount) await c.query("insert into discoveries (olt_id, serial, model, pon_id) values ($1, $2, $3, $4)", [oltId, d.phyId, d.model, pon.id]);
      }
    }
  });
}

// ---- Óptica ----

export interface OpticsOutcome {
  ok: boolean;
  error: string | null;
}

/** Lê a óptica de uma ONU. Em falha guarda o motivo e preserva a última leitura válida. */
export async function collectOnuOptics(db: Db, driver: Pick<An6001Driver, "opticalInfo">, onuId: number): Promise<OpticsOutcome> {
  const onu = (await db.query("select o.id, o.onu_number, p.number as pon from onus o join pon_ports p on p.id = o.pon_id where o.id = $1 and o.removed_at is null", [onuId])).rows[0];
  if (!onu) return { ok: false, error: "A ONU não está mais no inventário." };
  try {
    const r = await driver.opticalInfo(onu.pon, onu.onu_number);
    await tx(db, async (c) => {
      await c.query("update onus set rx_onu_dbm = $2, rx_olt_dbm = $3, tx_onu_dbm = $4, optics_at = now(), optics_attempt_at = now(), optics_error = null, optics_source = $5 where id = $1", [onuId, r.rxOnuDbm, r.rxOltDbm, r.txOnuDbm, SOURCES.optics]);
      await c.query("insert into optics_samples (onu_id, t, rx_onu_dbm, rx_olt_dbm, tx_onu_dbm, source) values ($1, now(), $2, $3, $4, $5) on conflict do nothing", [onuId, r.rxOnuDbm, r.rxOltDbm, r.txOnuDbm, SOURCES.optics]);
    });
    return { ok: true, error: null };
  } catch (e) {
    const error = short(e);
    await db.query("update onus set optics_attempt_at = now(), optics_error = $2 where id = $1", [onuId, error]);
    return { ok: false, error };
  }
}

/** ONUs da varredura, da leitura mais antiga para a mais nova; online primeiro quando o estado for conhecido. */
export async function opticsSweepTargets(db: Db, oltId: number): Promise<number[]> {
  const r = await db.query("select id from onus where olt_id = $1 and removed_at is null and status <> 'offline' order by (status = 'online') desc, optics_attempt_at asc nulls first, id", [oltId]);
  return r.rows.map((x) => x.id as number);
}

// ---- Uplink ----

/**
 * Localiza cada uplink por ifName/ifDescr, confere que o ifIndex ainda aponta para a
 * mesma interface e grava os contadores de 64 bits. A taxa é calculada na leitura.
 */
export class UplinkCollector {
  private discontinuity = new Map<number, number>();

  constructor(
    private db: Db,
    private oltId: number,
    private snmp: SnmpClient,
  ) {}

  async syncDefinitions(defs: UplinkDef[]) {
    for (const d of defs)
      await this.db.query(
        `insert into uplinks (olt_id, name, physical_port, if_match) values ($1, $2, $3, $4)
         on conflict (olt_id, name) do update set physical_port = excluded.physical_port, if_match = excluded.if_match`,
        [this.oltId, d.name, d.physicalPort, d.ifMatch],
      );
  }

  private async resolve(match: string): Promise<{ index: number; descr: string } | null> {
    for (const oid of [OID.ifName, OID.ifDescr]) {
      const table = await this.snmp.walk(oid);
      const hits = [...table.entries()].filter(([, v]) => typeof v === "string" && v.trim() === match);
      if (hits.length > 1) throw new Error(`Mais de uma interface chamada "${match}".`);
      const hit = hits[0];
      if (hit) return { index: Number(hit[0]), descr: String(hit[1]).trim() };
    }
    return null;
  }

  async collect(): Promise<void> {
    const uplinks = (await this.db.query("select * from uplinks where olt_id = $1 order by id", [this.oltId])).rows;
    const errors: string[] = [];
    for (const u of uplinks) {
      try {
        let index: number | null = u.if_index;
        if (index !== null) {
          // O ifIndex pode ser renumerado após reinício: confirma o nome antes de usar.
          const names = await this.snmp.get([`${OID.ifName}.${index}`, `${OID.ifDescr}.${index}`]);
          const same = [...names.values()].some((v) => typeof v === "string" && v.trim() === u.if_match);
          if (!same) index = null;
        }
        if (index === null) {
          const found = await this.resolve(u.if_match);
          if (!found) throw new Error(`Interface "${u.if_match}" não encontrada na IF-MIB.`);
          index = found.index;
          await this.db.query("update uplinks set if_index = $2, if_descr = $3 where id = $1", [u.id, index, found.descr]);
        }
        const oids = { inO: `${OID.ifHCInOctets}.${index}`, outO: `${OID.ifHCOutOctets}.${index}`, oper: `${OID.ifOperStatus}.${index}`, speed: `${OID.ifHighSpeed}.${index}`, disc: `${OID.ifCounterDiscontinuityTime}.${index}` };
        const v = await this.snmp.get(Object.values(oids));
        const inO = v.get(oids.inO);
        const outO = v.get(oids.outO);
        if (typeof inO !== "bigint" || typeof outO !== "bigint") throw new Error("ifHCInOctets/ifHCOutOctets ausentes para a interface.");
        const disc = v.get(oids.disc);
        const prevDisc = this.discontinuity.get(u.id);
        const discontinuity = typeof disc === "number" && prevDisc !== undefined && prevDisc !== disc;
        if (typeof disc === "number") this.discontinuity.set(u.id, disc);
        const oper = v.get(oids.oper);
        const status = oper === 1 ? "up" : oper === 2 ? "down" : null;
        const speed = v.get(oids.speed);
        await this.db.query("insert into traffic_samples (uplink_id, t, if_index, in_octets, out_octets, discontinuity) values ($1, now(), $2, $3, $4, $5)", [u.id, index, inO.toString(), outO.toString(), discontinuity]);
        // ifHighSpeed vem em Mbps; 0 significa velocidade desconhecida.
        await this.db.query("update uplinks set oper_status = $2, status_at = now(), status_error = null, speed_bps = $3 where id = $1", [u.id, status, typeof speed === "number" && speed > 0 ? speed * 1_000_000 : null]);
        const key = `ifmib:uplink:${u.id}:down`;
        if (status === "down")
          await raiseAlarm(this.db, { oltId: this.oltId, dedupKey: key, severity: "critical", source: "SNMP IF-MIB (ifOperStatus)", scope: "olt", scopeLabel: `Uplink ${u.name}`, entityId: `upl_${u.id}`, type: "UPLINK_DOWN", typeLabel: "Uplink down", evidence: `ifOperStatus = down(2) para ifIndex ${index} (${u.if_match}).` });
        else if (status === "up") await clearAlarm(this.db, this.oltId, key);
      } catch (e) {
        const error = short(e);
        await this.db.query("update uplinks set status_error = $2 where id = $1", [u.id, error]);
        errors.push(`${u.name}: ${error}`);
      }
    }
    if (errors.length) throw new Error(errors.join("; "));
  }
}

// ---- Saúde ----

export interface HealthOptions {
  agentUptime: boolean;
  cpuOid: string | null;
  cpuScope: string;
  cpuDivisor?: number;
}

/** sysUpTime.0 é o tempo do agente SNMP, não o uptime do sistema. */
export async function collectHealth(db: Db, oltId: number, snmp: SnmpClient, opts: HealthOptions): Promise<void> {
  const oids = [OID.sysUpTime, ...(opts.cpuOid ? [opts.cpuOid] : [])];
  let values: Map<string, unknown>;
  try {
    values = await snmp.get(oids);
  } catch (e) {
    await db.query("insert into health_samples (olt_id, t, reachable, source) values ($1, now(), false, $2) on conflict do nothing", [oltId, SOURCES.health]);
    throw e;
  }
  const ticks = values.get(OID.sysUpTime);
  const cpuRaw = opts.cpuOid ? values.get(opts.cpuOid) : null;
  const divisor = opts.cpuDivisor ?? 1;
  const scaled = typeof cpuRaw === "number" ? cpuRaw / divisor : NaN;
  const cpu = (divisor === 1 || divisor === 100) && Number.isFinite(scaled) && scaled >= 0 && scaled <= 100 ? scaled : null;
  await db.query("insert into health_samples (olt_id, t, reachable, cpu_percent, cpu_scope, agent_uptime_s, source) values ($1, now(), true, $2, $3, $4, $5) on conflict do nothing", [
    oltId,
    cpu,
    cpu === null ? null : opts.cpuScope,
    opts.agentUptime && typeof ticks === "number" ? Math.floor(ticks / 100) : null,
    SOURCES.health,
  ]);
  if (opts.cpuOid && cpu === null) throw new Error("O OID de CPU configurado não devolveu um percentual entre 0 e 100.");
}

// ---- Manutenção ----

/** Consolida séries antigas em agregados e aplica a retenção configurada. */
export async function runMaintenance(db: Db, rawDays: number, aggDays: number, uplinkIntervalS: number): Promise<void> {
  const { computeRates } = await import("../contract/traffic.js");
  await db.query(
    `insert into optics_hourly (onu_id, bucket, rx_onu_dbm, rx_olt_dbm, tx_onu_dbm, samples)
     select onu_id, date_trunc('hour', t), avg(rx_onu_dbm), avg(rx_olt_dbm), avg(tx_onu_dbm), count(*)
       from optics_samples where t < date_trunc('hour', now()) and t >= date_trunc('hour', now()) - interval '2 days'
      group by 1, 2
     on conflict (onu_id, bucket) do update set rx_onu_dbm = excluded.rx_onu_dbm, rx_olt_dbm = excluded.rx_olt_dbm, tx_onu_dbm = excluded.tx_onu_dbm, samples = excluded.samples`,
  );
  const stepMs = 300_000;
  const end = Math.floor(Date.now() / stepMs) * stepMs;
  for (const u of (await db.query("select id from uplinks")).rows) {
    const rows = (await db.query("select t, if_index, in_octets, out_octets, discontinuity from traffic_samples where uplink_id = $1 and t >= $2 and t < $3 order by t", [u.id, new Date(end - 2 * 86400_000), new Date(end)])).rows;
    const points = computeRates(rows.map((r) => ({ t: (r.t as Date).getTime(), ifIndex: r.if_index, inOctets: BigInt(r.in_octets), outOctets: BigInt(r.out_octets), discontinuity: r.discontinuity })), uplinkIntervalS * 1000).slice(1);
    const buckets = new Map<number, { rx: number; tx: number; n: number; gap: string | null }>();
    for (const p of points) {
      const k = Math.floor(Date.parse(p.t) / stepMs) * stepMs;
      const b = buckets.get(k) ?? { rx: 0, tx: 0, n: 0, gap: null };
      if (p.rxBps !== null && p.txBps !== null) {
        b.rx += p.rxBps;
        b.tx += p.txBps;
        b.n += 1;
      }
      b.gap ??= p.gapReason;
      buckets.set(k, b);
    }
    for (const [k, b] of buckets)
      await db.query(
        `insert into traffic_agg (uplink_id, bucket, rx_bps, tx_bps, samples, gap_reason) values ($1, $2, $3, $4, $5, $6)
         on conflict (uplink_id, bucket) do update set rx_bps = excluded.rx_bps, tx_bps = excluded.tx_bps, samples = excluded.samples, gap_reason = excluded.gap_reason`,
        [u.id, new Date(k), b.n ? b.rx / b.n : null, b.n ? b.tx / b.n : null, b.n, b.gap],
      );
  }
  const raw = `${rawDays} days`;
  const agg = `${aggDays} days`;
  await db.query("delete from optics_samples where t < now() - $1::interval", [raw]);
  await db.query("delete from traffic_samples where t < now() - $1::interval", [raw]);
  await db.query("delete from health_samples where t < now() - $1::interval", [raw]);
  await db.query("delete from alarm_raw_events where received_at < now() - $1::interval", [raw]);
  await db.query("delete from optics_hourly where bucket < now() - $1::interval", [agg]);
  await db.query("delete from traffic_agg where bucket < now() - $1::interval", [agg]);
  await db.query("delete from login_attempts where at < now() - interval '30 days'");
  await db.query("delete from sessions where expires_at < now() - interval '7 days'");
  await db.query("delete from jobs where finished_at < now() - interval '30 days'");
}

export { PON_COUNT };
