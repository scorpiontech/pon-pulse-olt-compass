import { randomBytes } from "node:crypto";
import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z, ZodError } from "zod";
import type { ApiConfig } from "../config.js";
import { computeRates, type CounterSample } from "../contract/traffic.js";
import type {
  Dashboard,
  InventoryCounts,
  Metric,
  OnuDetail,
  OperationPreview,
  OpticsHistory,
  OpticsPoint,
  OpticsRefreshResult,
  Page,
  PonPort,
  Role,
  SystemInfo,
  TrafficHistory,
  TrafficPoint,
} from "../contract/types.js";
import { iso, type Db } from "../db.js";
import { OLT_MODEL } from "../olt.js";
import { authenticate, csrfMatches, hasRole, login, revoke, toSession, type AuthContext } from "./auth.js";
import { HttpError, notFound } from "./errors.js";
import {
  alarmView,
  capabilityView,
  collectorView,
  COUNTS_SQL,
  countsOf,
  defaultThresholds,
  ids,
  metric,
  ONU_SELECT,
  onuView,
  operationView,
  parseId,
  profileView,
  STALE_FACTOR,
  unavailable,
  uplinkView,
  type Ctx,
} from "./views.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;
const COOKIE = "gtech_session";
const MAX_RANGE_MS = 31 * 86400_000;
const WRITE_DISABLED = "Escritas na OLT estão desabilitadas nesta versão do servidor: nenhum fluxo de escrita foi homologado no firmware.";

declare module "fastify" {
  interface FastifyRequest {
    auth: AuthContext | null;
  }
}

const pageQuery = {
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
};
const rangeQuery = z.object({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }) });

function parseRange(q: unknown): { from: Date; to: Date } {
  const r = rangeQuery.parse(q);
  const from = new Date(r.from);
  const to = new Date(r.to);
  if (from >= to) throw new HttpError(400, "invalid_range", "Intervalo de datas inválido.");
  if (to.getTime() - from.getTime() > MAX_RANGE_MS) throw new HttpError(400, "range_too_long", "O intervalo máximo é de 31 dias.");
  return { from, to };
}
function idParam(req: FastifyRequest, prefix: string, what: string): number {
  const id = parseId(prefix, String((req.params as Row)["id"] ?? ""));
  if (id === null) throw notFound(what);
  return id;
}
function paged<T>(items: T[], total: number, page: number, pageSize: number): Page<T> {
  return { items, page, pageSize, total };
}

export interface AppDeps {
  db: Db;
  cfg: ApiConfig;
  oltId: number;
  logger?: boolean;
}

