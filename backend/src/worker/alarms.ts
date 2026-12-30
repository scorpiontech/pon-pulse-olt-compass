import type { AlarmScope, AlarmSeverity } from "../contract/types.js";
import type { Db } from "../db.js";
import type { OnuStateEntry } from "../driver/an6001.js";
import { redactSecrets } from "../driver/templates.js";

type Queryable = Pick<Db, "query">;

export interface AlarmSignal {
  oltId: number;
  /** Origem + entidade + tipo: eventos equivalentes compartilham a chave. */
  dedupKey: string;
  severity: AlarmSeverity;
  source: string;
  scope: AlarmScope;
  scopeLabel: string;
  entityId: string | null;
  type: string;
  typeLabel: string;
  evidence: string;
}

/** Abre o alarme ou, se já houver um aberto com a mesma chave, só conta a ocorrência. */
export async function raiseAlarm(db: Queryable, a: AlarmSignal, at = new Date()): Promise<void> {
  await db.query(
    `insert into alarms (olt_id, dedup_key, severity, source, scope, scope_label, entity_id, type, type_label, evidence, opened_at, last_occurrence_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
     on conflict (olt_id, dedup_key) where cleared_at is null
     do update set occurrences = alarms.occurrences + 1, last_occurrence_at = excluded.last_occurrence_at, evidence = excluded.evidence`,
    [a.oltId, a.dedupKey, a.severity, a.source, a.scope, a.scopeLabel, a.entityId, a.type, a.typeLabel, a.evidence, at],
  );
}

/** Normaliza o alarme aberto com a chave; sem alarme aberto, não faz nada. */
export async function clearAlarm(db: Queryable, oltId: number, dedupKey: string, at = new Date()): Promise<boolean> {
  const r = await db.query("update alarms set cleared_at = $3 where olt_id = $1 and dedup_key = $2 and cleared_at is null", [oltId, dedupKey, at]);
  return (r.rowCount ?? 0) > 0;
}

/**
 * Regras de syslog → alarme. Fica vazia até que mensagens reais da RP1300-IB comprovem
 * o texto de cada evento (LOS, dying gasp...). Até lá o syslog recebido é só registrado
 * em alarm_raw_events, de onde saem as fixtures para escrever as regras.
 */
export interface SyslogRule {
  pattern: RegExp;
  kind: "raise" | "clear";
  build(m: RegExpExecArray, oltId: number): AlarmSignal;
}
export const SYSLOG_RULES: SyslogRule[] = [];

export async function applySyslog(db: Queryable, oltId: number, message: string, rules: SyslogRule[] = SYSLOG_RULES): Promise<"raised" | "cleared" | "unmatched"> {
  for (const rule of rules) {
    const m = rule.pattern.exec(message);
    if (!m) continue;
    const signal = rule.build(m, oltId);
    if (rule.kind === "raise") {
      await raiseAlarm(db, signal);
      return "raised";
    }
    await clearAlarm(db, oltId, signal.dedupKey);
    return "cleared";
  }
  return "unmatched";
}

// ---- Motivos de queda lidos via `show onu state` (AN6001-G16 / RP1300-IB) ----

export interface OnuOfflineRule {
  match: RegExp;
  type: string;
  typeLabel: string;
  severity: AlarmSeverity;
}

/**
 * Regras comprovadas em capturas reais de `show onu state` (2026-12-30):
 * - `Onu loss`: fibra desconectada (3/3).
 * - `Onu inactive`: fonte desligada (2/2; pode ocorrer em outros motivos de inatividade).
 */
export const ONU_OFFLINE_RULES: readonly OnuOfflineRule[] = [
  { match: /^onu loss$/i, type: "LOS", typeLabel: "Perda de sinal (LOS)", severity: "major" },
  { match: /^onu inactive$/i, type: "ONU_INACTIVE", typeLabel: "ONU inativa (possível queda de energia)", severity: "major" },
];

export const ONU_STATE_EVENT_SOURCE = "Telnet: show onu state";

/** Mesma chave na abertura e na normalização para a ONU nunca ficar presa em Ativos. */
export const onuOfflineAlarmKey = (onuDbId: number): string => `onu_state:onu:${onuDbId}:offline`;

export function classifyOnuOfflineReason(reason: string): { type: string; typeLabel: string; severity: AlarmSeverity } {
  const clean = reason.trim();
  for (const rule of ONU_OFFLINE_RULES) {
    if (rule.match.test(clean)) return { type: rule.type, typeLabel: rule.typeLabel, severity: rule.severity };
  }
  return { type: "ONU_OFFLINE", typeLabel: `Queda da ONU (${clean})`, severity: "major" };
}

export function buildOnuOfflineAlarm(
  oltId: number,
  onuDbId: number,
  ponLabel: string,
  onuNumber: number,
  serial: string,
  entry: OnuStateEntry,
): AlarmSignal {
  const reason = entry.reason ?? "desconhecido";
  const c = classifyOnuOfflineReason(reason);
  const when = entry.lastOffTime ? ` (queda em ${entry.lastOffTime})` : "";
  return {
    oltId,
    dedupKey: onuOfflineAlarmKey(onuDbId),
    severity: c.severity,
    source: ONU_STATE_EVENT_SOURCE,
    scope: "onu",
    scopeLabel: `ONU ${ponLabel}:${onuNumber} · ${serial}`,
    entityId: `onu_${onuDbId}`,
    type: c.type,
    typeLabel: c.typeLabel,
    evidence: `Motivo informado pela OLT: "${reason}"${when}.`,
  };
}

/** Linhas `[M12]` são auditoria de comandos digitados na CLI e podem conter senhas de PPPoE/Wi-Fi. */
export function isCliAuditSyslog(payload: string): boolean {
  return /\[M12\]/.test(payload);
}

/** Limpa a mensagem de syslog para `alarm_raw_events`; retorna null para linhas de comandos da CLI. */
export function sanitizeSyslogPayload(raw: string): string | null {
  const clean = raw.replace(/[^\x20-\x7e\u00a0-\uffff]/g, " ").slice(0, 2000);
  if (isCliAuditSyslog(clean)) return null;
  return redactSecrets(clean);
}
