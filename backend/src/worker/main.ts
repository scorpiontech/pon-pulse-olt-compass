import dgram from "node:dgram";
import { loadWorkerConfig } from "../config.js";
import { createPool } from "../db.js";
import { An6001Driver } from "../driver/an6001.js";
import { createSnmpClient } from "../driver/snmp.js";
import { assertSafeCommand, TelnetSession } from "../driver/telnet.js";
import { ensureOlt } from "../olt.js";
import { applySyslog, sanitizeSyslogPayload } from "./alarms.js";
import { capabilitiesFor, publishCapabilities } from "./capabilities.js";
import { collectDiscoveries, collectHealth, collectInventory, collectOnuOptics, opticsSweepTargets, runMaintenance, SOURCES, UplinkCollector } from "./collectors.js";
import { nextOperation, runOperation, type OperationDeps } from "./operations.js";
import { OltQueue } from "./queue.js";
import { Scheduler, type CollectorDef } from "./scheduler.js";

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);
const cfg = loadWorkerConfig();
const db = createPool(cfg.DATABASE_URL);
const oltId = await ensureOlt(db, cfg.OLT_NAME, { frame: cfg.OLT_PON_FRAME, slot: cfg.OLT_PON_SLOT });

// Um único worker por OLT: a trava vale enquanto esta conexão existir.
const lockClient = await db.connect();
const locked = (await lockClient.query("select pg_try_advisory_lock(727001, $1) as ok", [oltId])).rows[0].ok as boolean;
if (!locked) {
  console.error("Já existe um worker ativo para esta OLT.");
  process.exit(1);
}

const caps = capabilitiesFor(cfg);
await publishCapabilities(db, oltId, caps);
const stateReason = caps.find((c) => c.id === "onu_state")?.reason ?? "Estado sem fonte validada.";

// ---- Telnet: uma sessão por vez, reaproveitada entre tarefas próximas ----
const queue = new OltQueue();
let session: TelnetSession | null = null;
let idle: NodeJS.Timeout | null = null;

async function withSession<T>(fn: (cli: TelnetSession) => Promise<T>): Promise<T> {
  if (idle) clearTimeout(idle);
  try {
    if (!session) {
      session = await TelnetSession.connect({ host: cfg.OLT_HOST, port: cfg.OLT_TELNET_PORT, username: cfg.OLT_TELNET_USER, password: cfg.OLT_TELNET_PASSWORD, timeoutMs: cfg.OLT_TELNET_TIMEOUT_MS });
      for (const cmd of cfg.OLT_CLI_PREAMBLE.split(";").map((c) => c.trim()).filter(Boolean)) {
        assertSafeCommand(cmd);
        await session.execWithSecret(cmd, cfg.OLT_CLI_PREAMBLE_PASSWORD);
      }
    }
    return await fn(session);
  } catch (e) {
    // Depois de qualquer erro a sessão pode estar em modo desconhecido: descarta.
    session?.close();
    session = null;
    throw e;
  } finally {
    idle = setTimeout(() => {
      session?.close();
      session = null;
    }, 20_000);
  }
}

const withDriver = <T>(fn: (driver: An6001Driver) => Promise<T>): Promise<T> =>
  withSession((cli) => fn(new An6001Driver(cli, { frame: cfg.OLT_PON_FRAME, slot: cfg.OLT_PON_SLOT, ponContext: cfg.OLT_CLI_PON_CONTEXT, ...(cfg.CAP_DISCOVERY ? { discovery: cfg.OLT_CLI_DISCOVERY } : {}) })));

let identifiedAt = 0;
async function inventory() {
  await queue.push("low", () =>
    withDriver(async (driver) => {
      if (Date.now() - identifiedAt > 3600_000) {
        const { version, cards } = await driver.identify();
        await db.query("update olts set firmware_reported = $2, hardware_revision = $3, cards = $4, identified_at = now() where id = $1", [oltId, version.firmware, version.hardwareRevision, JSON.stringify(cards)]);
        identifiedAt = Date.now();
      }
      const r = await collectInventory(db, oltId, driver, stateReason, cfg.CAP_DISCOVERY, cfg.CAP_ONU_STATE, cfg.CAP_ONU_EVENTS);
      if (r.failed.length) throw new Error(`${r.failed.length} PON(s) sem resposta válida: ${r.failed.map((f) => `PON ${f.pon} (${f.error})`).join("; ")}`);
    }),
  );
}

