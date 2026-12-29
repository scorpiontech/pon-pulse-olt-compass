import type {
  Alarm,
  DemoOutcome,
  Discovery,
  Metric,
  Onu,
  OnuStatus,
  Operation,
  OperationChecks,
  OperationPreview,
  OperationRecovery,
  OperationStep,
  OpticalLevel,
  OpticalThresholds,
  PlannedStep,
  Profile,
  Quality,
  Role,
  ServiceVlan,
  UserAccount,
} from "../types";

/** Dados 100% sintéticos: seriais, modelos e leituras não representam equipamentos reais. */
export const SRC = {
  inventory: "Inventário sintético (demonstração)",
  optics: "Óptica sintética (demonstração)",
  health: "Saúde sintética (demonstração)",
  ifmib: "Contadores IF-MIB sintéticos (demonstração)",
} as const;

export function rng(seed: number) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const iso = (ms: number) => new Date(ms).toISOString();
const round1 = (v: number) => Math.round(v * 10) / 10;
const pad = (n: number, w: number) => String(n).padStart(w, "0");
function pick<T>(arr: readonly T[], r: number): T {
  return arr[Math.floor(r * arr.length)] as T;
}

export function metric<T>(value: T, source: string, at: number): Metric<T> {
  return { value, quality: "available", reason: null, lastValidAt: iso(at), source };
}
export function missing<T>(
  quality: Quality,
  reason: string,
  source: string | null,
  lastValidAt: number | null = null,
  value: T | null = null,
): Metric<T> {
  return { value, quality, reason, lastValidAt: lastValidAt === null ? null : iso(lastValidAt), source };
}

const THRESHOLDS: OpticalThresholds = {
  rxOnuWarnDbm: -25,
  rxOnuCritDbm: -27,
  rxOltWarnDbm: -27,
  rxOltCritDbm: -29,
};

export function opticalLevel(
  rxOnu: number | null,
  rxOlt: number | null,
  t: OpticalThresholds,
): OpticalLevel | null {
  if (rxOnu === null && rxOlt === null) return null;
  if ((rxOnu !== null && rxOnu <= t.rxOnuCritDbm) || (rxOlt !== null && rxOlt <= t.rxOltCritDbm))
    return "critical";
  if ((rxOnu !== null && rxOnu <= t.rxOnuWarnDbm) || (rxOlt !== null && rxOlt <= t.rxOltWarnDbm))
    return "warning";
  return "ok";
}

export interface DemoPon {
  id: string;
  number: number;
  label: string;
  name: string;
  authMode: string;
  /** Coleta sem resposta: mantém o último inventário válido como "desatualizado". */
  staleSince: number | null;
  moduleTx: number;
}

export interface OpticsBase {
  rxOnu: number;
  rxOlt: number;
  tx: number | null;
  offlineSince: number | null;
  seed: number;
}

export interface OpRecord {
  op: Operation;
  finalized: boolean;
  outcome: DemoOutcome;
  plan: (PlannedStep & { okDetail: string })[];
  startAt: number;
  onSuccess: (() => void) | null;
}

export interface PreviewRecord {
  preview: OperationPreview;
  expiresAt: number;
  discoveryId: string | null;
  onuId: string | null;
}

export interface DemoState {
  createdAt: number;
  pons: DemoPon[];
  onus: Onu[];
  optics: Map<string, OpticsBase>;
  discoveries: Discovery[];
  alarms: Alarm[];
  profiles: Profile[];
  vlans: ServiceVlan[];
  users: UserAccount[];
  operations: OpRecord[];
  previews: Map<string, PreviewRecord>;
  idempotency: Map<string, string>;
  lastRefresh: Map<string, number>;
  role: Role;
  nextOutcome: DemoOutcome;
  seq: { onu: number; op: number; preview: number };
}

const MODELS = ["ONU-B1", "ONU-B2", "ONT-R4", "ONT-R4W"] as const;
const BRIDGE_MODELS = ["ONU-B1", "ONU-B2"];
const ROUTER_MODELS = ["ONT-R4", "ONT-R4W"];

