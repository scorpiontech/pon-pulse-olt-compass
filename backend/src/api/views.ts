import type { ApiConfig } from "../config.js";
import type {
  Alarm,
  Capability,
  Collector,
  InventoryCounts,
  Metric,
  Onu,
  OpticalLevel,
  OpticalThresholds,
  Operation,
  Profile,
  Quality,
  Uplink,
} from "../contract/types.js";
import { wifiRadioOf } from "../contract/types.js";
import { iso } from "../db.js";
import { initialChecks } from "../operations/plan.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

export const ids = {
  onu: (n: number) => `onu_${n}`,
  pon: (n: number) => `pon_${n}`,
  uplink: (n: number) => `upl_${n}`,
  alarm: (n: number) => `alm_${n}`,
  discovery: (n: number) => `dsc_${n}`,
  profile: (n: number) => `prf_${n}`,
  vlan: (n: number) => `vln_${n}`,
  user: (n: number) => `usr_${n}`,
  operation: (n: number) => `op_${n}`,
};
export function parseId(prefix: string, value: string): number | null {
  const m = new RegExp(`^${prefix}_(\\d{1,15})$`).exec(value);
  return m ? Number(m[1]) : null;
}

/** Leitura é "desatualizada" depois de três intervalos de coleta sem amostra nova. */
export const STALE_FACTOR = 3;

export function unavailable<T>(quality: Quality, reason: string, source: string | null = null, lastValidAt: Date | null = null, value: T | null = null): Metric<T> {
  return { value, quality, reason, lastValidAt: iso(lastValidAt), source };
}

/** Sem amostra → null com motivo. Amostra antiga → último valor marcado como desatualizado. */
export function metric<T>(value: T | null | undefined, at: Date | null | undefined, intervalS: number, source: string | null, missingReason: string, now = Date.now()): Metric<T> {
  if (value === null || value === undefined || !at) return unavailable("unavailable", missingReason, source, at ?? null);
  const age = (now - at.getTime()) / 1000;
  if (age > intervalS * STALE_FACTOR)
    return { value, quality: "stale", reason: `Sem amostra nova há ${Math.round(age / 60)} min; exibindo a última leitura válida.`, lastValidAt: at.toISOString(), source };
  return { value, quality: "available", reason: null, lastValidAt: at.toISOString(), source };
}

export function defaultThresholds(cfg: ApiConfig): OpticalThresholds {
  return {
    rxOnuWarnDbm: cfg.OPTICS_RX_ONU_WARN_DBM,
    rxOnuCritDbm: cfg.OPTICS_RX_ONU_CRIT_DBM,
    rxOltWarnDbm: cfg.OPTICS_RX_OLT_WARN_DBM,
    rxOltCritDbm: cfg.OPTICS_RX_OLT_CRIT_DBM,
  };
}

export function opticalLevel(rxOnu: number | null, rxOlt: number | null, t: OpticalThresholds): OpticalLevel | null {
  if (rxOnu === null && rxOlt === null) return null;
  if ((rxOnu !== null && rxOnu <= t.rxOnuCritDbm) || (rxOlt !== null && rxOlt <= t.rxOltCritDbm)) return "critical";
  if ((rxOnu !== null && rxOnu <= t.rxOnuWarnDbm) || (rxOlt !== null && rxOlt <= t.rxOltWarnDbm)) return "warning";
  return "ok";
}

export interface Ctx {
  cfg: ApiConfig;
  /** Intervalo do coletor de óptica (s) e motivo quando ele está desligado. */
  opticsIntervalS: number;
  opticsDisabledReason: string | null;
  inventoryIntervalS: number;
  stateDisabledReason: string | null;
  now: number;
}

const round1 = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);

/** Linha de onus (+ pon_label, profile_name, thresholds) → contrato. */
export function onuView(r: Row, ctx: Ctx): Onu {
  const src: string | null = r.optics_source ?? null;
  const thresholds: OpticalThresholds = r.thresholds ?? defaultThresholds(ctx.cfg);
  const opt = (v: number | null, missing: string): Metric<number> => {
    if (ctx.opticsDisabledReason && !r.optics_at) return unavailable("unsupported", ctx.opticsDisabledReason);
    // Última tentativa falhou: sem leitura agora, com o horário da última amostra válida.
    if (r.optics_error) return unavailable("unavailable", r.optics_error, src, r.optics_at);
    if (r.optics_at && v === null) return unavailable("unsupported", missing, src);
    return metric(round1(v), r.optics_at, ctx.opticsIntervalS, src, "Sem leitura óptica coletada para esta ONU.", ctx.now);
  };
  const rxOnu = opt(r.rx_onu_dbm, "A fonte não informou RX da ONU.");
  const rxOlt = opt(r.rx_olt_dbm, "A fonte não informou RX da OLT.");
  const txOnu = opt(r.tx_onu_dbm, "A fonte não informou TX da ONU.");
  const fresh = rxOnu.quality === "available" || rxOlt.quality === "available";

  let statusQuality: Quality;
  let statusReason: string | null = r.status_reason ?? null;
  if (!r.status_at) {
    statusQuality = ctx.stateDisabledReason ? "unsupported" : "unavailable";
    statusReason ??= ctx.stateDisabledReason ?? "Estado ainda não coletado.";
  } else if (ctx.stateDisabledReason) {
    statusQuality = "stale";
    statusReason = ctx.stateDisabledReason;
  } else if (statusReason?.startsWith("Falha na coleta de estado:") || (ctx.now - r.status_at.getTime()) / 1000 > ctx.inventoryIntervalS * STALE_FACTOR) {
    statusQuality = "stale";
    statusReason ??= "Estado sem atualização recente; exibindo o último valor.";
  } else statusQuality = "available";

  return {
    id: ids.onu(r.id),
    serial: r.serial,
    model: r.model,
    label: r.label,
    ponId: ids.pon(r.pon_id),
    ponLabel: r.pon_label,
    onuId: r.onu_number,
    status: r.status,
    statusQuality,
    statusReason,
    profileId: r.profile_id ? ids.profile(r.profile_id) : null,
    profileName: r.profile_name ?? null,
    profileVersion: r.profile_version ?? null,
    serviceVlan: r.service_vlan ?? null,
    rxOnuDbm: rxOnu,
    rxOltDbm: rxOlt,
    txOnuDbm: txOnu,
    opticalLevel: fresh ? opticalLevel(rxOnu.value, rxOlt.value, thresholds) : null,
    lastOpticalReadingAt: iso(r.optics_at),
    authorizedAt: r.authorized_at.toISOString(),
  };
}

