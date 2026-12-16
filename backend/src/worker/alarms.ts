import type { AlarmScope, AlarmSeverity } from "../contract/types.js";
import type { Db } from "../db.js";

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
export async function raiseAlarm(db: Db, a: AlarmSignal, at = new Date()): Promise<void> {
  await db.query(
    `insert into alarms (olt_id, dedup_key, severity, source, scope, scope_label, entity_id, type, type_label, evidence, opened_at, last_occurrence_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
     on conflict (olt_id, dedup_key) where cleared_at is null
     do update set occurrences = alarms.occurrences + 1, last_occurrence_at = excluded.last_occurrence_at, evidence = excluded.evidence`,
    [a.oltId, a.dedupKey, a.severity, a.source, a.scope, a.scopeLabel, a.entityId, a.type, a.typeLabel, a.evidence, at],
  );
}

/** Normaliza o alarme aberto com a chave; sem alarme aberto, não faz nada. */
export async function clearAlarm(db: Db, oltId: number, dedupKey: string, at = new Date()): Promise<boolean> {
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

export async function applySyslog(db: Db, oltId: number, message: string, rules: SyslogRule[] = SYSLOG_RULES): Promise<"raised" | "cleared" | "unmatched"> {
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