function buildProfiles(now: number): Profile[] {
  const day = 86400_000;
  return [
    {
      id: "prf_bridge_pppoe",
      name: "Bridge PPPoE — VLAN 100",
      version: 3,
      models: BRIDGE_MODELS,
      serviceType: "bridge",
      wifiRadio: null,
      onuType: null,
      authMode: "Whitelist física (PHY-ID)",
      vlanMode: "tag",
      vlan: 100,
      lanPort: 1,
      lineProfile: "LINE-BRIDGE-100M",
      homologation: "approved",
      homologationNote: "Homologação simulada para a demonstração.",
      thresholds: THRESHOLDS,
      versions: [
        { version: 3, at: iso(now - 12 * day), note: "Ajuste dos limites ópticos por direção." },
        { version: 2, at: iso(now - 48 * day), note: "Inclusão do modelo ONU-B2." },
        { version: 1, at: iso(now - 90 * day), note: "Perfil derivado de instalação conhecida." },
      ],
    },
    {
      id: "prf_router_pppoe",
      name: "ONT roteada PPPoE — VLAN 200",
      version: 2,
      models: ROUTER_MODELS,
      serviceType: "router",
      wifiRadio: "dual_wifi6",
      onuType: "ONT-R6",
      authMode: "Whitelist física (PHY-ID)",
      vlanMode: "tag",
      vlan: 200,
      lanPort: 1,
      lineProfile: "LINE-ROUTER-300M",
      homologation: "approved",
      homologationNote: "Homologação simulada para a demonstração.",
      thresholds: THRESHOLDS,
      versions: [
        { version: 2, at: iso(now - 20 * day), note: "Troca do line profile." },
        { version: 1, at: iso(now - 75 * day), note: "Versão inicial." },
      ],
    },
    {
      id: "prf_bridge_iptv",
      name: "Bridge IPTV — VLAN 300",
      version: 1,
      models: BRIDGE_MODELS,
      serviceType: "bridge",
      wifiRadio: null,
      onuType: null,
      authMode: "Whitelist física (PHY-ID)",
      vlanMode: "tag",
      vlan: 300,
      lanPort: 2,
      lineProfile: null,
      homologation: "pending",
      homologationNote: "Aguardando validação em unidade de teste; não pode ser usado em operações.",
      thresholds: THRESHOLDS,
      versions: [{ version: 1, at: iso(now - 3 * day), note: "Rascunho para homologação." }],
    },
    {
      id: "prf_router_manual",
      name: "HG6145D — PPPoE e Wi-Fi manual",
      version: 1, models: ROUTER_MODELS, serviceType: "router", wifiRadio: "manual", onuType: "HG6145E",
      authMode: "Whitelist física (PHY-ID)", vlanMode: "tag", vlan: 200, lanPort: 1, lineProfile: null,
      homologation: "approved", homologationNote: "Demonstração sintética.", thresholds: THRESHOLDS,
      versions: [{ version: 1, at: iso(now), note: "Wi-Fi manual na ONT pré-configurada." }],
    },
    {
      id: "prf_router_2g",
      name: "ONT roteada PPPoE — banda única",
      version: 1,
      models: ["ONT-R4"],
      serviceType: "router",
      wifiRadio: "single_2g",
      onuType: null,
      authMode: "Whitelist física (PHY-ID)",
      vlanMode: "tag",
      vlan: 200,
      lanPort: 1,
      lineProfile: null,
      homologation: "approved",
      homologationNote: "Homologação simulada para a demonstração.",
      thresholds: THRESHOLDS,
      versions: [{ version: 1, at: iso(now - 2 * day), note: "ONT sem rádio de 5 GHz: a OLT só recebe o Wi-Fi de 2,4 GHz." }],
    },
  ];
}

export function staleReason(pon: DemoPon): string {
  return `Coleta da PON ${pon.label} sem resposta; exibindo o último inventário válido.`;
}

