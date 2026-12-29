import { createHash, randomBytes } from "node:crypto";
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
  OperationKind,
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
  CustomerAccess,
  ServiceType,
  ServiceVlan,
  UserAccount,
  WifiRadio,
} from "../contract/types.js";
import { passwordProblem, userChangeProblem, usernameProblem, onuLabelProblem, customerAccessProblem, profileServiceLabel, resolveServiceVlan, SERVICE_TYPE_LABEL, serviceSummary, serviceVlanProblem, wifiRadioOf } from "../contract/types.js";
import { iso, tx, type Db } from "../db.js";
import { initialChecks, planFor, serviceCapabilityId } from "../operations/plan.js";
import { OLT_MODEL } from "../olt.js";
import { authenticate, changeOwnPassword, csrfMatches, hashPassword, hasRole, login, revoke, toSession, type AuthContext } from "./auth.js";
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
const WRITE_DISABLED = "Este tipo de escrita não está liberado na configuração local.";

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
      .object({ ...pageQuery, ponId: z.string().optional(), status: z.enum(["online", "offline", "unknown"]).optional(), serial: z.string().max(200).optional() })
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
      where.push(`(position($${args.length} in upper(o.serial)) > 0 or position($${args.length} in upper(o.label)) > 0)`);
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

  app.post("/api/v1/onus/:id/identification", { preHandler: guard("operator", "editar a identificação da ONU") }, async (req) => {
    const body = z.strictObject({ label: z.string() }).parse(req.body);
    const problem = onuLabelProblem(body.label);
    if (problem) throw new HttpError(400, "invalid_request", problem);
    const row = await loadOnu(idParam(req, "onu", "ONU"));
    if (row.removed_at) throw new HttpError(409, "onu_removed", "A ONU foi removida; a identificação não pode ser alterada.");
    const label = body.label.trim();
    await tx(db, async (c) => {
      const updated = await c.query("update onus set label = $2 where id = $1 and removed_at is null returning id", [row.id, label]);
      if (!updated.rowCount) throw new HttpError(409, "onu_removed", "A ONU foi removida; a identificação não pode ser alterada.");
      await c.query("insert into onu_events (onu_id, kind, message, source) values ($1, 'operation', $2, 'Painel local')", [row.id, `Identificação ${label ? `atualizada para “${label}”` : "removida"} por ${(req.auth as AuthContext).user.name}.`]);
    });
    await audit(req, "onu.identification", ids.onu(row.id), "succeeded", {});
    return { label };
  });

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

  app.post("/api/v1/discoveries/refresh", { preHandler: guard("operator", "forçar descoberta") }, async (req) => {
    const off = offReason(await capabilities(), "discoveries");
    if (off) throw new HttpError(409, "capability_disabled", `Descoberta indisponível: ${off}`);
    const job = await tx(db, async (c) => {
      // Serializa solicitações concorrentes por OLT, inclusive entre operadores.
      await c.query("select pg_advisory_xact_lock(727003, $1)", [oltId]);
      const last = (await c.query("select status, extract(epoch from now() - created_at) as age from jobs where olt_id = $1 and kind = 'discovery_refresh' order by id desc limit 1", [oltId])).rows[0];
      if (last && (last.age < 30 || last.status === "queued" || last.status === "running"))
        throw new HttpError(429, "refresh_limited", "Aguarde a descoberta em andamento e pelo menos 30 segundos entre solicitações.");
      return (await c.query("insert into jobs (olt_id, kind, priority, requested_by) values ($1, 'discovery_refresh', 10, $2) returning id, created_at", [oltId, req.auth?.user.name])).rows[0] as Row;
    });
    await audit(req, "discoveries.refresh", null, "queued", { jobId: job.id });
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      const done = (await db.query("select status, error, finished_at from jobs where id = $1", [job.id])).rows[0] as Row;
      if (done.status === "done" || done.status === "failed") return { status: done.status === "done" ? "completed" : "failed", queuedAt: job.created_at.toISOString(), completedAt: done.finished_at.toISOString(), reason: done.error ?? null };
      await new Promise((r) => setTimeout(r, 400));
    }
    return { status: "queued", queuedAt: job.created_at.toISOString(), completedAt: null, reason: "Descoberta ainda na fila da OLT; a lista será atualizada quando a leitura terminar." };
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

  // ---- VLANs de serviço ----
  // Cadastro local (PostgreSQL): nenhuma rota daqui fala com a OLT nem cria VLAN nela.
  const vlanView = (r: Row): ServiceVlan => ({ id: ids.vlan(r.id), vlan: r.vlan, description: r.description, ponId: r.pon_id ? ids.pon(r.pon_id) : null, ponLabel: r.pon_label ?? null });
  app.post("/api/v1/session/password", { preHandler: guard("viewer", "trocar a própria senha") }, async (req, reply) => {
    const body = z.strictObject({ currentPassword: z.string().min(1).max(256), newPassword: z.string().max(256) }).parse(req.body);
    const problem = passwordProblem(body.newPassword);
    if (problem) throw new HttpError(400, "invalid_request", problem);
    const auth = req.auth as AuthContext;
    try {
      await changeOwnPassword(db, cfg, auth, body.currentPassword, body.newPassword, req.ip);
    } catch (e) {
      await audit(req, "session.password", ids.user(auth.user.id), "denied", { reason: e instanceof HttpError ? e.code : "error" });
      throw e;
    }
    await audit(req, "session.password", ids.user(auth.user.id), "succeeded");
    return reply.status(204).send();
  });

  // ---- Usuários do painel (só administrador) ----
  const USER_SELECT = `select u.id, u.username, u.role, u.disabled_at, u.created_at,
       (select max(s.last_seen_at) from sessions s where s.user_id = u.id) as last_seen_at from users u`;
  const userView = (r: Row): UserAccount => ({
    id: ids.user(r.id),
    username: r.username,
    role: r.role,
    active: r.disabled_at === null,
    createdAt: iso(r.created_at) as string,
    lastSeenAt: iso(r.last_seen_at),
  });
  const roleSchema = z.enum(["viewer", "operator", "admin"]);

  app.get("/api/v1/users", { preHandler: guard("admin", "consultar usuários") }, async (): Promise<{ items: UserAccount[] }> => ({
    items: (await db.query(`${USER_SELECT} order by u.username`)).rows.map(userView),
  }));

  app.post("/api/v1/users", { preHandler: guard("admin", "cadastrar usuários") }, async (req, reply) => {
    const body = z.strictObject({ username: z.string().max(64), role: roleSchema, password: z.string().max(256) }).parse(req.body);
    const username = body.username.trim().toLowerCase();
    const problem = usernameProblem(username) ?? passwordProblem(body.password);
    if (problem) throw new HttpError(400, "invalid_request", problem);
    let id: number;
    try {
      id = (await db.query("insert into users (username, password_hash, role) values ($1, $2, $3) returning id", [username, await hashPassword(body.password), body.role])).rows[0].id as number;
    } catch (e) {
      if ((e as { code?: string }).code !== "23505") throw e;
      await audit(req, "user.create", null, "blocked", { username, reason: "duplicate" });
      throw new HttpError(409, "user_exists", `O usuário ${username} já existe.`);
    }
    await audit(req, "user.create", ids.user(id), "succeeded", { username, role: body.role });
    return reply.status(201).send(userView((await db.query(`${USER_SELECT} where u.id = $1`, [id])).rows[0]));
  });

  app.patch("/api/v1/users/:id", { preHandler: guard("admin", "alterar usuários") }, async (req) => {
    const id = idParam(req, "usr", "Usuário");
    const body = z.strictObject({ role: roleSchema.optional(), active: z.boolean().optional(), password: z.string().max(256).optional() }).parse(req.body);
    const change = {
      ...(body.role !== undefined ? { role: body.role } : {}),
      ...(body.active !== undefined ? { active: body.active } : {}),
      ...(body.password !== undefined ? { password: body.password } : {}),
    };
    const actor = (req.auth as AuthContext).user;
    const problem = userChangeProblem(ids.user(actor.id), ids.user(id), change);
    if (problem) {
      await audit(req, "user.update", ids.user(id), "blocked", { reason: actor.id === id ? "self" : "invalid" });
      throw new HttpError(400, "invalid_request", problem);
    }
    const hash = change.password !== undefined ? await hashPassword(change.password) : null;
    const found = await tx(db, async (c) => {
      const r = await c.query(
        `update users set role = coalesce($2, role), password_hash = coalesce($3, password_hash),
                disabled_at = case when $4::boolean is null then disabled_at when $4 then null else coalesce(disabled_at, now()) end
          where id = $1`,
        [id, change.role ?? null, hash, change.active ?? null],
      );
      if (!r.rowCount) return false;
      // Senha redefinida ou conta desativada: quem estava logado com ela sai na hora.
      if (hash !== null || change.active === false) await c.query("update sessions set revoked_at = now() where user_id = $1 and revoked_at is null", [id]);
      return true;
    });
    if (!found) throw notFound("Usuário");
    // A senha nunca entra na auditoria: só o fato de ter sido redefinida.
    await audit(req, "user.update", ids.user(id), "succeeded", {
      ...(change.role !== undefined ? { role: change.role } : {}),
      ...(change.active !== undefined ? { active: change.active } : {}),
      ...(hash !== null ? { passwordReset: true } : {}),
    });
    return userView((await db.query(`${USER_SELECT} where u.id = $1`, [id])).rows[0]);
  });

  async function serviceVlans(c: { query: Db["query"] } = db): Promise<ServiceVlan[]> {
    const r = await c.query("select v.*, p.label as pon_label from service_vlans v left join pon_ports p on p.id = v.pon_id where v.olt_id = $1 order by (v.pon_id is null), p.number, v.vlan", [oltId]);
    return r.rows.map(vlanView);
  }
  app.get("/api/v1/vlans", read, async (): Promise<{ items: ServiceVlan[] }> => ({ items: await serviceVlans() }));

  app.post("/api/v1/vlans", { preHandler: guard("admin", "cadastrar VLANs") }, async (req, reply) => {
    const body = z.strictObject({ vlan: z.number(), description: z.string(), ponId: z.string().max(32).nullable() }).parse(req.body);
    const problem = serviceVlanProblem(body);
    if (problem) throw new HttpError(400, "invalid_request", problem);
    let ponId: number | null = null;
    if (body.ponId !== null) {
      ponId = parseId("pon", body.ponId);
      if (ponId === null || !(await db.query("select 1 from pon_ports where id = $1 and olt_id = $2", [ponId, oltId])).rowCount) throw new HttpError(400, "invalid_request", "Porta PON não encontrada.");
    }
    let id: number;
    try {
      id = (await db.query("insert into service_vlans (olt_id, vlan, description, pon_id) values ($1, $2, $3, $4) returning id", [oltId, body.vlan, body.description.trim(), ponId])).rows[0].id as number;
    } catch (e) {
      if ((e as { code?: string }).code !== "23505") throw e;
      await audit(req, "vlan.create", null, "blocked", { vlan: body.vlan, reason: "duplicate" });
      throw new HttpError(409, "vlan_exists", `A VLAN ${body.vlan} já está cadastrada. Remova o cadastro atual para vinculá-la a outra porta.`);
    }
    await audit(req, "vlan.create", ids.vlan(id), "succeeded", { vlan: body.vlan, ponId: body.ponId });
    return reply.status(201).send((await serviceVlans()).find((v) => v.id === ids.vlan(id)));
  });

  app.delete("/api/v1/vlans/:id", { preHandler: guard("admin", "remover VLANs") }, async (req, reply) => {
    const id = idParam(req, "vln", "VLAN");
    // Remover o cadastro não mexe nas ONUs já provisionadas: só deixa de oferecer a VLAN.
    const gone = (await db.query("delete from service_vlans where id = $1 and olt_id = $2 returning vlan", [id, oltId])).rows[0] as Row | undefined;
    if (!gone) throw notFound("VLAN");
    await audit(req, "vlan.delete", ids.vlan(id), "succeeded", { vlan: gone.vlan });
    return reply.status(204).send();
  });

  // ---- Operações ----
  // A API só valida, reserva e enfileira: quem fala com a OLT é o worker.
  const previewBody = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("provision"), discoveryId: z.string().max(32), profileId: z.string().max(32), vlan: z.number().int().min(1).max(4094).optional() }),
    z.strictObject({ kind: z.literal("deprovision"), onuId: z.string().max(32) }),
  ]);
  const KIND_LABEL = { provision: "provisionar", deprovision: "desprovisionar" } as const;
  const minRole = (kind: OperationKind): Role => (kind === "provision" ? "operator" : "admin");
  const tokenHash = (token: string) => createHash("sha256").update(token).digest();
  const MAX_ONU_ID = 128;

  /** Motivo pelo qual este tipo de escrita não está liberado na configuração local, ou null. */
  async function writeOff(kind: OperationKind): Promise<string | null> {
    const c = (await capabilities()).get(kind);
    if (c?.state === "verified") return null;
    return `${WRITE_DISABLED} ${c?.reason ?? NOT_REPORTED}`;
  }
  /** Motivo pelo qual o tipo de serviço do perfil não pode ser aplicado, ou null. */
  async function serviceOff(type: ServiceType, radio: WifiRadio | null): Promise<string | null> {
    if ((await capabilities()).get(serviceCapabilityId(type, radio))?.state === "verified") return null;
    return `O tipo de serviço deste perfil (${profileServiceLabel({ serviceType: type, wifiRadio: radio })}) não tem sequência configurada no servidor local.`;
  }
  async function ponProblem(pon: Row): Promise<string | null> {
    const interval = (await collectors()).get("inventory")?.interval_s ?? 90;
    if (!pon.inventory_at || pon.inventory_error || Date.now() - pon.inventory_at.getTime() > interval * STALE_FACTOR * 1000)
      return `A PON ${pon.label} está sem inventário válido e recente; o alvo não pode ser conferido.`;
    return null;
  }
  async function freeOnuId(ponId: number): Promise<number | null> {
    const used = new Set(
      (
        await db.query(
          `select onu_number as n from onus where pon_id = $1 and removed_at is null
           union select onu_number from operations where pon_id = $1 and kind = 'provision' and status in ('queued', 'running')`,
          [ponId],
        )
      ).rows.map((r) => r.n as number),
    );
    for (let n = 1; n <= MAX_ONU_ID; n++) if (!used.has(n)) return n;
    return null;
  }
  const latestVersion = async (profileId: number) =>
    (await db.query("select pv.*, p.name from profile_versions pv join profiles p on p.id = pv.profile_id where pv.profile_id = $1 order by version desc limit 1", [profileId])).rows[0] as Row | undefined;

  app.post("/api/v1/operations/preview", { preHandler: guard("viewer", "gerar prévia") }, async (req): Promise<OperationPreview> => {
    const body = previewBody.parse(req.body);
    const auth = req.auth as AuthContext;
    const token = randomBytes(24).toString("base64url");
    const expires = new Date(Date.now() + cfg.PREVIEW_TTL_S * 1000);
    const blocked: (string | null)[] = [hasRole(auth.user.role, minRole(body.kind)) ? null : body.kind === "provision" ? "Seu papel (visualizador) não permite provisionar." : "Desprovisionamento é restrito a administradores.", await writeOff(body.kind)];
    const steps = planFor(body.kind).map(({ key: _key, ...p }) => p);
    const store = (p: { target: Row; ponId: number; onuNumber: number; discoveryId: number | null; onuRef: number | null; profileId: number | null; profileVersion: number | null; vlan: number | null }) =>
      db.query(
        `insert into operation_previews (token_hash, user_id, kind, target, pon_id, onu_number, serial, discovery_id, onu_ref, profile_id, profile_version, expires_at, vlan)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [tokenHash(token), auth.user.id, body.kind, JSON.stringify(p.target), p.ponId, p.onuNumber, p.target["serial"], p.discoveryId, p.onuRef, p.profileId, p.profileVersion, expires, p.vlan],
      );
    await db.query("delete from operation_previews where expires_at < now() - interval '1 day'");
    const busy = async (serial: string) =>
      (await db.query("select 1 from operations where olt_id = $1 and serial = $2 and status in ('queued', 'running')", [oltId, serial])).rowCount ? "Já existe uma operação pendente para este serial." : null;

    if (body.kind === "provision") {
      const d = (await db.query("select d.*, p.label as pon_label, p.inventory_at, p.inventory_error, p.label from discoveries d join pon_ports p on p.id = d.pon_id where d.id = $1 and d.olt_id = $2 and d.gone_at is null", [parseId("dsc", body.discoveryId) ?? -1, oltId])).rows[0] as Row | undefined;
      if (!d) throw notFound("Descoberta");
      const pv = await latestVersion(parseId("prf", body.profileId) ?? -1);
      if (!pv) throw new HttpError(400, "invalid_profile", "Selecione um perfil existente.");
      const onuNumber = await freeOnuId(d.pon_id);
      // A VLAN é a da porta PON (ou uma coringa); PON sem VLAN cadastrada usa a do perfil.
      const chosen = resolveServiceVlan(await serviceVlans(), ids.pon(d.pon_id), pv.vlan, body.vlan);
      const vlan: number = chosen.vlan ?? body.vlan ?? pv.vlan;
      blocked.push(
        chosen.problem,
        pv.homologation !== "approved" ? `Perfil não homologado: ${pv.homologation_note || "sem registro de homologação."}` : null,
        await serviceOff(pv.service_type, pv.wifi_radio ?? null),
        (pv.models as string[]).includes(d.model) ? null : `O perfil não é compatível com o modelo ${d.model}.`,
        await ponProblem(d),
        onuNumber === null ? `Não há ONU-ID livre em ${d.pon_label}.` : null,
        await busy(d.serial),
      );
      const target = { ponId: ids.pon(d.pon_id), ponLabel: d.pon_label, onuId: onuNumber ?? 0, serial: d.serial, model: d.model };
      await store({ target, ponId: d.pon_id, onuNumber: onuNumber ?? 0, discoveryId: d.id, onuRef: null, profileId: pv.profile_id, profileVersion: pv.version, vlan: chosen.vlan ?? body.vlan ?? null });
      return {
        previewToken: token,
        expiresAt: expires.toISOString(),
        kind: "provision",
        target,
        profile: { id: ids.profile(pv.profile_id), name: pv.name, version: pv.version },
        vlan,
        services: [`Autenticação: ${pv.auth_mode}`, `${SERVICE_TYPE_LABEL[pv.service_type as ServiceType]}: ${serviceSummary(pv.service_type, vlan, pv.lan_port, wifiRadioOf(pv.service_type, pv.wifi_radio))}`, pv.line_profile ? `Line profile ${pv.line_profile}` : "Sem line profile", ...(pv.onu_type && pv.onu_type !== d.model ? [`Autorizada na OLT como tipo ${pv.onu_type} (a OLT informou ${d.model})`] : [])],
        effect: `Autoriza a ONU ${d.serial} em ${d.pon_label} com o ONU-ID ${onuNumber ?? "—"} e aplica o serviço do perfil.`,
        steps,
        warnings: [
          "O ONU-ID é reservado na confirmação; antes de qualquer escrita o servidor relê a OLT e interrompe se o alvo tiver mudado.",
          "Serviço configurado, ativação óptica e teste PPPoE são conferidos separadamente; o painel não testa PPPoE.",
          ...(pv.service_type === "router" ? ["O usuário e a senha PPPoE e o Wi-Fi do cliente são pedidos na confirmação e apagados do servidor ao fim da operação."] : []),
          ...(pv.service_type === "veip" ? ["Neste tipo a OLT só entrega a VLAN: PPPoE e Wi-Fi precisam ser configurados na própria ONT, com a WAN marcada nesta mesma VLAN (a VEIP não aceita tráfego sem VLAN e a OLT não troca a VLAN)."] : []),
        ],
        requiresSerialConfirmation: false,
        requiresCustomerAccess: pv.service_type === "router",
        blockedReason: blocked.find((b) => b) ?? null,
      };
    }
    const o = await loadOnu(parseId("onu", body.onuId) ?? -1);
    const pon = (await db.query("select * from pon_ports where id = $1", [o.pon_id])).rows[0] as Row;
    blocked.push(o.removed_at ? "A ONU não está mais no inventário." : null, await ponProblem(pon), await busy(o.serial));
    const target = { ponId: ids.pon(o.pon_id), ponLabel: o.pon_label, onuId: o.onu_number, serial: o.serial, model: o.model };
    const pv = o.profile_id ? ((await db.query("select * from profile_versions where profile_id = $1 and version = $2", [o.profile_id, o.profile_version])).rows[0] as Row | undefined) : undefined;
    const appliedVlan: number | null = o.service_vlan ?? pv?.vlan ?? null;
    await store({ target, ponId: o.pon_id, onuNumber: o.onu_number, discoveryId: null, onuRef: o.id, profileId: o.profile_id ?? null, profileVersion: o.profile_version ?? null, vlan: null });
    return {
      previewToken: token,
      expiresAt: expires.toISOString(),
      kind: "deprovision",
      target,
      profile: o.profile_id ? { id: ids.profile(o.profile_id), name: o.profile_name, version: o.profile_version } : null,
      vlan: appliedVlan,
      services: [o.profile_id ? `Perfil em uso: ${o.profile_name} v${o.profile_version}` : "ONU sem perfil associado no painel", ...(pv ? [`VLAN ${appliedVlan} (${pv.vlan_mode}) na porta LAN ${pv.lan_port}`] : [])],
      effect: `Interrompe o serviço do assinante${o.label ? ` ${o.label}` : ""} e libera o ONU-ID ${o.onu_number} em ${o.pon_label}.`,
      steps,
      warnings: [
        "Impacto: o assinante fica sem serviço até um novo provisionamento.",
        "O perfil aplicado e o estado lido na OLT são registrados para recuperação; o histórico da ONU é preservado.",
      ],
      requiresSerialConfirmation: true,
      requiresCustomerAccess: false,
      blockedReason: blocked.find((b) => b) ?? null,
    };
  });

  app.post("/api/v1/operations", { preHandler: guard("operator", "executar operações na OLT") }, async (req, reply) => {
    const auth = req.auth as AuthContext;
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string" || !/^[\w-]{8,128}$/.test(key)) throw new HttpError(400, "invalid_request", "Cabeçalho Idempotency-Key ausente ou inválido.");
    const text = z.string().max(64);
    const body = z
      .strictObject({ label: z.string().refine((v) => onuLabelProblem(v) === null, "Identificação inválida: uma linha de até 200 caracteres.").transform((v) => v.trim()).optional(), previewToken: z.string().min(1).max(128), confirmSerial: z.string().max(64).optional(), customer: z.strictObject({ pppoeUser: text, pppoePassword: text, wifiSsid: text.optional().default(""), wifiSsid5g: text.optional(), wifiPassword: text.optional().default("") }).optional() })
      .parse(req.body);
    const hash = tokenHash(body.previewToken);
    const view = async (id: number) => {
      const row = (await db.query("select * from operations where id = $1", [id])).rows[0] as Row;
      return operationView(row, (await db.query("select * from operation_steps where operation_id = $1 order by idx", [id])).rows);
    };
    const refuse = async (status: number, code: string, message: string, target: string | null = null): Promise<never> => {
      await audit(req, "operation.create", target, status === 403 ? "denied" : "blocked", { reason: code, idempotencyKey: key });
      throw new HttpError(status, code, message);
    };
    /** Pedido repetido com a mesma chave devolve a mesma operação, sem criar nem enfileirar outra. */
    const replay = async () => {
      const dup = (await db.query("select id, user_id, preview_hash from operations where idempotency_key = $1", [key])).rows[0] as Row | undefined;
      if (!dup) return null;
      if (dup.user_id !== auth.user.id || !dup.preview_hash || !(dup.preview_hash as Buffer).equals(hash))
        return refuse(409, "idempotency_conflict", "Esta chave de idempotência já foi usada em outro pedido.");
      return view(dup.id);
    };
    const again = await replay();
    if (again) return again;

    const pv = (await db.query("select * from operation_previews where token_hash = $1", [hash])).rows[0] as Row | undefined;
    // A prévia vale só para quem a gerou.
    if (!pv || pv.user_id !== auth.user.id) return refuse(400, "invalid_preview", "Prévia não encontrada. Gere uma nova prévia.");
    const kind = pv.kind as OperationKind;
    if (kind !== "provision" && body.label !== undefined) return refuse(400, "invalid_request", "A remoção não altera a identificação.");
    const targetId = `${pv.serial}@${pv.target.ponLabel}:${pv.onu_number}`;
    if (!hasRole(auth.user.role, minRole(kind))) return refuse(403, "forbidden", `Seu papel não permite ${KIND_LABEL[kind]}.`, targetId);
    const off = await writeOff(kind);
    if (off) return refuse(409, "write_disabled", off, targetId);
    if (pv.used_at) return refuse(409, "preview_used", "Esta prévia já foi confirmada. Gere uma nova prévia.", targetId);
    if (pv.expires_at.getTime() < Date.now()) return refuse(409, "preview_expired", "A prévia expirou. Gere uma nova prévia.", targetId);
    if (kind === "deprovision" && body.confirmSerial?.trim().toUpperCase() !== pv.serial) return refuse(400, "serial_mismatch", "O serial digitado não confere com o alvo.", targetId);

    let created: number;
    try {
      created = await tx(db, async (c) => {
        const pon = (await c.query("select * from pon_ports where id = $1", [pv.pon_id])).rows[0] as Row;
        const stale = await ponProblem(pon);
        if (stale) throw new HttpError(409, "target_unverified", stale);
        let profile: Row | null = null;
        let recovery: Row | null = null;
        let customer: CustomerAccess | null = null;
        // VLAN que o worker aplica (provisionar) ou confere (desprovisionar); vazio = a do perfil.
        let vlan: number | null = null;
        const preconditions: string[] = ["Prévia válida, vinculada ao solicitante, ao alvo e à versão do perfil"];
        if (kind === "provision") {
          const d = (await c.query("select * from discoveries where id = $1 and gone_at is null", [pv.discovery_id])).rows[0] as Row | undefined;
          if (!d || d.serial !== pv.serial || d.pon_id !== pv.pon_id) throw new HttpError(409, "target_changed", "O alvo mudou depois da prévia: a descoberta não está mais pendente nesta PON. Gere uma nova prévia.");
          if ((await c.query("select 1 from onus where olt_id = $1 and serial = $2 and removed_at is null", [oltId, pv.serial])).rowCount)
            throw new HttpError(409, "target_changed", "O alvo mudou depois da prévia: o serial já está no inventário. Gere uma nova prévia.");
          const latest = (await c.query("select pv.*, p.name from profile_versions pv join profiles p on p.id = pv.profile_id where pv.profile_id = $1 order by version desc limit 1", [pv.profile_id])).rows[0] as Row | undefined;
          if (!latest || latest.version !== pv.profile_version) throw new HttpError(409, "profile_changed", "O perfil mudou de versão depois da prévia. Gere uma nova prévia.");
          if (latest.homologation !== "approved" || !(latest.models as string[]).includes(pv.target.model)) throw new HttpError(409, "profile_changed", "O perfil deixou de estar homologado para este modelo. Gere uma nova prévia.");
          if (pv.onu_number < 1 || (await c.query("select 1 from onus where pon_id = $1 and onu_number = $2 and removed_at is null", [pv.pon_id, pv.onu_number])).rowCount)
            throw new HttpError(409, "onu_id_taken", `O ONU-ID ${pv.onu_number} não está mais livre em ${pv.target.ponLabel}. Gere uma nova prévia.`);
          // PPPoE e Wi-Fi do cliente só entram (e são exigidos) nos perfis "router".
          if (latest.service_type === "router") {
            const problem = customerAccessProblem(body.customer, latest.wifi_radio ?? null);
            if (!problem && latest.wifi_radio === "manual" && body.customer) { body.customer.wifiSsid = ""; body.customer.wifiPassword = ""; delete body.customer.wifiSsid5g; }
            if (problem) throw new HttpError(400, "customer_required", problem);
            customer = body.customer as CustomerAccess;
          } else if (body.customer) throw new HttpError(400, "customer_not_applicable", "Este perfil não usa PPPoE nem Wi-Fi configurados pela OLT.");
          const off = await serviceOff(latest.service_type, latest.wifi_radio ?? null);
          if (off) throw new HttpError(409, "write_disabled", off);
          // O cadastro de VLANs pode ter mudado depois da prévia: a VLAN tem de continuar valendo nesta PON.
          const chosen = resolveServiceVlan(await serviceVlans(c), ids.pon(pv.pon_id), latest.vlan, pv.vlan);
          if (chosen.problem !== null) throw new HttpError(409, "vlan_changed", `${chosen.problem} Gere uma nova prévia.`);
          vlan = chosen.vlan;
          preconditions.push(`VLAN ${vlan} válida para ${pv.target.ponLabel} no cadastro de VLANs do painel`);
          profile = { id: ids.profile(latest.profile_id), name: latest.name, version: latest.version };
          if (customer) preconditions.push("Acesso do cliente (PPPoE e Wi-Fi) informado na confirmação; as senhas não são guardadas");
          preconditions.push("Descoberta pendente na PON informada", `Perfil ${latest.name} v${latest.version} homologado e compatível com o modelo`, `ONU-ID ${pv.onu_number} reservado sem conflito no painel`);
        } else {
          if (body.customer) throw new HttpError(400, "customer_not_applicable", "A remoção não usa dados de acesso do cliente.");
          const o = (await c.query(`${ONU_SELECT} where o.id = $1 and o.removed_at is null`, [pv.onu_ref])).rows[0] as Row | undefined;
          if (!o || o.serial !== pv.serial || o.pon_id !== pv.pon_id || o.onu_number !== pv.onu_number || (o.profile_version ?? null) !== (pv.profile_version ?? null))
            throw new HttpError(409, "target_changed", "O alvo mudou depois da prévia: serial, PON, ONU-ID ou perfil não conferem mais. Gere uma nova prévia.");
          const applied = o.profile_id ? ((await c.query("select * from profile_versions where profile_id = $1 and version = $2", [o.profile_id, o.profile_version])).rows[0] as Row) : null;
          profile = o.profile_id ? { id: ids.profile(o.profile_id), name: o.profile_name, version: o.profile_version } : null;
          vlan = o.service_vlan ?? null;
          recovery = {
            recordedAt: new Date().toISOString(),
            profile,
            settings: [
              `Endereço: ${pv.target.ponLabel}, ONU-ID ${o.onu_number}, modelo ${o.model}${o.label ? `, identificação "${o.label}"` : ""}`,
              ...(applied ? [`Serviço do perfil: ${profileServiceLabel({ serviceType: (applied.service_type ?? "bridge") as ServiceType, wifiRadio: applied.wifi_radio })}, VLAN ${vlan ?? applied.vlan} (${applied.vlan_mode}) na porta LAN ${applied.lan_port}${applied.line_profile ? `, line profile ${applied.line_profile}` : ""}`] : ["Sem perfil associado no painel"]),
            ],
          };
          preconditions.push("ONU presente no inventário com o serial informado", "Serial confirmado pelo solicitante", "Perfil aplicado registrado para recuperação");
        }
        const id = (
          await c.query(
            `insert into operations (olt_id, kind, status, simulated, target, profile, requested_by_name, requested_by_role, idempotency_key, preconditions,
                                     user_id, pon_id, onu_number, serial, discovery_id, onu_ref, profile_id, profile_version, preview_hash, recovery, checks, customer, vlan)
             values ($1, $2, 'queued', false, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21) returning id`,
            [oltId, kind, JSON.stringify({ ...pv.target, ...(body.label !== undefined ? { label: body.label } : {}) }), JSON.stringify(profile), auth.user.name, auth.user.role, key, JSON.stringify(preconditions), auth.user.id, pv.pon_id, pv.onu_number, pv.serial, pv.discovery_id, pv.onu_ref, pv.profile_id, pv.profile_version, hash, recovery ? JSON.stringify(recovery) : null, JSON.stringify(initialChecks(kind)), customer ? JSON.stringify(customer) : null, vlan],
          )
        ).rows[0].id as number;
        for (const [i, st] of planFor(kind).entries())
          await c.query("insert into operation_steps (operation_id, idx, key, name, kind, status) values ($1, $2, $3, $4, $5, 'pending')", [id, i + 1, st.key, st.name, st.kind]);
        await c.query("update operation_previews set used_at = now() where token_hash = $1", [hash]);
        return id;
      });
    } catch (e) {
      const pg = e as { code?: string; constraint?: string };
      if (pg.code === "23505") {
        // Dois envios simultâneos do mesmo pedido: o segundo recebe a operação do primeiro.
        if (pg.constraint === "operations_idempotency_key_key") {
          const same = await replay();
          if (same) return same;
        }
        if (pg.constraint === "operations_onu_id_reserved_idx") return refuse(409, "onu_id_taken", `O ONU-ID ${pv.onu_number} acabou de ser reservado por outra operação. Gere uma nova prévia.`, targetId);
        if (pg.constraint === "operations_preview_idx") return refuse(409, "preview_used", "Esta prévia já foi confirmada. Gere uma nova prévia.", targetId);
        return refuse(409, "operation_pending", "Já existe uma operação pendente para este serial.", targetId);
      }
      if (e instanceof HttpError) return refuse(e.status, e.code, e.message, targetId);
      throw e;
    }
    await audit(req, "operation.create", `op_${created}`, "queued", { kind, target: targetId, profileVersion: pv.profile_version, idempotencyKey: key });
    return reply.status(201).send(await view(created));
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
      writeMode: (await capabilities()).get("provision")?.state === "verified" || (await capabilities()).get("deprovision")?.state === "verified" ? "enabled" : "read_only",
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