export const ONU_SELECT = `
  select o.*, p.label as pon_label, pr.name as profile_name, pv.thresholds
    from onus o
    join pon_ports p on p.id = o.pon_id
    left join profiles pr on pr.id = o.profile_id
    left join profile_versions pv on pv.profile_id = o.profile_id and pv.version = o.profile_version`;

export function countsOf(r: Row | undefined): InventoryCounts {
  return { authorized: r?.authorized ?? 0, online: r?.online ?? 0, offline: r?.offline ?? 0, unknown: r?.unknown ?? 0 };
}
export const COUNTS_SQL = `
  count(*)::int as authorized,
  count(*) filter (where status = 'online')::int as online,
  count(*) filter (where status = 'offline')::int as offline,
  count(*) filter (where status = 'unknown')::int as unknown`;

export function alarmView(r: Row): Alarm {
  return {
    id: ids.alarm(r.id),
    severity: r.severity,
    source: r.source,
    scope: r.scope,
    scopeLabel: r.scope_label,
    entityId: r.entity_id,
    type: r.type,
    typeLabel: r.type_label,
    evidence: r.evidence,
    openedAt: r.opened_at.toISOString(),
    lastOccurrenceAt: r.last_occurrence_at.toISOString(),
    occurrences: r.occurrences,
    acknowledgedAt: iso(r.acknowledged_at),
    acknowledgedBy: r.acknowledged_by,
    clearedAt: iso(r.cleared_at),
  };
}

export function uplinkView(r: Row, intervalS: number, now: number): Uplink {
  return {
    id: ids.uplink(r.id),
    name: r.name,
    physicalPort: r.physical_port,
    ifIndex: r.if_index ?? 0,
    ifDescr: r.if_descr ?? r.if_match,
    speedBps: r.speed_bps ?? null,
    operStatus: r.status_error
      ? unavailable("unavailable", r.status_error, "SNMP IF-MIB", r.status_at)
      : metric<"up" | "down">(r.oper_status, r.status_at, intervalS, "SNMP IF-MIB", "Interface ainda não localizada por SNMP.", now),
  };
}

export function profileView(versions: Row[]): Profile {
  const cur = versions[0] as Row;
  return {
    id: ids.profile(cur.profile_id),
    name: cur.name,
    version: cur.version,
    models: cur.models,
    serviceType: cur.service_type ?? "bridge",
    wifiRadio: wifiRadioOf(cur.service_type ?? "bridge", cur.wifi_radio),
    onuType: cur.onu_type ?? null,
    authMode: cur.auth_mode,
    vlanMode: cur.vlan_mode,
    vlan: cur.vlan,
    lanPort: cur.lan_port,
    lineProfile: cur.line_profile,
    homologation: cur.homologation,
    homologationNote: cur.homologation_note,
    thresholds: cur.thresholds,
    versions: versions.map((v) => ({ version: v.version, at: v.created_at.toISOString(), note: v.note })),
  };
}

export function capabilityView(r: Row): Capability {
  return { id: r.id, label: r.label, kind: r.kind, state: r.state, source: r.source, reason: r.reason };
}

export function collectorView(r: Row, now: number): Collector {
  const delay = r.last_success_at ? Math.round((now - r.last_success_at.getTime()) / 1000) : null;
  const health: Collector["health"] = !r.enabled ? "disabled" : r.failures >= 3 || !r.last_success_at ? "failing" : r.failures > 0 ? "degraded" : "ok";
  return {
    id: r.id,
    label: r.label,
    source: r.source,
    intervalSeconds: r.interval_s,
    lastSuccessAt: iso(r.last_success_at),
    delaySeconds: delay,
    health: r.enabled && !r.last_attempt_at ? "degraded" : health,
    detail: r.enabled ? (r.last_error ?? (!r.last_attempt_at ? "Aguardando a primeira execução do worker." : null)) : "Desligado na configuração do servidor.",
  };
}

export function operationView(r: Row, steps: Row[]): Operation {
  return {
    id: ids.operation(r.id),
    kind: r.kind,
    status: r.status,
    simulated: r.simulated,
    target: r.target,
    profile: r.profile,
    requestedBy: { name: r.requested_by_name, role: r.requested_by_role },
    idempotencyKey: r.idempotency_key,
    createdAt: r.created_at.toISOString(),
    startedAt: iso(r.started_at),
    finishedAt: iso(r.finished_at),
    preconditions: r.preconditions,
    steps: steps.map((s) => ({ index: s.idx, name: s.name, kind: s.kind, command: s.command, status: s.status, startedAt: iso(s.started_at), finishedAt: iso(s.finished_at), detail: s.detail })),
    appliedChanges: r.applied_changes,
    persistence: r.persistence,
    checks: r.checks ?? initialChecks(r.kind),
    recovery: r.recovery ?? null,
    summary: r.summary,
  };
}
