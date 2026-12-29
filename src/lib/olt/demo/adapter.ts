import type { OltApi } from "../client";
import { ApiError } from "../errors";
import { computeRates, type CounterSample } from "../traffic";
import type {
  Capability,
  Collector,
  DateRange,
  InventoryCounts,
  Onu,
  OnuEvent,
  Operation,
  OperationStep,
  OpticsPoint,
  Page,
  PonPort,
  Role,
  Session,
  Uplink,
} from "../types";
import { authorizeType, passwordProblem, userChangeProblem, usernameProblem, ROLES, onuLabelProblem, customerAccessProblem, resolveServiceVlan, SERVICE_TYPE_LABEL, serviceSummary, serviceVlanProblem } from "../types";
import {
  buildDemoState,
  iso,
  makeOnu,
  metric,
  missing,
  opticalLevel,
  planFor,
  preconditionsFor,
  rng,
  SRC,
  staleReason,
  checksFor,
  recoveryFor,
  summaryFor,
  type DemoPon,
  type DemoState,
  type OpRecord,
} from "./state";

const STEP_MS = 1500;
const QUEUE_MS = 900;
const PREVIEW_TTL_MS = 5 * 60_000;
const REFRESH_LIMIT_MS = 30_000;
const MAX_RANGE_MS = 31 * 86400_000;

const USERS: Record<string, { id: string; name: string; role: Role }> = {
  visualizador: { id: "usr_viewer", name: "visualizador.demo", role: "viewer" },
  operador: { id: "usr_operator", name: "operador.demo", role: "operator" },
  admin: { id: "usr_admin", name: "admin.demo", role: "admin" },
};
const userFor = (role: Role) =>
  role === "viewer" ? USERS["visualizador"]! : role === "operator" ? USERS["operador"]! : USERS["admin"]!;

const UPLINKS: (Omit<Uplink, "operStatus"> & { scale: number })[] = [
  { id: "upl_xge1", name: "XGE 1", physicalPort: "Uplink 10G — porta 1", ifIndex: 17, ifDescr: "xge0/1", speedBps: 10e9, scale: 1 },
  { id: "upl_ge1", name: "GE 1", physicalPort: "Uplink 1G — porta 1", ifIndex: 21, ifDescr: "ge0/1", speedBps: null, scale: 0.04 },
];

function paginate<T>(items: T[], page = 1, pageSize = 25): Page<T> {
  const size = Math.min(Math.max(pageSize, 1), 100);
  const p = Math.max(page, 1);
  return { items: items.slice((p - 1) * size, p * size), page: p, pageSize: size, total: items.length };
}

function parseRange(range: DateRange): { from: number; to: number } {
  const from = Date.parse(range.from);
  const to = Date.parse(range.to);
  if (Number.isNaN(from) || Number.isNaN(to) || from >= to)
    throw new ApiError(400, "invalid_range", "Intervalo de datas inválido.");
  if (to - from > MAX_RANGE_MS)
    throw new ApiError(400, "range_too_long", "O intervalo máximo é de 31 dias.");
  return { from, to };
}