export async function buildApp({ db, cfg, oltId, logger = false }: AppDeps): Promise<FastifyInstance> {
  // Atrás do Nginx no loopback: o IP do cliente vem de X-Forwarded-For só desse salto.
  const app = Fastify({
    logger: logger ? { redact: ["req.headers.cookie", "req.headers.authorization", "req.headers['x-csrf-token']"] } : false,
    trustProxy: "127.0.0.1",
    bodyLimit: 32 * 1024,
  });
  await app.register(cookie);
  app.decorateRequest("auth", null);

  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
    if (err instanceof ZodError) {
      const first = err.issues[0];
      return reply.status(400).send({ error: { code: "invalid_request", message: `Parâmetro inválido: ${first?.path.join(".") || "corpo"}.` } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500)
      return reply.status(status).send({ error: { code: "invalid_request", message: "Requisição inválida." } });
    req.log.error(err);
    return reply.status(500).send({ error: { code: "internal_error", message: "Erro interno do servidor." } });
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: "not_found", message: "Rota não encontrada." } }));

  app.addHook("onRequest", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    reply.header("X-Content-Type-Options", "nosniff");
    // Mutações só da própria origem do painel.
    if (req.method !== "GET" && req.method !== "HEAD") {
      const origin = req.headers.origin;
      if (origin && origin !== cfg.PUBLIC_ORIGIN) throw new HttpError(403, "bad_origin", "Origem não autorizada.");
    }
    req.auth = await authenticate(db, req.cookies[COOKIE]);
  });

  /** Exige sessão, papel mínimo e, em mutações, o token CSRF da sessão. */
  const guard = (min: Role, action: string) => async (req: FastifyRequest) => {
    if (!req.auth) throw new HttpError(401, "unauthenticated", "Sessão ausente ou expirada.");
    if (req.method !== "GET" && !csrfMatches(req.auth.csrfToken, req.headers["x-csrf-token"]))
      throw new HttpError(403, "csrf", "Token CSRF ausente ou inválido.");
    if (!hasRole(req.auth.user.role, min)) {
      await audit(req, action, null, "denied", { reason: "role" });
      throw new HttpError(403, "forbidden", `Seu papel não permite ${action}.`);
    }
  };
  const read = { preHandler: guard("viewer", "consultar") };

  async function audit(req: FastifyRequest, action: string, target: string | null, outcome: string, detail: Row = {}) {
    await db.query("insert into audit_log (username, role, ip, action, target, outcome, detail) values ($1, $2, $3, $4, $5, $6, $7)", [
      req.auth?.user.name ?? null,
      req.auth?.user.role ?? null,
      req.ip,
      action,
      target,
      outcome,
      JSON.stringify(detail),
    ]);
  }

  async function collectors(): Promise<Map<string, Row>> {
    const r = await db.query("select * from collectors where olt_id = $1", [oltId]);
    return new Map(r.rows.map((c) => [c.id as string, c]));
  }
  async function capabilities(): Promise<Map<string, Row>> {
    const r = await db.query("select * from capabilities where olt_id = $1 order by position", [oltId]);
    return new Map(r.rows.map((c) => [c.id as string, c]));
  }
  const NOT_REPORTED = "O worker ainda não registrou esta capacidade.";
  const offReason = (caps: Map<string, Row>, id: string): string | null => {
    const c = caps.get(id);
    if (!c) return NOT_REPORTED;
    return c.state === "verified" ? null : (c.reason ?? "Capacidade desabilitada na configuração do servidor.");
  };
  async function context(): Promise<Ctx> {
    const [cols, caps] = await Promise.all([collectors(), capabilities()]);
    return {
      cfg,
      opticsIntervalS: cols.get("optics")?.interval_s ?? 600,
      opticsDisabledReason: offReason(caps, "optics"),
      inventoryIntervalS: cols.get("inventory")?.interval_s ?? 90,
      stateDisabledReason: offReason(caps, "onu_state"),
      now: Date.now(),
    };
  }

  /** Inventário por PON: zero só quando a porta foi coletada e interpretada por completo. */
  function inventoryMetric(counts: InventoryCounts, pons: Row[], col: Row | undefined, off: string | null, now: number): Metric<InventoryCounts> {
    const source = col?.source ?? null;
    if (off) return unavailable("unsupported", off, source);
    const never = pons.filter((p) => !p.inventory_at);
    if (never.length === pons.length) return unavailable("unavailable", pons[0]?.inventory_error ?? "Inventário ainda não coletado.", source);
    const limit = (col?.interval_s ?? 90) * STALE_FACTOR * 1000;
    const oldest = new Date(Math.min(...pons.filter((p) => p.inventory_at).map((p) => p.inventory_at.getTime())));
    const bad = pons.filter((p) => !p.inventory_at || p.inventory_error || now - p.inventory_at.getTime() > limit);
    if (bad.length > 0) {
      const labels = bad.map((p) => p.label).join(", ");
      return unavailable("stale", `Coleta sem resposta válida em ${labels}; exibindo o último inventário válido.`, source, oldest, counts);
    }
    return { value: counts, quality: "available", reason: null, lastValidAt: oldest.toISOString(), source };
  }

  // ---- Sessão ----
  app.get("/api/v1/session", async (req) => {
    if (!req.auth) throw new HttpError(401, "unauthenticated", "Sessão ausente ou expirada.");
    return toSession(req.auth);
  });
  app.post("/api/v1/session", async (req, reply) => {
    const body = z.object({ username: z.string().min(1).max(64), password: z.string().min(1).max(256) }).parse(req.body);
    const { token, auth } = await login(db, cfg, body.username, body.password, req.ip);
    reply.setCookie(COOKIE, token, { httpOnly: true, secure: cfg.COOKIE_SECURE, sameSite: "strict", path: "/api", maxAge: cfg.SESSION_TTL_HOURS * 3600 });
    req.auth = auth;
    await audit(req, "session.login", null, "ok");
    return toSession(auth);
  });
  app.delete("/api/v1/session", { preHandler: guard("viewer", "encerrar a sessão") }, async (req, reply) => {
    await revoke(db, (req.auth as AuthContext).tokenHash);
    await audit(req, "session.logout", null, "ok");
    reply.clearCookie(COOKIE, { path: "/api" });
    return reply.status(204).send();
  });

  // ---- Dashboard e PONs ----
  app.get("/api/v1/dashboard", read, async (): Promise<Dashboard> => {
    const now = Date.now();
    const [cols, caps] = await Promise.all([collectors(), capabilities()]);
    const olt = (await db.query("select * from olts where id = $1", [oltId])).rows[0] as Row;
    const pons = (await db.query("select * from pon_ports where olt_id = $1 order by number", [oltId])).rows;
    const counts = countsOf((await db.query(`select ${COUNTS_SQL} from onus where olt_id = $1 and removed_at is null`, [oltId])).rows[0]);
    const health = cols.get("health");
    const hInt = health?.interval_s ?? 60;
    const last = (await db.query("select * from health_samples where olt_id = $1 order by t desc limit 1", [oltId])).rows[0] as Row | undefined;
    const lastUp = (await db.query("select * from health_samples where olt_id = $1 and agent_uptime_s is not null order by t desc limit 1", [oltId])).rows[0] as Row | undefined;
    const lastCpu = (await db.query("select * from health_samples where olt_id = $1 and cpu_percent is not null order by t desc limit 1", [oltId])).rows[0] as Row | undefined;
    const hSrc = health?.source ?? null;
    const failing = last && !last.reachable ? "A OLT não respondeu à última consulta SNMP." : null;

    const discOff = offReason(caps, "discoveries");
    const cpuOff = offReason(caps, "cpu");
    const upOff = offReason(caps, "agent_uptime");
    const sysOff = offReason(caps, "sys_uptime");
    const disc = (await db.query("select count(*)::int as n from discoveries where olt_id = $1 and gone_at is null", [oltId])).rows[0].n as number;
    const cpu: Metric<number> = cpuOff
      ? unavailable("unsupported", cpuOff)
      : failing
        ? unavailable("unavailable", failing, hSrc, lastCpu?.t ?? null)
        : metric(lastCpu?.cpu_percent, lastCpu?.t, hInt, hSrc, "CPU ainda não coletada.", now);
    const lastSuccess = [...cols.values()].map((c) => c.last_success_at as Date | null).filter((d): d is Date => d !== null);
    return {
      olt: { id: `olt_${olt.id}`, name: olt.name, model: olt.model ?? OLT_MODEL, firmware: olt.firmware_reported ?? "não identificado" },
      reachable: !health?.enabled
        ? unavailable("unsupported", "Coletor de saúde desligado na configuração do servidor.")
        : metric<boolean>(last?.reachable, last?.t, hInt, hSrc, "Alcance da OLT ainda não verificado.", now),
      inventory: inventoryMetric(counts, pons, cols.get("inventory"), offReason(caps, "inventory"), now),
      onuState: { quality: offReason(caps, "onu_state") ? "unsupported" : "available", reason: offReason(caps, "onu_state") },
      pendingDiscoveries: discOff ? unavailable("unsupported", discOff) : metric(disc, cols.get("inventory")?.last_success_at, cols.get("inventory")?.interval_s ?? 90, cols.get("inventory")?.source ?? null, "Descobertas ainda não coletadas.", now),
      cpu: { ...cpu, scope: lastCpu?.cpu_scope ?? "Escopo não informado" },
      agentUptimeSeconds: upOff
        ? unavailable("unsupported", upOff)
        : failing
          ? unavailable("unavailable", failing, hSrc, lastUp?.t ?? null)
          : metric(lastUp?.agent_uptime_s, lastUp?.t, hInt, hSrc, "sysUpTime.0 ainda não coletado.", now),
      systemUptimeSeconds: unavailable("unsupported", sysOff ?? "Uptime do sistema sem fonte validada."),
      lastCollectionAt: lastSuccess.length ? new Date(Math.max(...lastSuccess.map((d) => d.getTime()))).toISOString() : null,
    };
  });

  app.get("/api/v1/pons", read, async (): Promise<{ items: PonPort[] }> => {
    const now = Date.now();
    const [cols, caps] = await Promise.all([collectors(), capabilities()]);
    const pons = (await db.query("select * from pon_ports where olt_id = $1 order by number", [oltId])).rows;
    const counts = new Map(
      (await db.query(`select pon_id, ${COUNTS_SQL} from onus where olt_id = $1 and removed_at is null group by pon_id`, [oltId])).rows.map((r) => [r.pon_id as number, r]),
    );
    const disc = new Map(
      (await db.query("select pon_id, count(*)::int as n from discoveries where olt_id = $1 and gone_at is null group by pon_id", [oltId])).rows.map((r) => [r.pon_id as number, r.n as number]),
    );
    const off = offReason(caps, "inventory");
    return {
      items: pons.map((p) => ({
        id: ids.pon(p.id),
        number: p.number,
        label: p.label,
        name: p.name,
        authMode: p.auth_mode ?? "Não identificado",
        counts: inventoryMetric(countsOf(counts.get(p.id)), [p], cols.get("inventory"), off, now),
        pendingDiscoveries: disc.get(p.id) ?? 0,
        moduleTxDbm: unavailable("unsupported", "TX do módulo PON sem fonte validada na RP1300-IB."),
      })),
    };
  });

  // ---- ONUs ----
  app.get("/api/v1/onus", read, async (req) => {
    const q = z
      .object({ ...pageQuery, ponId: z.string().optional(), status: z.enum(["online", "offline", "unknown"]).optional(), serial: z.string().max(32).optional() })
      .parse(req.query);
    const where = ["o.olt_id = $1", "o.removed_at is null"];
    const args: unknown[] = [oltId];
    if (q.ponId) {
      const pon = parseId("pon", q.ponId);
      if (pon === null) throw new HttpError(400, "invalid_request", "Parâmetro inválido: ponId.");
      args.push(pon);
      where.push(`o.pon_id = $${args.length}`);
    }
    if (q.status) {
      args.push(q.status);
      where.push(`o.status = $${args.length}`);
    }
    if (q.serial?.trim()) {
      args.push(q.serial.trim().toUpperCase());
      where.push(`position($${args.length} in upper(o.serial)) > 0`);
    }
    const cond = where.join(" and ");
    const total = (await db.query(`select count(*)::int as n from onus o where ${cond}`, args)).rows[0].n as number;
    const rows = (
      await db.query(`${ONU_SELECT} where ${cond} order by p.number, o.onu_number limit $${args.length + 1} offset $${args.length + 2}`, [...args, q.pageSize, (q.page - 1) * q.pageSize])
    ).rows;
    const ctx = await context();
    return paged(rows.map((r) => onuView(r, ctx)), total, q.page, q.pageSize);
  });

  async function loadOnu(id: number): Promise<Row> {
    const r = (await db.query(`${ONU_SELECT} where o.id = $1 and o.olt_id = $2`, [id, oltId])).rows[0];
    if (!r) throw notFound("ONU");
    return r;
  }
  async function loadProfile(profileId: number) {
    const v = (await db.query("select pv.*, p.name from profile_versions pv join profiles p on p.id = pv.profile_id where pv.profile_id = $1 order by version desc", [profileId])).rows;
    return v.length ? profileView(v) : null;
  }

  app.get("/api/v1/onus/:id", read, async (req): Promise<OnuDetail> => {
    const row = await loadOnu(idParam(req, "onu", "ONU"));
    const ctx = await context();
    const events = (await db.query("select * from onu_events where onu_id = $1 order by at desc limit 100", [row.id])).rows;
    const history = (await db.query("select * from onu_address_history where onu_id = $1 order by valid_from desc", [row.id])).rows;
    return {
      ...onuView(row, ctx),
      events: events.map((e) => ({ id: `evt_${e.id}`, at: e.at.toISOString(), kind: e.kind, message: e.message, source: e.source })),
      addressHistory: history.map((h) => ({ ponLabel: h.pon_label, onuId: h.onu_number, from: h.valid_from.toISOString(), to: iso(h.valid_to) })),
      profile: row.profile_id ? await loadProfile(row.profile_id) : null,
      thresholds: row.thresholds ?? defaultThresholds(cfg),
    };
  });

  app.get("/api/v1/onus/:id/optics", read, async (req): Promise<OpticsHistory> => {
    const row = await loadOnu(idParam(req, "onu", "ONU"));
    const { from, to } = parseRange(req.query);
    const useRaw = from.getTime() >= Date.now() - cfg.RETENTION_RAW_DAYS * 86400_000;
    const step = useRaw ? ((await collectors()).get("optics")?.interval_s ?? 600) : 3600;
    const rows = (
      await db.query(
        useRaw
          ? "select t, rx_onu_dbm, rx_olt_dbm, tx_onu_dbm from optics_samples where onu_id = $1 and t between $2 and $3 order by t"
          : "select bucket as t, rx_onu_dbm, rx_olt_dbm, tx_onu_dbm from optics_hourly where onu_id = $1 and bucket between $2 and $3 order by bucket",
        [row.id, from, to],
      )
    ).rows;
    const r1 = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
    const points: OpticsPoint[] = [];
    let prev: number | null = null;
    for (const s of rows) {
      const t = (s.t as Date).getTime();
      // Intervalo sem amostras vira lacuna explícita, para o gráfico não ligar os pontos.
      if (prev !== null && t - prev > step * 2500) points.push({ t: new Date(prev + step * 1000).toISOString(), rxOnuDbm: null, rxOltDbm: null, txOnuDbm: null });
      points.push({ t: s.t.toISOString(), rxOnuDbm: r1(s.rx_onu_dbm), rxOltDbm: r1(s.rx_olt_dbm), txOnuDbm: r1(s.tx_onu_dbm) });
      prev = t;
    }
    return { onuId: ids.onu(row.id), from: from.toISOString(), to: to.toISOString(), stepSeconds: step, thresholds: row.thresholds ?? defaultThresholds(cfg), points };
  });

  app.post("/api/v1/onus/:id/optics/refresh", { preHandler: guard("operator", "solicitar coleta óptica") }, async (req): Promise<OpticsRefreshResult> => {
    const row = await loadOnu(idParam(req, "onu", "ONU"));
    const off = offReason(await capabilities(), "optics");
    if (off) {
      await audit(req, "optics.refresh", ids.onu(row.id), "unavailable", { reason: off });
      throw new HttpError(409, "capability_disabled", `Coleta óptica indisponível: ${off}`);
    }
    if (row.removed_at) throw new HttpError(409, "target_changed", "A ONU não está mais no inventário.");
    const recent = (
      await db.query(
        "select extract(epoch from now() - created_at)::int as age from jobs where kind = 'optics_refresh' and (payload->>'onuId')::bigint = $1 order by id desc limit 1",
        [row.id],
      )
    ).rows[0];
    if (recent && recent.age < cfg.OPTICS_REFRESH_MIN_INTERVAL_S)
      throw new HttpError(429, "refresh_limited", `Coleta sob demanda limitada: aguarde ${cfg.OPTICS_REFRESH_MIN_INTERVAL_S - recent.age}s para esta ONU.`);
    const job = (
      await db.query("insert into jobs (olt_id, kind, payload, priority, requested_by) values ($1, 'optics_refresh', $2, 10, $3) returning id, created_at", [
        oltId,
        JSON.stringify({ onuId: row.id }),
        req.auth?.user.name,
      ])
    ).rows[0] as Row;
    await audit(req, "optics.refresh", ids.onu(row.id), "queued", { jobId: job.id });
    // A leitura é feita pelo worker, na fila da OLT; a API só acompanha o resultado.
    const deadline = Date.now() + 25_000;
    let done: Row | undefined;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 400));
      const j = (await db.query("select * from jobs where id = $1", [job.id])).rows[0] as Row;
      if (j.status === "done" || j.status === "failed") {
        done = j;
        break;
      }
    }
    const onu = onuView(await loadOnu(row.id), await context());
    const queuedAt = job.created_at.toISOString();
    if (!done) return { status: "failed", queuedAt, completedAt: new Date().toISOString(), queueWaitMs: Date.now() - job.created_at.getTime(), reason: "A coleta continua na fila da OLT; a leitura aparecerá quando for concluída.", onu };
    return {
      status: done.status === "done" ? "completed" : "failed",
      queuedAt,
      completedAt: done.finished_at.toISOString(),
      queueWaitMs: (done.started_at ?? done.finished_at).getTime() - job.created_at.getTime(),
      reason: done.status === "done" ? null : (done.error ?? "Falha na coleta."),
      onu,
    };
  });

  app.get("/api/v1/discoveries", read, async () => {
    const rows = (await db.query("select d.*, p.label as pon_label from discoveries d join pon_ports p on p.id = d.pon_id where d.olt_id = $1 and d.gone_at is null order by d.first_seen_at desc", [oltId])).rows;
    const profiles = (await db.query("select distinct on (profile_id) profile_id, models, homologation from profile_versions order by profile_id, version desc")).rows;
    return {
      items: rows.map((d) => ({
        id: ids.discovery(d.id),
        serial: d.serial,
        model: d.model,
        ponId: ids.pon(d.pon_id),
        ponLabel: d.pon_label,
        firstSeenAt: d.first_seen_at.toISOString(),
        lastSeenAt: d.last_seen_at.toISOString(),
        compatibleProfileIds: profiles.filter((p) => p.homologation === "approved" && (p.models as string[]).includes(d.model)).map((p) => ids.profile(p.profile_id)),
      })),
    };
  });

  // ---- Alarmes ----
  app.get("/api/v1/alarms", read, async (req) => {
    const q = z
      .object({ ...pageQuery, state: z.enum(["active", "cleared"]).optional(), severity: z.enum(["critical", "major", "minor", "warning"]).optional(), scope: z.enum(["olt", "pon", "onu"]).optional() })
      .parse(req.query);
    const where = ["olt_id = $1"];
    const args: unknown[] = [oltId];
    if (q.state) where.push(q.state === "active" ? "cleared_at is null" : "cleared_at is not null");
    if (q.severity) {
      args.push(q.severity);
      where.push(`severity = $${args.length}`);
    }
    if (q.scope) {
      args.push(q.scope);
      where.push(`scope = $${args.length}`);
    }
    const cond = where.join(" and ");
    const total = (await db.query(`select count(*)::int as n from alarms where ${cond}`, args)).rows[0].n as number;
    const rows = (await db.query(`select * from alarms where ${cond} order by last_occurrence_at desc, id desc limit $${args.length + 1} offset $${args.length + 2}`, [...args, q.pageSize, (q.page - 1) * q.pageSize])).rows;
    return paged(rows.map(alarmView), total, q.page, q.pageSize);
  });

  app.post("/api/v1/alarms/:id/acknowledge", { preHandler: guard("operator", "reconhecer alarmes") }, async (req) => {
    const id = idParam(req, "alm", "Alarme");
    // Só registra o operador no painel; nada é enviado à OLT.
    await db.query("update alarms set acknowledged_at = now(), acknowledged_by = $3 where id = $1 and olt_id = $2 and acknowledged_at is null", [id, oltId, req.auth?.user.name]);
    const row = (await db.query("select * from alarms where id = $1 and olt_id = $2", [id, oltId])).rows[0];
    if (!row) throw notFound("Alarme");
    await audit(req, "alarm.acknowledge", ids.alarm(id), "ok");
    return alarmView(row);
  });

  // ---- Uplinks ----
  app.get("/api/v1/uplinks", read, async () => {
    const interval = (await collectors()).get("uplink")?.interval_s ?? 30;
    const rows = (await db.query("select * from uplinks where olt_id = $1 order by id", [oltId])).rows;
    return { items: rows.map((u) => uplinkView(u, interval, Date.now())) };
  });

  app.get("/api/v1/uplinks/:id/traffic", read, async (req): Promise<TrafficHistory> => {
    const id = idParam(req, "upl", "Uplink");
    const u = (await db.query("select * from uplinks where id = $1 and olt_id = $2", [id, oltId])).rows[0] as Row | undefined;
    if (!u) throw notFound("Uplink");
    const { from, to } = parseRange(req.query);
    const col = (await collectors()).get("uplink");
    const interval = col?.interval_s ?? 30;
    const span = to.getTime() - from.getTime();
    const step = Math.max(interval, span <= 2 * 3600_000 ? 30 : span <= 36 * 3600_000 ? 300 : 1800);
    let points: TrafficPoint[];
    if (from.getTime() >= Date.now() - cfg.RETENTION_RAW_DAYS * 86400_000) {
      // Inclui amostras anteriores ao início para o primeiro delta do intervalo.
      const rows = (await db.query("select t, if_index, in_octets, out_octets, discontinuity from traffic_samples where uplink_id = $1 and t between $2 and $3 order by t", [id, new Date(from.getTime() - interval * 3000), to])).rows;
      const samples: CounterSample[] = rows.map((r) => ({ t: (r.t as Date).getTime(), ifIndex: r.if_index, inOctets: BigInt(r.in_octets), outOctets: BigInt(r.out_octets), discontinuity: r.discontinuity }));
      points = computeRates(samples, interval * 1000);
      // A primeira amostra do banco não tem referência anterior: não é lacuna do período.
      if (points[0]?.gapReason === "Amostra inicial" && Date.parse(points[0].t) < from.getTime()) points.shift();
      points = points.filter((p) => Date.parse(p.t) >= from.getTime());
    } else {
      const rows = (await db.query("select bucket, rx_bps, tx_bps, gap_reason from traffic_agg where uplink_id = $1 and bucket between $2 and $3 order by bucket", [id, from, to])).rows;
      points = rows.map((r) => ({ t: r.bucket.toISOString(), rxBps: r.rx_bps === null ? null : Math.round(r.rx_bps), txBps: r.tx_bps === null ? null : Math.round(r.tx_bps), gapReason: r.gap_reason }));
    }
    return { uplinkId: ids.uplink(id), from: from.toISOString(), to: to.toISOString(), stepSeconds: step, speedBps: u.speed_bps ?? null, source: col?.source ?? "SNMP IF-MIB", points: bucketRates(points, step * 1000) };
  });

  // ---- Operações (escritas desabilitadas nesta etapa) ----
  const previewBody = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("provision"), discoveryId: z.string(), profileId: z.string() }),
    z.object({ kind: z.literal("deprovision"), onuId: z.string() }),
  ]);

  app.post("/api/v1/operations/preview", { preHandler: guard("viewer", "gerar prévia") }, async (req): Promise<OperationPreview> => {
    const body = previewBody.parse(req.body);
    const base = { previewToken: randomBytes(18).toString("base64url"), expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(), steps: [], warnings: ["Nenhum comando será enviado à OLT."], blockedReason: WRITE_DISABLED };
    if (body.kind === "provision") {
      const d = (await db.query("select d.*, p.label as pon_label from discoveries d join pon_ports p on p.id = d.pon_id where d.id = $1 and d.olt_id = $2 and d.gone_at is null", [parseId("dsc", body.discoveryId) ?? -1, oltId])).rows[0];
      if (!d) throw notFound("Descoberta");
      const profile = await loadProfile(parseId("prf", body.profileId) ?? -1);
      if (!profile) throw new HttpError(400, "invalid_profile", "Selecione um perfil existente.");
      return {
        ...base,
        kind: "provision",
        target: { ponId: ids.pon(d.pon_id), ponLabel: d.pon_label, onuId: 0, serial: d.serial, model: d.model },
        profile: { id: profile.id, name: profile.name, version: profile.version },
        services: [`Autenticação: ${profile.authMode}`, `VLAN ${profile.vlan} (${profile.vlanMode}) na porta LAN ${profile.lanPort}`],
        effect: `Autorizaria a ONU ${d.serial} em ${d.pon_label} e aplicaria o serviço do perfil.`,
        requiresSerialConfirmation: false,
      };
    }
    const o = await loadOnu(parseId("onu", body.onuId) ?? -1);
    return {
      ...base,
      kind: "deprovision",
      target: { ponId: ids.pon(o.pon_id), ponLabel: o.pon_label, onuId: o.onu_number, serial: o.serial, model: o.model },
      profile: o.profile_id ? { id: ids.profile(o.profile_id), name: o.profile_name, version: o.profile_version } : null,
      services: [],
      effect: `Interromperia o serviço da ONU ${o.serial} e liberaria o ONU-ID ${o.onu_number} em ${o.pon_label}.`,
      requiresSerialConfirmation: true,
    };
  });

  // Provisionar exige operador; a negativa por papel acontece antes da de escrita desabilitada.
  app.post("/api/v1/operations", { preHandler: guard("operator", "executar operações na OLT") }, async (req) => {
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string" || !/^[\w-]{8,128}$/.test(key)) throw new HttpError(400, "invalid_request", "Cabeçalho Idempotency-Key ausente ou inválido.");
    z.object({ previewToken: z.string().min(1).max(128), confirmSerial: z.string().max(64).optional() }).parse(req.body);
    await audit(req, "operation.create", null, "blocked", { reason: "write_disabled", idempotencyKey: key });
    throw new HttpError(409, "write_disabled", WRITE_DISABLED);
  });

  app.get("/api/v1/operations", read, async (req) => {
    const q = z
      .object({ ...pageQuery, search: z.string().max(64).optional(), kind: z.enum(["provision", "deprovision"]).optional(), status: z.enum(["queued", "running", "succeeded", "failed", "needs_review"]).optional() })
      .parse(req.query);
    const where = ["olt_id = $1"];
    const args: unknown[] = [oltId];
    if (q.kind) {
      args.push(q.kind);
      where.push(`kind = $${args.length}`);
    }
    if (q.status) {
      args.push(q.status);
      where.push(`status = $${args.length}`);
    }
    if (q.search?.trim()) {
      args.push(q.search.trim().toLowerCase());
      where.push(`position($${args.length} in lower('op_' || id || ' ' || (target->>'serial') || ' ' || (target->>'ponLabel') || ' ' || requested_by_name || ' ' || coalesce(profile->>'name', ''))) > 0`);
    }
    const cond = where.join(" and ");
    const total = (await db.query(`select count(*)::int as n from operations where ${cond}`, args)).rows[0].n as number;
    const rows = (await db.query(`select * from operations where ${cond} order by id desc limit $${args.length + 1} offset $${args.length + 2}`, [...args, q.pageSize, (q.page - 1) * q.pageSize])).rows;
    const steps = rows.length ? (await db.query("select * from operation_steps where operation_id = any($1) order by idx", [rows.map((r) => r.id)])).rows : [];
    return paged(rows.map((r) => operationView(r, steps.filter((s) => s.operation_id === r.id))), total, q.page, q.pageSize);
  });

  app.get("/api/v1/operations/:id", read, async (req) => {
    const id = idParam(req, "op", "Operação");
    const row = (await db.query("select * from operations where id = $1 and olt_id = $2", [id, oltId])).rows[0];
    if (!row) throw notFound("Operação");
    return operationView(row, (await db.query("select * from operation_steps where operation_id = $1 order by idx", [id])).rows);
  });

  // ---- Configuração ----
  app.get("/api/v1/system", read, async (): Promise<SystemInfo> => {
    const now = Date.now();
    const olt = (await db.query("select * from olts where id = $1", [oltId])).rows[0] as Row;
    const cols = (await db.query("select * from collectors where olt_id = $1 order by id", [oltId])).rows;
    const versions = (await db.query("select pv.*, p.name from profile_versions pv join profiles p on p.id = pv.profile_id order by p.name, pv.version desc")).rows;
    const byProfile = new Map<number, Row[]>();
    for (const v of versions) byProfile.set(v.profile_id, [...(byProfile.get(v.profile_id) ?? []), v]);
    return {
      mode: "real",
      writeMode: "read_only",
      olt: { name: olt.name, model: olt.model, firmwareReported: olt.firmware_reported ?? "não identificado", hardwareRevision: olt.hardware_revision, cards: olt.cards },
      capabilities: [...(await capabilities()).values()].map(capabilityView),
      collectors: cols.map((c) => collectorView(c, now)),
      profiles: [...byProfile.values()].map(profileView),
      retention: { rawDays: cfg.RETENTION_RAW_DAYS, aggregateDays: cfg.RETENTION_AGG_DAYS },
    };
  });

  app.get("/api/v1/health", async () => {
    await db.query("select 1");
    return { status: "ok" };
  });

  return app;
}

/** Agrupa taxas em baldes de `stepMs`. Balde sem amostra válida vira lacuna (null), não zero. */
export function bucketRates(points: TrafficPoint[], stepMs: number): TrafficPoint[] {
  if (points.length === 0) return [];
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
  const keys = [...buckets.keys()];
  const first = Math.min(...keys);
  const last = Math.max(...keys);
  const out: TrafficPoint[] = [];
  for (let k = first; k <= last; k += stepMs) {
    const b = buckets.get(k);
    const t = new Date(k).toISOString();
    if (!b) out.push({ t, rxBps: null, txBps: null, gapReason: "Amostras ausentes" });
    else if (b.n === 0) out.push({ t, rxBps: null, txBps: null, gapReason: b.gap ?? "Amostras ausentes" });
    else out.push({ t, rxBps: Math.round(b.rx / b.n), txBps: Math.round(b.tx / b.n), gapReason: b.gap });
  }
  return out;
}