/** Monta uma ONU e registra a base óptica usada no histórico. */
export function makeOnu(
  s: DemoState,
  pon: DemoPon,
  onuId: number,
  serial: string,
  model: string,
  status: OnuStatus,
  profile: Profile,
  now: number,
  r: () => number,
): Onu {
  s.seq.onu += 1;
  const id = `onu_${pad(s.seq.onu, 4)}`;
  // Poucas ONUs com sinal degradado para exercitar os limites por direção.
  const degraded = r() < 0.06;
  const rxOnu = round1(degraded ? -25.2 - r() * 3.2 : -15 - r() * 8.5);
  const rxOlt = round1(rxOnu - 0.5 - r() * 2.5);
  const tx = r() < 0.1 ? null : round1(1.6 + r() * 1.6);
  const offlineSince = status === "offline" ? now - Math.round((0.2 + r() * 70) * 3600_000) : null;
  s.optics.set(id, { rxOnu, rxOlt, tx, offlineSince, seed: Math.floor(r() * 1e9) });
  const readAt = now - Math.round(r() * 14 * 60_000) - 30_000;

  let rxOnuM: Metric<number>;
  let rxOltM: Metric<number>;
  let txM: Metric<number>;
  let statusQuality: Quality = "available";
  let statusReason: string | null = null;
  let lastRead: number | null = readAt;
  if (status === "offline") {
    const why = "ONU offline: sem leitura óptica.";
    rxOnuM = missing("unavailable", why, SRC.optics, offlineSince);
    rxOltM = missing("unavailable", why, SRC.optics, offlineSince);
    txM = missing("unavailable", why, SRC.optics, tx === null ? null : offlineSince);
    lastRead = offlineSince;
  } else if (status === "unknown") {
    const why = "Estado da ONU não confirmado pela fonte.";
    statusReason = why;
    rxOnuM = missing("unavailable", why, SRC.optics, readAt - 3600_000);
    rxOltM = missing("unavailable", why, SRC.optics, readAt - 3600_000);
    txM = missing("unavailable", why, SRC.optics, null);
    lastRead = readAt - 3600_000;
  } else {
    rxOnuM = metric(rxOnu, SRC.optics, readAt);
    rxOltM = metric(rxOlt, SRC.optics, readAt);
    txM =
      tx === null
        ? missing("unsupported", "A fonte atual não informa TX para este modelo.", SRC.optics)
        : metric(tx, SRC.optics, readAt);
  }
  if (pon.staleSince !== null) {
    const why = staleReason(pon);
    statusQuality = "stale";
    statusReason = why;
    lastRead = Math.min(lastRead ?? pon.staleSince, pon.staleSince);
    for (const m of [rxOnuM, rxOltM, txM]) {
      if (m.quality === "available") {
        m.quality = "stale";
        m.reason = why;
        m.lastValidAt = iso(pon.staleSince);
      }
    }
  }
  return {
    id,
    serial,
    model,
    label: `CLI-${pad(1000 + s.seq.onu, 4)}`,
    ponId: pon.id,
    ponLabel: pon.label,
    onuId,
    status,
    statusQuality,
    statusReason,
    profileId: profile.id,
    profileName: profile.name,
    profileVersion: profile.version,
    serviceVlan: 3000 + pon.number,
    rxOnuDbm: rxOnuM,
    rxOltDbm: rxOltM,
    txOnuDbm: txM,
    opticalLevel: status === "online" ? opticalLevel(rxOnu, rxOlt, profile.thresholds) : null,
    lastOpticalReadingAt: lastRead === null ? null : iso(lastRead),
    authorizedAt: iso(now - Math.round((5 + r() * 400) * 86400_000)),
  };
}

function serialOf(r: () => number): string {
  let hex = "";
  for (let i = 0; i < 8; i++) hex += "0123456789ABCDEF"[Math.floor(r() * 16)];
  return `DEMO${hex}`;
}