/** Ruído determinístico em [0,1) para um instante. */
function noise(n: number): number {
  const x = Math.sin(n * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}

export function countsOf(onus: Onu[]): InventoryCounts {
  const c: InventoryCounts = { authorized: onus.length, online: 0, offline: 0, unknown: 0 };
  for (const o of onus) c[o.status] += 1;
  return c;
}

export function createDemoApi(seedNow?: number): OltApi {
  let state: DemoState | undefined;
  const st = () => (state ??= buildDemoState(seedNow));
  const wait = (ms = 180 + Math.random() * 160) => new Promise<void>((r) => setTimeout(r, ms));
  const collected = (periodMs: number, now: number) => Math.floor(now / periodMs) * periodMs;

  function requireRole(allowed: Role[], action: string) {
    if (!allowed.includes(st().role))
      throw new ApiError(403, "forbidden", `Seu papel não permite ${action}.`);
  }
  function findOnu(id: string): Onu {
    const o = st().onus.find((x) => x.id === id);
    if (!o) throw new ApiError(404, "not_found", "ONU não encontrada.");
    return o;
  }
  function session(): Session {
    return { user: userFor(st().role), csrfToken: null, expiresAt: iso(Date.now() + 8 * 3600_000) };
  }

  function ponView(pon: DemoPon, now: number): PonPort {
    const s = st();
    const counts = countsOf(s.onus.filter((o) => o.ponId === pon.id));
    return {
      id: pon.id,
      number: pon.number,
      label: pon.label,
      name: pon.name,
      authMode: pon.authMode,
      counts:
        pon.staleSince === null
          ? metric(counts, SRC.inventory, collected(60_000, now))
          : missing("stale", staleReason(pon), SRC.inventory, pon.staleSince, counts),
      pendingDiscoveries: s.discoveries.filter((d) => d.ponId === pon.id).length,
      moduleTxDbm:
        pon.staleSince === null
          ? metric(pon.moduleTx, SRC.optics, collected(300_000, now))
          : missing("unavailable", staleReason(pon), SRC.optics, pon.staleSince),
    };
  }

  /** Estado da operação derivado do tempo decorrido; ao terminar, fixa o resultado. */
  function viewOp(rec: OpRecord, now: number): Operation {
    if (rec.finalized) return rec.op;
    const stopAt = rec.outcome === "success" ? rec.plan.length : rec.op.kind === "provision" ? 2 : 1;
    const begin = rec.startAt + QUEUE_MS;
    const last = Math.min(stopAt, rec.plan.length - 1);
    const end = begin + (last + 1) * STEP_MS;
    const done = now >= end;
    const steps: OperationStep[] = rec.plan.map((p, i) => {
      const s0 = begin + i * STEP_MS;
      const base = { index: i + 1, name: p.name, kind: p.kind, command: p.command };
      if (i > stopAt)
        return { ...base, status: done ? "skipped" : "pending", startedAt: null, finishedAt: null, detail: done ? "Não executada." : null };
      if (now < s0) return { ...base, status: "pending", startedAt: null, finishedAt: null, detail: null };
      if (now < s0 + STEP_MS)
        return { ...base, status: "running", startedAt: iso(s0), finishedAt: null, detail: null };
      if (i === stopAt)
        return {
          ...base,
          status: rec.outcome === "failure" ? "failed" : "indeterminate",
          startedAt: iso(s0),
          finishedAt: iso(s0 + STEP_MS),
          detail:
            rec.outcome === "failure"
              ? "A OLT respondeu com erro simulado; nenhuma alteração desta etapa foi aplicada."
              : "Sessão perdida após o envio; o resultado desta etapa não pôde ser comprovado.",
        };
      return { ...base, status: "ok", startedAt: iso(s0), finishedAt: iso(s0 + STEP_MS), detail: p.okDetail };
    });
    const status: Operation["status"] = !done
      ? now < begin
        ? "queued"
        : "running"
      : rec.outcome === "success"
        ? "succeeded"
        : rec.outcome === "failure"
          ? "failed"
          : "needs_review";
    const op: Operation = {
      ...rec.op,
      status,
      startedAt: now >= begin ? iso(begin) : null,
      finishedAt: done ? iso(end) : null,
      steps,
      appliedChanges: steps.filter((x) => x.status === "ok" && x.kind === "write").map((x) => x.name),
      persistence: !done ? "pending" : status === "succeeded" ? "confirmed" : "not_confirmed",
      checks: checksFor(rec.op.kind, status),
      summary: done ? summaryFor(rec.op.kind, status) : null,
    };
    if (done) {
      rec.finalized = true;
      rec.op = op;
      if (status === "succeeded") rec.onSuccess?.();
    }
    return op;
  }

  const api: OltApi = {
    mode: "demo",

    async getSession() {
      await wait(60);
      return session();
    },
    async createSession({ username }) {
      await wait();
      const u = USERS[username];
      if (!u) throw new ApiError(401, "invalid_credentials", "Usuário ou senha inválidos.");
      st().role = u.role;
      return session();
    },
    async deleteSession() {
      await wait();
    },

    async getDashboard() {
      await wait();
      const s = st();
      const now = Date.now();
      const inv = collected(60_000, now);
      const counts = countsOf(s.onus);
      const stale = s.pons.find((p) => p.staleSince !== null);
      const cpuAt = collected(60_000, now);
      return {
        olt: { id: "olt_01", name: "OLT-DEMO-01", model: "AN6001-G16", firmware: "RP1300-IB" },
        reachable: metric(true, SRC.health, collected(30_000, now)),
        inventory: stale
          ? missing(
              "stale",
              `Inclui o último inventário válido da PON ${stale.label}, cuja coleta está sem resposta.`,
              SRC.inventory,
              inv,
              counts,
            )
          : metric(counts, SRC.inventory, inv),
        onuState: { quality: "available", reason: null },
        pendingDiscoveries: metric(s.discoveries.length, SRC.inventory, inv),
        cpu: {
          ...metric(Math.round(14 + noise(cpuAt / 60_000) * 22), SRC.health, cpuAt),
          scope: "Escopo: placa de controle (leitura sintética)",
        },
        agentUptimeSeconds: metric(41 * 86400 + 5 * 3600 + Math.floor((now - s.createdAt) / 1000), SRC.health, cpuAt),
        systemUptimeSeconds: missing(
          "unsupported",
          "Uptime do sistema sem fonte validada na RP1300-IB; exibindo só o tempo do agente SNMP.",
          null,
        ),
        lastCollectionAt: iso(collected(30_000, now)),
      };
    },

    async getPons() {
      await wait();
      const now = Date.now();
      return st().pons.map((p) => ponView(p, now));
    },

    async getOnus(q) {
      await wait();
      const needle = q.serial?.trim().toUpperCase();
      const items = st().onus.filter(
        (o) =>
          (!q.ponId || o.ponId === q.ponId) &&
          (!q.status || o.status === q.status) &&
          (!needle || o.serial.toUpperCase().includes(needle) || o.label.toUpperCase().includes(needle)),
      );
      return paginate(items, q.page, q.pageSize);
    },

    async updateOnuLabel(id, label) {
      await wait();
      requireRole(["operator", "admin"], "editar a identificação");
      const problem = onuLabelProblem(label);
      if (problem) throw new ApiError(400, "invalid_request", problem);
      const onu = findOnu(id);
      onu.label = label.trim();
      return { label: onu.label };
    },

    async getOnu(id) {
      await wait();
      const s = st();
      const o = findOnu(id);
      const profile = s.profiles.find((p) => p.id === o.profileId);
      if (!profile) throw new ApiError(500, "profile_missing", "Perfil da ONU não encontrado.");
      const base = s.optics.get(id);
      const events: OnuEvent[] = [];
      if (base?.offlineSince)
        events.push({
          id: `${id}_e_off`,
          at: iso(base.offlineSince),
          kind: "status",
          message: "ONU passou a offline (perda de sinal reportada).",
          source: "Syslog (sintético)",
        });
      if (o.opticalLevel && o.opticalLevel !== "ok")
        events.push({
          id: `${id}_e_opt`,
          at: iso(Date.now() - 5 * 3600_000),
          kind: "optical",
          message: "Potência RX cruzou o limite configurado no perfil.",
          source: "Limite óptico do painel",
        });
      for (const rec of s.operations)
        if (rec.op.target.serial === o.serial)
          events.push({
            id: `${id}_${rec.op.id}`,
            at: rec.op.createdAt,
            kind: "operation",
            message: `Operação ${rec.op.id} (${rec.op.kind === "provision" ? "provisionamento" : "desprovisionamento"}).`,
            source: "Auditoria do painel",
          });
      events.push({
        id: `${id}_e_auth`,
        at: o.authorizedAt,
        kind: "inventory",
        message: `ONU inventariada em ${o.ponLabel}, ONU-ID ${o.onuId}.`,
        source: SRC.inventory,
      });
      events.sort((a, b) => b.at.localeCompare(a.at));
      return {
        ...o,
        events,
        addressHistory: [{ ponLabel: o.ponLabel, onuId: o.onuId, from: o.authorizedAt, to: null }],
        profile,
        thresholds: profile.thresholds,
      };
    },

    async getOnuOptics(id, range) {
      await wait();
      const s = st();
      const o = findOnu(id);
      const { from, to } = parseRange(range);
      const base = s.optics.get(id);
      const profile = s.profiles.find((p) => p.id === o.profileId) ?? s.profiles[0]!;
      const step = to - from <= 48 * 3600_000 ? 900 : 3600;
      const stepMs = step * 1000;
      const pon = s.pons.find((p) => p.id === o.ponId);
      // Sem leitura depois que a ONU caiu ou que a coleta da PON parou: lacuna, não zero.
      const cutoff = Math.min(base?.offlineSince ?? Infinity, pon?.staleSince ?? Infinity, Date.now());
      const points: OpticsPoint[] = [];
      for (let t = Math.ceil(from / stepMs) * stepMs; t <= to; t += stepMs) {
        const k = t / stepMs + (base?.seed ?? 0) % 1000;
        if (!base || t > cutoff || o.status === "unknown" || noise(k * 3.1) < 0.02) {
          points.push({ t: iso(t), rxOnuDbm: null, rxOltDbm: null, txOnuDbm: null });
          continue;
        }
        const drift = Math.sin(t / (6 * 3600_000) + base.seed) * 0.35;
        const r1 = (v: number) => Math.round(v * 10) / 10;
        points.push({
          t: iso(t),
          rxOnuDbm: r1(base.rxOnu + drift + (noise(k) - 0.5) * 0.4),
          rxOltDbm: r1(base.rxOlt + drift * 0.8 + (noise(k * 1.7) - 0.5) * 0.5),
          txOnuDbm: base.tx === null ? null : r1(base.tx + (noise(k * 2.3) - 0.5) * 0.2),
        });
      }
      return { onuId: id, from: iso(from), to: iso(to), stepSeconds: step, thresholds: profile.thresholds, points };
    },

    async refreshOnuOptics(id) {
      requireRole(["operator", "admin"], "solicitar coleta óptica");
      const s = st();
      const o = findOnu(id);
      const now = Date.now();
      const last = s.lastRefresh.get(id) ?? 0;
      if (now - last < REFRESH_LIMIT_MS)
        throw new ApiError(
          429,
          "refresh_limited",
          `Coleta sob demanda limitada: aguarde ${Math.ceil((REFRESH_LIMIT_MS - (now - last)) / 1000)}s para esta ONU.`,
        );
      s.lastRefresh.set(id, now);
      await wait(1300);
      const done = Date.now();
      const base = s.optics.get(id);
      const pon = s.pons.find((p) => p.id === o.ponId);
      const fail = (reason: string) => ({
        status: "failed" as const,
        queuedAt: iso(now),
        completedAt: iso(done),
        queueWaitMs: 400,
        reason,
        onu: o,
      });
      if (pon?.staleSince) return fail(staleReason(pon).replace("; exibindo o último inventário válido", ""));
      if (o.status !== "online" || !base) return fail("ONU não está online; a OLT não retornou leitura óptica.");
      const j = () => Math.round((Math.random() - 0.5) * 4) / 10;
      const rxOnu = Math.round((base.rxOnu + j()) * 10) / 10;
      const rxOlt = Math.round((base.rxOlt + j()) * 10) / 10;
      o.rxOnuDbm = metric(rxOnu, SRC.optics, done);
      o.rxOltDbm = metric(rxOlt, SRC.optics, done);
      if (base.tx !== null) o.txOnuDbm = metric(base.tx, SRC.optics, done);
      const profile = s.profiles.find((p) => p.id === o.profileId);
      o.opticalLevel = profile ? opticalLevel(rxOnu, rxOlt, profile.thresholds) : null;
      o.lastOpticalReadingAt = iso(done);
      return { status: "completed", queuedAt: iso(now), completedAt: iso(done), queueWaitMs: 400, reason: null, onu: o };
    },

    async refreshDiscoveries() {
      requireRole(["operator", "admin"], "forçar descoberta");
      const now = Date.now();
      const last = st().lastRefresh.get("discoveries") ?? 0;
      if (now - last < 30_000) throw new ApiError(429, "refresh_limited", "Aguarde 30 segundos entre solicitações de descoberta.");
      st().lastRefresh.set("discoveries", now);
      await wait(900);
      for (const d of st().discoveries) d.lastSeenAt = iso(Date.now());
      return { status: "completed", queuedAt: iso(now), completedAt: iso(Date.now()), reason: null };
    },

    async getDiscoveries() {
      await wait();
      return [...st().discoveries];
    },

    async getAlarms(q) {
      await wait();
      const items = st().alarms.filter(
        (a) =>
          (!q.state || (q.state === "active" ? a.clearedAt === null : a.clearedAt !== null)) &&
          (!q.severity || a.severity === q.severity) &&
          (!q.scope || a.scope === q.scope),
      );
      return paginate(items, q.page, q.pageSize);
    },

    async acknowledgeAlarm(id) {
      requireRole(["operator", "admin"], "reconhecer alarmes");
      await wait();
      const s = st();
      const i = s.alarms.findIndex((a) => a.id === id);
      const a = s.alarms[i];
      if (!a) throw new ApiError(404, "not_found", "Alarme não encontrado.");
      if (a.acknowledgedAt) return a;
      // Reconhecer só registra o operador no painel; nada é limpo na OLT.
      const next = { ...a, acknowledgedAt: iso(Date.now()), acknowledgedBy: userFor(s.role).name };
      s.alarms[i] = next;
      return next;
    },

    async getUplinks() {
      await wait();
      const at = collected(30_000, Date.now());
      return UPLINKS.map(({ scale: _scale, ...u }) => ({ ...u, operStatus: metric<"up" | "down">("up", SRC.ifmib, at) }));
    },

    async getUplinkTraffic(id, range) {
      await wait();
      const u = UPLINKS.find((x) => x.id === id);
      if (!u) throw new ApiError(404, "not_found", "Uplink não encontrado.");
      const { from, to } = parseRange(range);
      const span = to - from;
      const step = span <= 2 * 3600_000 ? 30 : span <= 36 * 3600_000 ? 300 : 1800;
      const stepMs = step * 1000;
      const now = Date.now();
      // Eventos sintéticos que precisam virar lacuna: reinício de contador e amostras perdidas.
      const resetAt = Math.floor((now - 190 * 60_000) / stepMs) * stepMs;
      const lostFrom = now - 22 * 60_000;
      const lostTo = now - 19 * 60_000;
      const samples: CounterSample[] = [];
      let inO = 912_345_678_901_234n;
      let outO = 187_654_321_098_765n;
      const start = Math.ceil(from / stepMs) * stepMs - stepMs;
      for (let t = start; t <= Math.min(to, now); t += stepMs) {
        const hour = ((t / 3600_000 - 3) % 24 + 24) % 24;
        const diurnal = 0.5 + 0.5 * Math.cos(((hour - 21) / 24) * 2 * Math.PI);
        const wobble = 0.85 + noise(t / stepMs) * 0.3;
        const rx = (0.9e9 + 5.4e9 * diurnal ** 1.6) * wobble * u.scale;
        const tx = rx * (0.11 + noise(t / stepMs + 7) * 0.05);
        inO += BigInt(Math.round((rx * step) / 8));
        outO += BigInt(Math.round((tx * step) / 8));
        if (t === resetAt) {
          inO = 0n;
          outO = 0n;
        }
        if (step === 30 && t > lostFrom && t < lostTo) continue;
        samples.push({ t, ifIndex: u.ifIndex, inOctets: inO, outOctets: outO });
      }
      // A primeira amostra só serve de referência para o delta seguinte.
      const points = computeRates(samples, stepMs).slice(1);
      return { uplinkId: id, from: iso(from), to: iso(to), stepSeconds: step, speedBps: u.speedBps, source: SRC.ifmib, points };
    },

    async previewOperation(req) {
      await wait(450);
      const s = st();
      const now = Date.now();
      s.seq.preview += 1;
      const token = `prv_${s.seq.preview}_${now.toString(36)}`;
      const expiresAt = now + PREVIEW_TTL_MS;
      const role = s.role;

      if (req.kind === "provision") {
        const d = s.discoveries.find((x) => x.id === req.discoveryId);
        if (!d) throw new ApiError(404, "not_found", "Descoberta não encontrada.");
        const profile = s.profiles.find((p) => p.id === req.profileId);
        if (!profile) throw new ApiError(400, "invalid_profile", "Selecione um perfil existente.");
        const pon = s.pons.find((p) => p.id === d.ponId)!;
        const used = new Set(s.onus.filter((o) => o.ponId === d.ponId).map((o) => o.onuId));
        let onuId = 1;
        while (used.has(onuId)) onuId += 1;
        let blocked: string | null = null;
        if (role === "viewer") blocked = "Seu papel (visualizador) não permite provisionar.";
        else if (profile.homologation !== "approved") blocked = `Perfil não homologado: ${profile.homologationNote}`;
        else if (!profile.models.includes(d.model))
          blocked = `O perfil não é compatível com o modelo ${d.model}.`;
        else if (pon.staleSince !== null) blocked = "A PON está sem coleta; o alvo não pode ser relido.";
        // A VLAN é a da porta PON (ou uma coringa); PON sem VLAN cadastrada usa a do perfil.
        const chosen = resolveServiceVlan(s.vlans, d.ponId, profile.vlan, req.vlan);
        blocked ??= chosen.problem;
        const vlan = chosen.vlan ?? req.vlan ?? profile.vlan;
        const preview = {
          previewToken: token,
          expiresAt: iso(expiresAt),
          kind: "provision" as const,
          target: { ponId: d.ponId, ponLabel: d.ponLabel, onuId, serial: d.serial, model: d.model },
          profile: { id: profile.id, name: profile.name, version: profile.version },
          vlan,
          services: [
            `Autenticação: ${profile.authMode}`,
            `${SERVICE_TYPE_LABEL[profile.serviceType]}: ${serviceSummary(profile.serviceType, vlan, profile.lanPort, profile.wifiRadio)}`,
            profile.lineProfile ? `Line profile ${profile.lineProfile}` : "Sem line profile",
            ...(profile.onuType && profile.onuType !== d.model ? [`Autorizada na OLT como tipo ${profile.onuType} (a OLT informou ${d.model})`] : []),
          ],
          effect: `Autoriza a ONU ${d.serial} em ${d.ponLabel} com o ONU-ID ${onuId} e aplica o serviço do perfil.`,
          steps: planFor("provision", pon, d.serial, authorizeType(d.model, profile.onuType), onuId).map(({ okDetail: _ok, ...p }) => p),
          warnings: [
            "Modo demonstração: nenhum comando será enviado à OLT.",
            "Se a ONU estiver offline ao final, a ativação óptica e o PPPoE ainda precisam ser confirmados.",
          ],
          requiresSerialConfirmation: false,
          requiresCustomerAccess: profile.serviceType === "router",
          blockedReason: blocked,
        };
        s.previews.set(token, { preview, expiresAt, discoveryId: d.id, onuId: null });
        return preview;
      }

      const o = s.onus.find((x) => x.id === req.onuId);
      if (!o) throw new ApiError(404, "not_found", "ONU não encontrada.");
      const pon = s.pons.find((p) => p.id === o.ponId)!;
      const profile = s.profiles.find((p) => p.id === o.profileId) ?? s.profiles[0]!;
      let blocked: string | null = null;
      if (role !== "admin") blocked = "Desprovisionamento é restrito a administradores.";
      else if (pon.staleSince !== null) blocked = "A PON está sem coleta; o alvo não pode ser relido.";
      const preview = {
        previewToken: token,
        expiresAt: iso(expiresAt),
        kind: "deprovision" as const,
        target: { ponId: o.ponId, ponLabel: o.ponLabel, onuId: o.onuId, serial: o.serial, model: o.model },
        profile: { id: profile.id, name: profile.name, version: profile.version },
        vlan: o.serviceVlan ?? profile.vlan,
        services: [`Perfil em uso: ${o.profileName} v${o.profileVersion}`],
        effect: `Interrompe o serviço do assinante ${o.label} e libera o ONU-ID ${o.onuId} em ${o.ponLabel}.`,
        steps: planFor("deprovision", pon, o.serial, o.model, o.onuId).map(({ okDetail: _ok, ...p }) => p),
        warnings: [
          "Modo demonstração: nenhum comando será enviado à OLT.",
          "Impacto: o assinante fica sem serviço até um novo provisionamento.",
          "O perfil aplicado é registrado para recuperação; o histórico da ONU é preservado no painel.",
        ],
        requiresSerialConfirmation: true,
        requiresCustomerAccess: false,
        blockedReason: blocked,
      };
      s.previews.set(token, { preview, expiresAt, discoveryId: null, onuId: o.id });
      return preview;
    },

    async createOperation(req, idempotencyKey) {
      await wait(350);
      const s = st();
      const now = Date.now();
      // Pedido repetido com a mesma chave devolve a mesma operação.
      const existing = s.idempotency.get(idempotencyKey);
      if (existing) {
        const rec = s.operations.find((r) => r.op.id === existing);
        if (rec) return viewOp(rec, now);
      }
      const pr = s.previews.get(req.previewToken);
      if (!pr) throw new ApiError(400, "invalid_preview", "Prévia não encontrada. Gere uma nova prévia.");
      if (now > pr.expiresAt) throw new ApiError(409, "preview_expired", "A prévia expirou. Gere uma nova prévia.");
      const p = pr.preview;
      if (p.kind === "provision") requireRole(["operator", "admin"], "provisionar");
      else requireRole(["admin"], "desprovisionar");
      if (p.blockedReason) throw new ApiError(409, "blocked", p.blockedReason);
      if (p.requiresSerialConfirmation && req.confirmSerial?.trim().toUpperCase() !== p.target.serial)
        throw new ApiError(400, "serial_mismatch", "O serial digitado não confere com o alvo.");
      // O acesso do cliente só é aceito (e exigido) nos perfis "router"; a demonstração não o guarda.
      if (p.requiresCustomerAccess) {
        const problem = customerAccessProblem(req.customer, s.profiles.find((x) => x.id === p.profile?.id)?.wifiRadio ?? null);
        if (problem) throw new ApiError(400, "customer_required", problem);
      } else if (req.customer) throw new ApiError(400, "customer_not_applicable", "Este perfil não usa PPPoE nem Wi-Fi configurados pela OLT.");
      if (req.label !== undefined) {
        const problem = onuLabelProblem(req.label);
        if (problem) throw new ApiError(400, "invalid_request", problem);
        if (p.kind !== "provision") throw new ApiError(400, "invalid_request", "A remoção não altera a identificação.");
      }
      const busy = s.operations.some((r) => !r.finalized && viewOp(r, now).finishedAt === null);
      if (busy) throw new ApiError(409, "olt_busy", "Já existe uma operação em andamento nesta OLT.");
      if (p.kind === "provision" && !s.discoveries.some((d) => d.id === pr.discoveryId))
        throw new ApiError(409, "target_changed", "A descoberta não está mais pendente.");
      if (p.kind === "deprovision" && !s.onus.some((o) => o.id === pr.onuId))
        throw new ApiError(409, "target_changed", "A ONU não está mais no inventário.");

      s.previews.delete(req.previewToken);
      s.seq.op += 1;
      const id = `op_${String(s.seq.op).padStart(4, "0")}`;
      const pon = s.pons.find((x) => x.id === p.target.ponId)!;
      const plan = planFor(p.kind, pon, p.target.serial, p.kind === "provision" ? authorizeType(p.target.model, s.profiles.find((x) => x.id === p.profile?.id)?.onuType) : p.target.model, p.target.onuId);
      const user = userFor(s.role);
      const rec: OpRecord = {
        finalized: false,
        outcome: s.nextOutcome,
        plan,
        startAt: now,
        onSuccess:
          p.kind === "provision"
            ? () => {
                const profile = s.profiles.find((x) => x.id === p.profile?.id)!;
                s.discoveries = s.discoveries.filter((d) => d.id !== pr.discoveryId);
                const added = makeOnu(s, pon, p.target.onuId, p.target.serial, authorizeType(p.target.model, profile.onuType), "online", profile, Date.now(), rng(now));
                added.label = req.label?.trim() ?? "";
                added.serviceVlan = p.vlan;
                s.onus.push(added);
              }
            : () => {
                s.onus = s.onus.filter((o) => o.id !== pr.onuId);
              },
        op: {
          id,
          kind: p.kind,
          status: "queued",
          simulated: true,
          target: { ...p.target, ...(req.label !== undefined ? { label: req.label.trim() } : {}) },
          profile: p.profile,
          requestedBy: { name: user.name, role: user.role },
          idempotencyKey,
          createdAt: iso(now),
          startedAt: null,
          finishedAt: null,
          preconditions: preconditionsFor(p.kind),
          steps: [],
          appliedChanges: [],
          persistence: "pending",
          checks: checksFor(p.kind, "queued"),
          recovery: recoveryFor(p.kind, iso(now), { ponLabel: p.target.ponLabel, onuId: p.target.onuId, model: p.target.model, label: s.onus.find((o) => o.id === pr.onuId)?.label ?? "" }, p.profile, p.vlan),
          summary: null,
        },
      };
      s.operations.push(rec);
      s.idempotency.set(idempotencyKey, id);
      return viewOp(rec, now);
    },

    async getOperations(q) {
      await wait();
      const now = Date.now();
      const needle = q.search?.trim().toLowerCase();
      const items = st()
        .operations.map((r) => viewOp(r, now))
        .filter(
          (o) =>
            (!q.kind || o.kind === q.kind) &&
            (!q.status || o.status === q.status) &&
            (!needle ||
              [o.id, o.target.serial, o.target.ponLabel, o.requestedBy.name, o.profile?.name ?? ""]
                .join(" ")
                .toLowerCase()
                .includes(needle)),
        )
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return paginate(items, q.page, q.pageSize);
    },

    async getOperation(id) {
      await wait(120);
      const rec = st().operations.find((r) => r.op.id === id);
      if (!rec) throw new ApiError(404, "not_found", "Operação não encontrada.");
      return viewOp(rec, Date.now());
    },

    async getVlans() {
      await wait();
      const pons = st().pons;
      const order = (v: { ponId: string | null }) => pons.find((p) => p.id === v.ponId)?.number ?? 99;
      return [...st().vlans].sort((a, b) => order(a) - order(b) || a.vlan - b.vlan);
    },

    async createVlan(input) {
      await wait();
      requireRole(["admin"], "cadastrar VLANs");
      const s = st();
      const problem = serviceVlanProblem(input);
      if (problem) throw new ApiError(400, "invalid_request", problem);
      const pon = input.ponId === null ? null : s.pons.find((p) => p.id === input.ponId);
      if (pon === undefined) throw new ApiError(400, "invalid_request", "Porta PON não encontrada.");
      if (s.vlans.some((v) => v.vlan === input.vlan)) throw new ApiError(409, "vlan_exists", `A VLAN ${input.vlan} já está cadastrada. Remova o cadastro atual para vinculá-la a outra porta.`);
      const created = { id: `vln_${Date.now().toString(36)}_${input.vlan}`, vlan: input.vlan, description: input.description.trim(), ponId: pon?.id ?? null, ponLabel: pon?.label ?? null };
      s.vlans.push(created);
      return created;
    },

    async deleteVlan(id) {
      await wait();
      requireRole(["admin"], "remover VLANs");
      const s = st();
      if (!s.vlans.some((v) => v.id === id)) throw new ApiError(404, "not_found", "VLAN não encontrada.");
      s.vlans = s.vlans.filter((v) => v.id !== id);
    },

    async getUsers() {
      await wait();
      requireRole(["admin"], "consultar usuários");
      return [...st().users].sort((a, b) => a.username.localeCompare(b.username));
    },

    async createUser(input) {
      await wait();
      requireRole(["admin"], "cadastrar usuários");
      const s = st();
      const username = String(input.username ?? "").trim().toLowerCase();
      const problem = usernameProblem(username) ?? passwordProblem(input.password) ?? (ROLES.includes(input.role) ? null : "Perfil de acesso inválido.");
      if (problem) throw new ApiError(400, "invalid_request", problem);
      if (s.users.some((u) => u.username === username)) throw new ApiError(409, "user_exists", `O usuário ${username} já existe.`);
      // A senha não é guardada no modo demonstração.
      const created = { id: `usr_${Date.now().toString(36)}`, username, role: input.role, active: true, createdAt: iso(Date.now()), lastSeenAt: null };
      s.users.push(created);
      return created;
    },

    async updateUser(id, change) {
      await wait();
      requireRole(["admin"], "alterar usuários");
      const s = st();
      const current = s.users.find((u) => u.id === id);
      if (!current) throw new ApiError(404, "not_found", "Usuário não encontrado.");
      const problem = userChangeProblem(userFor(s.role).id, id, change);
      if (problem) throw new ApiError(400, "invalid_request", problem);
      const next = { ...current, ...(change.role !== undefined ? { role: change.role } : {}), ...(change.active !== undefined ? { active: change.active } : {}) };
      s.users = s.users.map((u) => (u.id === id ? next : u));
      return next;
    },

    async changeOwnPassword({ currentPassword, newPassword }) {
      await wait();
      if (!currentPassword) throw new ApiError(400, "wrong_password", "A senha atual não confere.");
      const problem = passwordProblem(newPassword);
      if (problem) throw new ApiError(400, "invalid_request", problem);
    },

    async getSystem() {
      await wait();
      const s = st();
      const now = Date.now();
      const pending = "Aguardando MIB aplicável ou captura real na RP1300-IB para comprovar a fonte.";
      const capabilities: Capability[] = [
        { id: "inventory", label: "Inventário por PON (whitelist física)", kind: "read", state: "simulated", source: "show whitelist phy-id", reason: null },
        { id: "optics", label: "Óptica individual da ONU", kind: "read", state: "simulated", source: "show onu optical-info", reason: null },
        { id: "uplink", label: "Tráfego do uplink", kind: "read", state: "simulated", source: "SNMP IF-MIB (ifHCInOctets/ifHCOutOctets)", reason: null },
        { id: "onu_state", label: "Estado online/offline das ONUs", kind: "read", state: "unverified", source: null, reason: pending },
        { id: "discoveries", label: "Descobertas pendentes", kind: "read", state: "unverified", source: null, reason: pending },
        { id: "cpu", label: "CPU", kind: "read", state: "unverified", source: null, reason: pending },
        { id: "sys_uptime", label: "Uptime do sistema", kind: "read", state: "unverified", source: null, reason: "Só o tempo do agente SNMP (sysUpTime.0) está previsto; uptime do sistema sem fonte validada." },
        { id: "active_alarms", label: "Tabela de alarmes ativos", kind: "read", state: "unverified", source: null, reason: pending },
        { id: "provision", label: "Provisionar ONU", kind: "write", state: "simulated", source: "whitelist add phy-id", reason: "No modo real fica desabilitada até a homologação do comando e da verificação no firmware." },
        { id: "deprovision", label: "Desprovisionar ONU", kind: "write", state: "simulated", source: "no whitelist phy-id", reason: "No modo real fica desabilitada até a homologação; restrita a administradores." },
        { id: "batch", label: "Operações em lote", kind: "write", state: "disabled", source: null, reason: "Bloqueadas neste MVP." },
        { id: "global", label: "Alterações globais de PON, VLAN e uplink", kind: "write", state: "disabled", source: null, reason: "Bloqueadas neste MVP." },
      ];
      const stale = s.pons.find((p) => p.staleSince !== null);
      const col = (id: string, label: string, source: string, every: number): Collector => {
        const last = collected(every * 1000, now);
        return { id, label, source, intervalSeconds: every, lastSuccessAt: iso(last), delaySeconds: Math.round((now - last) / 1000), health: "ok", detail: null };
      };
      const collectors: Collector[] = [
        {
          ...col("inventory", "Inventário, status e descobertas", "Telnet (sintético)", 90),
          ...(stale ? { health: "degraded" as const, detail: `${staleReason(stale)} Recuo entre tentativas ativo.` } : {}),
        },
        col("optics", "Óptica das ONUs (lotes escalonados)", "Telnet (sintético)", 600),
        col("health", "CPU e uptime", "SNMP (sintético)", 60),
        col("uplink", "Uplink", "SNMP IF-MIB (sintético)", 30),
        { id: "alarms", label: "Alarmes", source: "Traps SNMP e syslog (sintético)", intervalSeconds: 0, lastSuccessAt: iso(now - 2 * 60_000), delaySeconds: null, health: "ok", detail: "Recebimento por evento." },
      ];
      return {
        mode: "demo",
        writeMode: "simulated",
        olt: { name: "OLT-DEMO-01", model: "AN6001-G16", firmwareReported: "RP1300-IB", hardwareRevision: null, cards: ["Controle (sintético)", "16 portas GPON (sintético)"] },
        capabilities,
        collectors,
        profiles: s.profiles,
        retention: { rawDays: 30, aggregateDays: 365 },
      };
    },

    setDemoOutcome(outcome) {
      st().nextOutcome = outcome;
    },
  };
  return api;
}