/** Varredura escalonada: uma tarefa por ONU, para pedidos de operador entrarem entre elas. */
async function opticsSweep() {
  const targets = await opticsSweepTargets(db, oltId);
  let failed = 0;
  let lastError = "";
  for (const id of targets) {
    const r = await queue.push("low", () => withDriver((driver) => collectOnuOptics(db, driver, id)).catch((e) => ({ ok: false, error: String(e instanceof Error ? e.message : e) })));
    if (!r.ok) {
      failed += 1;
      lastError = r.error ?? "";
    }
  }
  if (targets.length > 0 && failed === targets.length) throw new Error(`Nenhuma leitura óptica obtida. Último erro: ${lastError}`);
}

/** Pedidos de coleta sob demanda: prioridade sobre a varredura em lote. */
async function pollJobs() {
  const jobs = (
    await db.query(
      `update jobs set status = 'running', started_at = now()
        where id in (select id from jobs where olt_id = $1 and status = 'queued' order by priority desc, id limit 5 for update skip locked)
    returning id, kind, payload`,
      [oltId],
    )
  ).rows;
  for (const job of jobs) {
    void queue
      .push("high", async () => {
        if (job.kind === "discovery_refresh") {
          if (!cfg.CAP_DISCOVERY) throw new Error("Descoberta desligada na configuração local.");
          await withDriver((driver) => collectDiscoveries(db, oltId, driver));
          return;
        }
        if (job.kind !== "optics_refresh" || !cfg.CAP_OPTICS) throw new Error("Tipo de tarefa não suportado ou capacidade desligada.");
        const r = await withDriver((driver) => collectOnuOptics(db, driver, Number(job.payload.onuId)));
        if (!r.ok) throw new Error(r.error ?? "Falha na coleta.");
      })
      .then(
        () => db.query("update jobs set status = 'done', finished_at = now() where id = $1", [job.id]),
        (e) => db.query("update jobs set status = 'failed', finished_at = now(), error = $2 where id = $1", [job.id, String(e instanceof Error ? e.message : e).slice(0, 300)]),
      );
  }
}
/**
 * Escritas: a tabela de operações é a fila persistente. Uma por vez, na mesma fila da sessão
 * Telnet; uma operação interrompida por reinício é retomada primeiro, com releitura da OLT.
 */
const opDeps: OperationDeps = {
  db,
  oltId,
  cli: (fn) => withSession(fn),
  settings: cfg,
  optics: cfg.CAP_OPTICS ? (pon, onuId) => withDriver((d) => d.opticalInfo(pon, onuId)) : null,
  stateReason,
};
let operationBusy = false;
async function pollOperations() {
  if (operationBusy) return;
  const id = await nextOperation(db, oltId);
  if (id === null) return;
  operationBusy = true;
  void queue
    .push("high", () => runOperation(opDeps, id))
    .then(
      (status) => log(`operação op_${id}: ${status}`),
      // Erro fora das etapas (ex.: banco): não há como afirmar o estado da OLT.
      async (e) => {
        log(`operação op_${id} interrompida: ${e instanceof Error ? e.message : e}`);
        await db
          .query("update operations set status = 'needs_review', finished_at = now(), persistence = 'not_confirmed', customer = null, summary = $2 where id = $1 and status in ('queued', 'running')", [id, "Requer revisão: a execução foi interrompida por erro interno do servidor. Confira o estado na OLT antes de qualquer nova tentativa."])
          .catch(() => undefined);
      },
    )
    .finally(() => {
      operationBusy = false;
    });
}

// Tarefas que ficaram "running" de uma execução anterior não têm resultado comprovado.
await db.query("update jobs set status = 'failed', finished_at = now(), error = 'Worker reiniciado durante a tarefa.' where olt_id = $1 and status = 'running'", [oltId]);