function finishedOp(
  s: DemoState,
  now: number,
  agoMin: number,
  kind: Operation["kind"],
  status: Operation["status"],
  onu: Onu,
  user: { name: string; role: Role },
): void {
  s.seq.op += 1;
  const start = now - agoMin * 60_000;
  const profile = onu.profileId && onu.profileName && onu.profileVersion ? { id: onu.profileId, name: onu.profileName, version: onu.profileVersion } : null;
  const plan = planFor(kind, onu, onu.serial, onu.model, onu.onuId);
  const stopAt = status === "succeeded" ? plan.length : kind === "provision" ? 2 : 1;
  const steps: OperationStep[] = plan.map((p, i) => ({
    index: i + 1,
    name: p.name,
    kind: p.kind,
    command: p.command,
    status: i < stopAt ? "ok" : i > stopAt ? "skipped" : status === "failed" ? "failed" : "indeterminate",
    startedAt: i <= stopAt ? iso(start + i * 1500) : null,
    finishedAt: i <= stopAt ? iso(start + (i + 1) * 1500) : null,
    detail:
      i < stopAt
        ? p.okDetail
        : i > stopAt
          ? "Não executada."
          : status === "failed"
            ? "A OLT respondeu com erro simulado; nenhuma alteração desta etapa foi aplicada."
            : "Sessão perdida após o envio; o resultado desta etapa não pôde ser comprovado.",
  }));
  const applied = plan.slice(0, stopAt).filter((p) => p.kind === "write").map((p) => p.name);
  s.operations.push({
    finalized: true,
    outcome: status === "succeeded" ? "success" : status === "failed" ? "failure" : "session_lost",
    plan,
    startAt: start,
    onSuccess: null,
    op: {
      id: `op_${pad(s.seq.op, 4)}`,
      kind,
      status,
      simulated: true,
      target: { ponId: onu.ponId, ponLabel: onu.ponLabel, onuId: onu.onuId, serial: onu.serial, model: onu.model },
      profile,
      requestedBy: user,
      idempotencyKey: `demo-${pad(s.seq.op, 4)}`,
      createdAt: iso(start - 4000),
      startedAt: iso(start),
      finishedAt: iso(start + (stopAt + 1) * 1500),
      preconditions: preconditionsFor(kind),
      steps,
      appliedChanges: applied,
      persistence: status === "succeeded" ? "confirmed" : "not_confirmed",
      checks: checksFor(kind, status),
      recovery: recoveryFor(kind, iso(start - 4000), onu, profile, s.profiles.find((p) => p.id === onu.profileId)?.vlan ?? null),
      summary: summaryFor(kind, status),
    },
  });
}

const PPPOE_NOTE = "O painel não testa PPPoE: confirme a sessão do assinante no concentrador.";
/** Serviço, ativação óptica e PPPoE são conferências independentes. */
export function checksFor(kind: Operation["kind"], status: Operation["status"]): OperationChecks {
  const na = { state: "not_applicable" as const, detail: "Não se aplica à remoção." };
  const waiting = { state: "not_checked" as const, detail: "Aguardando a execução." };
  const service =
    status === "succeeded"
      ? { state: "confirmed" as const, detail: kind === "provision" ? "Serviço configurado na OLT, conferido por leitura (simulado)." : "Vínculos removidos, conferido por leitura (simulado)." }
      : status === "failed" || status === "needs_review"
        ? { state: "not_confirmed" as const, detail: "A operação não chegou à conferência do serviço." }
        : waiting;
  if (kind === "deprovision") return { service, opticalActivation: na, pppoe: na };
  return {
    service,
    opticalActivation:
      status === "succeeded" ? { state: "confirmed", detail: "ONU respondeu à leitura óptica (simulado)." } : status === "queued" || status === "running" ? waiting : { state: "not_checked", detail: "Não verificada." },
    pppoe: { state: "not_checked", detail: PPPOE_NOTE },
  };
}

export function recoveryFor(kind: Operation["kind"], at: string, onu: Pick<Onu, "ponLabel" | "onuId" | "model" | "label">, profile: { id: string; name: string; version: number } | null, vlan: number | null): OperationRecovery | null {
  if (kind !== "deprovision") return null;
  return {
    recordedAt: at,
    profile,
    settings: [`Endereço: ${onu.ponLabel}, ONU-ID ${onu.onuId}, modelo ${onu.model}${onu.label ? `, identificação "${onu.label}"` : ""}`, vlan ? `Serviço do perfil: VLAN ${vlan}` : "Sem perfil associado no painel"],
  };
}

