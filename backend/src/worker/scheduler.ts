import type { Db } from "../db.js";
import { clearAlarm, raiseAlarm } from "./alarms.js";

export interface CollectorDef {
  id: string;
  label: string;
  source: string;
  intervalS: number;
  enabled: boolean;
  timeoutMs: number;
  run: () => Promise<void>;
}

const MAX_BACKOFF_S = 900;
/** Recuo exponencial sobre o intervalo, limitado a 15 minutos. */
export function nextDelayS(intervalS: number, failures: number): number {
  return failures === 0 ? intervalS : Math.min(MAX_BACKOFF_S, Math.max(intervalS, intervalS * 2 ** Math.min(failures, 8)));
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what}: tempo limite de ${Math.round(ms / 1000)}s excedido.`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Executa cada coletor no seu intervalo, com timeout, recuo em falhas e estado de saúde persistido. */
export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private busy = new Set<string>();
  private nextRun = new Map<string, number>();
  private failures = new Map<string, number>();

  constructor(
    private db: Db,
    private oltId: number,
    private defs: CollectorDef[],
    private log: (msg: string) => void = () => undefined,
  ) {}

  async register(): Promise<void> {
    for (const d of this.defs)
      await this.db.query(
        `insert into collectors (olt_id, id, label, source, interval_s, enabled) values ($1, $2, $3, $4, $5, $6)
         on conflict (olt_id, id) do update set label = excluded.label, source = excluded.source, interval_s = excluded.interval_s, enabled = excluded.enabled,
           last_error = case when excluded.enabled then collectors.last_error else null end`,
        [this.oltId, d.id, d.label, d.source, d.intervalS, d.enabled],
      );
  }

  start() {
    this.timer = setInterval(() => void this.tick(), 1000);
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(now = Date.now()): Promise<void> {
    await Promise.all(
      this.defs.filter((d) => d.enabled && !this.busy.has(d.id) && (this.nextRun.get(d.id) ?? 0) <= now).map((d) => this.runOne(d)),
    );
  }

  async runOne(d: CollectorDef): Promise<void> {
    this.busy.add(d.id);
    const key = `collector:${d.id}`;
    try {
      await withTimeout(d.run(), d.timeoutMs, d.label);
      this.failures.set(d.id, 0);
      await this.db.query("update collectors set last_attempt_at = now(), last_success_at = now(), failures = 0, last_error = null, next_run_at = now() + make_interval(secs => $3) where olt_id = $1 and id = $2", [this.oltId, d.id, d.intervalS]);
      await clearAlarm(this.db, this.oltId, key);
    } catch (e) {
      const failures = (this.failures.get(d.id) ?? 0) + 1;
      this.failures.set(d.id, failures);
      const error = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      this.log(`coletor ${d.id} falhou (${failures}x): ${error}`);
      await this.db.query("update collectors set last_attempt_at = now(), failures = $3, last_error = $4, next_run_at = now() + make_interval(secs => $5) where olt_id = $1 and id = $2", [this.oltId, d.id, failures, error, nextDelayS(d.intervalS, failures)]);
      if (failures >= 3)
        await raiseAlarm(this.db, { oltId: this.oltId, dedupKey: key, severity: "major", source: "Coletor do painel", scope: "olt", scopeLabel: d.label, entityId: null, type: "COLLECTION_FAILED", typeLabel: "Coleta sem resposta", evidence: `${failures} tentativas consecutivas sem sucesso. Último erro: ${error}` });
    } finally {
      this.nextRun.set(d.id, Date.now() + nextDelayS(d.intervalS, this.failures.get(d.id) ?? 0) * 1000);
      this.busy.delete(d.id);
    }
  }
}