const snmp = cfg.CAP_UPLINK || cfg.CAP_AGENT_UPTIME || cfg.CAP_CPU ? createSnmpClient(cfg) : null;
const uplinks = snmp ? new UplinkCollector(db, oltId, snmp) : null;
if (uplinks) await uplinks.syncDefinitions(cfg.uplinks);

const defs: CollectorDef[] = [
  { id: "uplink", label: "Uplink", source: SOURCES.ifmib, intervalS: cfg.INTERVAL_UPLINK_S, enabled: cfg.CAP_UPLINK && cfg.uplinks.length > 0, timeoutMs: 20_000, run: () => (uplinks as UplinkCollector).collect() },
  { id: "health", label: "CPU e uptime", source: SOURCES.health, intervalS: cfg.INTERVAL_HEALTH_S, enabled: cfg.CAP_AGENT_UPTIME || cfg.CAP_CPU, timeoutMs: 20_000, run: () => collectHealth(db, oltId, snmp!, { agentUptime: cfg.CAP_AGENT_UPTIME, cpuOid: cfg.CAP_CPU ? (cfg.SNMP_CPU_OID ?? null) : null, cpuScope: cfg.SNMP_CPU_SCOPE || "Escopo não informado", cpuDivisor: cfg.SNMP_CPU_DIVISOR }) },
  { id: "inventory", label: "Inventário, status e descobertas", source: SOURCES.inventory, intervalS: cfg.INTERVAL_INVENTORY_S, enabled: cfg.CAP_INVENTORY, timeoutMs: 180_000, run: inventory },
  { id: "optics", label: "Óptica das ONUs (lotes escalonados)", source: SOURCES.optics, intervalS: cfg.INTERVAL_OPTICS_S, enabled: cfg.CAP_OPTICS, timeoutMs: Math.max(cfg.INTERVAL_OPTICS_S * 2, 600) * 1000, run: opticsSweep },
  { id: "maintenance", label: "Agregação e retenção", source: "PostgreSQL local", intervalS: 3600, enabled: true, timeoutMs: 600_000, run: () => runMaintenance(db, cfg.RETENTION_RAW_DAYS, cfg.RETENTION_AGG_DAYS, cfg.INTERVAL_UPLINK_S) },
];
const scheduler = new Scheduler(db, oltId, defs, log);
await scheduler.register();
scheduler.start();
const jobTimer = setInterval(() => void pollJobs().catch((e) => log(`fila: ${e.message}`)), 1000);
const opTimer = setInterval(() => void pollOperations().catch((e) => log(`operações: ${e.message}`)), 1000);

// ---- Syslog: só de origem autorizada na rede de gerência ----
let syslog: dgram.Socket | null = null;
if (cfg.CAP_SYSLOG) {
  const allowed = new Set((cfg.SYSLOG_ALLOWED_SOURCES || cfg.OLT_HOST).split(",").map((s) => s.trim()).filter(Boolean));
  syslog = dgram.createSocket("udp4");
  syslog.on("message", (msg, remote) => {
    if (!allowed.has(remote.address)) return;
    const payload = sanitizeSyslogPayload(msg.toString("utf8"));
    if (payload === null) return;
    void db
      .query("insert into alarm_raw_events (source, remote, payload) values ('syslog', $1, $2)", [remote.address, payload])
      .then(() => applySyslog(db, oltId, payload))
      .catch((e) => log(`syslog: ${e.message}`));
  });
  syslog.bind(cfg.SYSLOG_LISTEN_PORT, cfg.SYSLOG_LISTEN_HOST, () => log(`syslog em ${cfg.SYSLOG_LISTEN_HOST}:${cfg.SYSLOG_LISTEN_PORT}`));
}

log(`worker iniciado para ${cfg.OLT_NAME}; coletores ativos: ${defs.filter((d) => d.enabled).map((d) => d.id).join(", ")}; escritas liberadas: ${[cfg.CAP_PROVISION && "provisionar", cfg.CAP_DEPROVISION && "desprovisionar"].filter(Boolean).join(", ") || "nenhuma"}`);

for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    scheduler.stop();
    clearInterval(jobTimer);
    clearInterval(opTimer);
    syslog?.close();
    session?.close();
    snmp?.close();
    lockClient.release();
    void db.end().then(() => process.exit(0));
  });