export function preconditionsFor(kind: Operation["kind"]): string[] {
  return kind === "provision"
    ? [
        "Descoberta presente na PON informada",
        "Perfil homologado e compatível com o modelo",
        "ONU-ID reservado sem conflito",
        "Modo de autenticação da PON: whitelist física",
      ]
    : [
        "ONU presente no inventário com o serial informado",
        "Serial confirmado pelo solicitante",
        "Estado anterior registrado para recuperação",
        "Modo de autenticação da PON: whitelist física",
      ];
}

export function summaryFor(kind: Operation["kind"], status: Operation["status"]): string {
  const what = kind === "provision" ? "Provisionamento" : "Desprovisionamento";
  if (status === "succeeded")
    return `${what} simulado concluído: vínculos conferidos por leitura e persistência confirmada.`;
  if (status === "failed")
    return `${what} simulado interrompido por erro. Confira as alterações já aplicadas antes de repetir.`;
  return "Requer revisão: a sessão caiu depois do envio de um comando e o estado não pôde ser comprovado. Reconcilie por leitura antes de qualquer nova tentativa.";
}

export function planFor(
  kind: Operation["kind"],
  pon: { ponLabel: string } | { label: string },
  serial: string,
  model: string,
  onuId: number,
): (PlannedStep & { okDetail: string })[] {
  const label = "ponLabel" in pon ? pon.ponLabel : pon.label;
  const [, slot = "1", port = "1"] = label.split("/");
  if (kind === "provision")
    return [
      {
        name: "Reler a OLT e validar alvo, modo de autenticação e vaga",
        kind: "read",
        command: `show whitelist phy-id ${label}`,
        okDetail: `Alvo confere; ONU-ID ${onuId} livre; whitelist física confirmada.`,
      },
      {
        name: "Autorizar a ONU na whitelist física",
        kind: "write",
        command: `whitelist add phy-id ${serial} type ${model} slot ${slot} pon ${port} onuid ${onuId}`,
        okDetail: "Entrada criada.",
      },
      {
        name: "Aplicar o serviço do perfil",
        kind: "write",
        command: "(sequência de serviço do perfil — a homologar)",
        okDetail: "Serviço aplicado conforme o perfil.",
      },
      {
        name: "Confirmar por leitura o vínculo do serial e o serviço",
        kind: "verify",
        command: `show whitelist phy-id ${label}`,
        okDetail: "Serial vinculado e serviço igual ao perfil.",
      },
      {
        name: "Verificar a persistência da configuração",
        kind: "verify",
        command: "(procedimento de persistência — a homologar)",
        okDetail: "Persistência confirmada.",
      },
    ];
  return [
    {
      name: "Registrar o estado para recuperação e reler o alvo",
      kind: "read",
      command: `show whitelist phy-id ${label}`,
      okDetail: "Estado anterior registrado; alvo confere.",
    },
    {
      name: "Retirar o serviço da ONU",
      kind: "write",
      command: "(sequência de retirada do serviço — a homologar)",
      okDetail: "Serviço removido.",
    },
    {
      name: "Remover a entrada da whitelist física",
      kind: "write",
      command: `no whitelist phy-id ${slot} ${port} ${serial}`,
      okDetail: "Entrada removida.",
    },
    {
      name: "Confirmar por leitura a ausência dos vínculos",
      kind: "verify",
      command: `show whitelist phy-id ${label}`,
      okDetail: "Nenhum vínculo restante.",
    },
    {
      name: "Verificar a persistência da configuração",
      kind: "verify",
      command: "(procedimento de persistência — a homologar)",
      okDetail: "Persistência confirmada.",
    },
  ];
}

export function buildDemoState(now: number = Date.now()): DemoState {
  const r = rng(20261216);
  const profiles = buildProfiles(now);
  const s: DemoState = {
    createdAt: now,
    pons: [],
    onus: [],
    optics: new Map(),
    discoveries: [],
    alarms: [],
    profiles,
    vlans: [],
    users: [
      { id: "usr_admin", username: "admin.demo", role: "admin", active: true, createdAt: iso(now - 90 * 86400_000), lastSeenAt: iso(now - 120_000) },
      { id: "usr_operator", username: "operador.demo", role: "operator", active: true, createdAt: iso(now - 60 * 86400_000), lastSeenAt: iso(now - 3 * 3600_000) },
      { id: "usr_viewer", username: "visualizador.demo", role: "viewer", active: true, createdAt: iso(now - 30 * 86400_000), lastSeenAt: iso(now - 2 * 86400_000) },
      { id: "usr_campo", username: "tecnico.campo", role: "operator", active: false, createdAt: iso(now - 10 * 86400_000), lastSeenAt: null },
    ],
    operations: [],
    previews: new Map(),
    idempotency: new Map(),
    lastRefresh: new Map(),
    role: "admin",
    nextOutcome: "success",
    seq: { onu: 0, op: 0, preview: 0 },
  };
  const bridge = profiles[0] as Profile;
  const router = profiles[1] as Profile;

  for (let n = 1; n <= 16; n++) {
    const pon: DemoPon = {
      id: `pon_${pad(n, 2)}`,
      number: n,
      label: `1/1/${n}`,
      name: `PON ${n}`,
      authMode: "Whitelist física (PHY-ID)",
      staleSince: n === 12 ? now - 47 * 60_000 : null,
      moduleTx: round1(3 + r() * 2.5),
    };
    s.pons.push(pon);
    // Uma VLAN por porta PON; a coringa (sem PON) é acrescentada depois do laço.
    s.vlans.push({ id: `vln_${pad(n, 2)}`, vlan: 3000 + n, description: `Clientes da PON ${n}`, ponId: pon.id, ponLabel: pon.label });
    // PON 16 é uma porta verificada e vazia: zero real, não falha de coleta.
    const count = n === 16 ? 0 : 16 + Math.floor(r() * 30);
    for (let i = 1; i <= count; i++) {
      const roll = r();
      const status: OnuStatus = roll < 0.88 ? "online" : roll < 0.97 ? "offline" : "unknown";
      const model = pick(MODELS, r());
      const profile = BRIDGE_MODELS.includes(model) ? bridge : router;
      s.onus.push(makeOnu(s, pon, i, serialOf(r), model, status, profile, now, r));
    }
  }

  const disc: [number, string][] = [
    [2, "ONU-B1"],
    [5, "ONT-R4"],
    [5, "ONU-B2"],
    [9, "ONT-R4W"],
    [14, "ONU-X9"],
  ];
  disc.forEach(([n, model], i) => {
    const pon = s.pons[n - 1] as DemoPon;
    const first = now - Math.round((0.3 + r() * 30) * 3600_000);
    s.discoveries.push({
      id: `dsc_${pad(i + 1, 2)}`,
      serial: serialOf(r),
      model,
      ponId: pon.id,
      ponLabel: pon.label,
      firstSeenAt: iso(first),
      lastSeenAt: iso(now - 45_000),
      compatibleProfileIds: profiles.filter((p) => p.models.includes(model)).map((p) => p.id),
    });
  });

  // Alarmes: só tipos com evidência correspondente na fonte (aqui, sintética).
  let seq = 0;
  const add = (a: Omit<Alarm, "id">) => {
    seq += 1;
    s.alarms.push({ id: `alm_${pad(seq, 3)}`, ...a });
  };
  const offline = s.onus.filter((o) => o.status === "offline" && o.statusQuality === "available");
  offline.slice(0, 14).forEach((o, i) => {
    const since = s.optics.get(o.id)?.offlineSince ?? now;
    const gasp = i % 3 === 0;
    const acked = i % 4 === 1;
    add({
      severity: gasp ? "minor" : "major",
      source: gasp ? "Trap SNMP (sintético)" : "Syslog (sintético)",
      scope: "onu",
      scopeLabel: `ONU ${o.ponLabel}:${o.onuId} · ${o.serial}`,
      entityId: o.id,
      type: gasp ? "DYING_GASP" : "LOS",
      typeLabel: gasp ? "Dying gasp" : "LOS — perda de sinal",
      evidence: gasp
        ? "Evento de falta de energia reportado pela ONU antes da queda."
        : "Evento de perda de sinal óptico para a ONU.",
      openedAt: iso(since),
      lastOccurrenceAt: iso(since + (i % 2) * 90_000),
      occurrences: 1 + (i % 2),
      acknowledgedAt: acked ? iso(since + 20 * 60_000) : null,
      acknowledgedBy: acked ? "operador.demo" : null,
      clearedAt: null,
    });
  });
  s.onus
    .filter((o) => o.opticalLevel === "critical")
    .slice(0, 5)
    .forEach((o) => {
      add({
        severity: "critical",
        source: "Limite óptico do painel",
        scope: "onu",
        scopeLabel: `ONU ${o.ponLabel}:${o.onuId} · ${o.serial}`,
        entityId: o.id,
        type: "RX_LOW",
        typeLabel: "Potência RX abaixo do limite",
        evidence: `Leitura óptica abaixo do limite crítico do perfil ${o.profileName} v${o.profileVersion}.`,
        openedAt: iso(now - 5 * 3600_000),
        lastOccurrenceAt: iso(now - 12 * 60_000),
        occurrences: 18,
        acknowledgedAt: null,
        acknowledgedBy: null,
        clearedAt: null,
      });
    });
  add({
    severity: "major",
    source: "Coletor do painel",
    scope: "pon",
    scopeLabel: "PON 1/1/12",
    entityId: "pon_12",
    type: "COLLECTION_FAILED",
    typeLabel: "Coleta sem resposta",
    evidence: "Três tentativas consecutivas sem resposta; o inventário anterior foi preservado.",
    openedAt: iso(now - 47 * 60_000),
    lastOccurrenceAt: iso(now - 2 * 60_000),
    occurrences: 23,
    acknowledgedAt: null,
    acknowledgedBy: null,
    clearedAt: null,
  });
  add({
    severity: "critical",
    source: "Trap SNMP linkDown/linkUp (sintético)",
    scope: "olt",
    scopeLabel: "Uplink GE 1",
    entityId: "upl_ge1",
    type: "UPLINK_DOWN",
    typeLabel: "Uplink down",
    evidence: "linkDown seguido de linkUp para o mesmo ifIndex.",
    openedAt: iso(now - 50 * 3600_000),
    lastOccurrenceAt: iso(now - 50 * 3600_000),
    occurrences: 1,
    acknowledgedAt: iso(now - 50 * 3600_000 + 120_000),
    acknowledgedBy: "admin.demo",
    clearedAt: iso(now - 50 * 3600_000 + 4 * 60_000),
  });
  const back = s.onus.filter((o) => o.status === "online").slice(3, 7);
  back.forEach((o, i) => {
    const opened = now - (8 + i * 9) * 3600_000;
    add({
      severity: "major",
      source: "Syslog (sintético)",
      scope: "onu",
      scopeLabel: `ONU ${o.ponLabel}:${o.onuId} · ${o.serial}`,
      entityId: o.id,
      type: "LOS",
      typeLabel: "LOS — perda de sinal",
      evidence: "Perda de sinal seguida de recuperação confirmada pela mesma fonte.",
      openedAt: iso(opened),
      lastOccurrenceAt: iso(opened),
      occurrences: 1,
      acknowledgedAt: null,
      acknowledgedBy: null,
      clearedAt: iso(opened + (6 + i * 11) * 60_000),
    });
  });
  s.alarms.sort((a, b) => b.lastOccurrenceAt.localeCompare(a.lastOccurrenceAt));

  // Histórico de operações já encerradas.
  const sample = s.onus.filter((o) => o.status === "online");
  const admin = { name: "admin.demo", role: "admin" as const };
  const oper = { name: "operador.demo", role: "operator" as const };
  finishedOp(s, now, 26 * 60, "provision", "succeeded", sample[10] as Onu, oper);
  finishedOp(s, now, 19 * 60, "provision", "failed", sample[40] as Onu, oper);
  finishedOp(s, now, 9 * 60, "deprovision", "succeeded", sample[75] as Onu, admin);
  finishedOp(s, now, 5 * 60, "provision", "needs_review", sample[120] as Onu, oper);
  finishedOp(s, now, 95, "provision", "succeeded", sample[200] as Onu, admin);
  s.vlans.push({ id: "vln_17", vlan: 1001, description: "Equipamento novo ou resetado", ponId: null, ponLabel: null });
  return s;
}
