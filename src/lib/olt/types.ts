/**
 * Contrato da API local do GTech OLT Manager (/api/v1).
 * Os mesmos tipos valem para o adaptador de demonstração e para o modo real.
 * Timestamps são ISO-8601 em UTC; a apresentação usa America/Sao_Paulo.
 */

/** Estado de qualidade de uma leitura. */
export type Quality = "available" | "stale" | "unavailable" | "unsupported";

/**
 * Leitura com qualidade. Sem leitura válida, `value` é null e `reason` explica;
 * perda de coleta nunca vira 0. Em "stale", `value` mantém o último dado válido.
 */
export interface Metric<T> {
  value: T | null;
  quality: Quality;
  reason: string | null;
  lastValidAt: string | null;
  source: string | null;
}

export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}

export interface ApiErrorBody {
  error: { code: string; message: string };
}

export interface DateRange {
  from: string;
  to: string;
}

// ---- Sessão ----
export type Role = "viewer" | "operator" | "admin";

export interface Session {
  user: { id: string; name: string; role: Role };
  csrfToken: string | null;
  expiresAt: string;
}

// ---- Usuários do painel ----
/** Conta local do painel. A senha nunca volta em resposta alguma. */
export interface UserAccount {
  id: string;
  username: string;
  role: Role;
  active: boolean;
  createdAt: string;
  /** Último uso de uma sessão; null se nunca entrou. */
  lastSeenAt: string | null;
}
export interface UserCreateInput {
  username: string;
  role: Role;
  password: string;
}
/** Só os campos enviados mudam. `password` redefine a senha e encerra as sessões da conta. */
export interface UserUpdateInput {
  role?: Role;
  active?: boolean;
  password?: string;
}
export const ROLES: readonly Role[] = ["viewer", "operator", "admin"];
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;
export function usernameProblem(value: unknown): string | null {
  if (typeof value !== "string" || !/^[a-z0-9._-]{3,32}$/.test(value)) return "O usuário deve ter de 3 a 32 caracteres: letras minúsculas, números e . _ -";
  return null;
}
export function passwordProblem(value: unknown): string | null {
  if (typeof value !== "string" || value.length < PASSWORD_MIN_LENGTH) return `A senha precisa ter ao menos ${PASSWORD_MIN_LENGTH} caracteres.`;
  if (value.length > PASSWORD_MAX_LENGTH) return `A senha pode ter no máximo ${PASSWORD_MAX_LENGTH} caracteres.`;
  return null;
}
/**
 * Um administrador não altera a própria conta por aqui: assim sempre resta ao menos um
 * administrador ativo. A própria senha é trocada informando a senha atual.
 */
export function userChangeProblem(actorId: string, targetId: string, change: UserUpdateInput): string | null {
  if (change.role === undefined && change.active === undefined && change.password === undefined) return "Nenhuma alteração informada.";
  if (change.role !== undefined && !ROLES.includes(change.role)) return "Perfil de acesso inválido.";
  if (change.password !== undefined) {
    const p = passwordProblem(change.password);
    if (p) return p;
  }
  if (actorId !== targetId) return null;
  if (change.password !== undefined) return "Para trocar a própria senha use “Alterar minha senha”.";
  return "Você não pode mudar o próprio perfil nem desativar a própria conta.";
}

// ---- Dashboard / PON ----
export interface InventoryCounts {
  authorized: number;
  online: number;
  offline: number;
  unknown: number;
}

export interface Dashboard {
  olt: { id: string; name: string; model: string; firmware: string };
  reachable: Metric<boolean>;
  inventory: Metric<InventoryCounts>;
  /** Separação online/offline: "unsupported" enquanto o estado das ONUs não tem fonte validada. */
  onuState: { quality: Quality; reason: string | null };
  pendingDiscoveries: Metric<number>;
  cpu: Metric<number> & { scope: string };
  agentUptimeSeconds: Metric<number>;
  systemUptimeSeconds: Metric<number>;
  lastCollectionAt: string | null;
}

export interface PonPort {
  id: string;
  number: number;
  /** Identificação física frame/slot/pon. */
  label: string;
  name: string;
  authMode: string;
  counts: Metric<InventoryCounts>;
  pendingDiscoveries: number;
  /** TX do módulo óptico da PON — não confundir com RX da OLT por ONU. */
  moduleTxDbm: Metric<number>;
}

// ---- ONUs ----
export type OnuStatus = "online" | "offline" | "unknown";
export type OpticalLevel = "ok" | "warning" | "critical";

export interface Onu {
  id: string;
  serial: string;
  model: string;
  label: string;
  ponId: string;
  ponLabel: string;
  onuId: number;
  status: OnuStatus;
  statusQuality: Quality;
  statusReason: string | null;
  /** null quando a ONU foi inventariada sem perfil associado no painel. */
  profileId: string | null;
  profileName: string | null;
  profileVersion: number | null;
  /** VLAN aplicada no provisionamento pelo painel; null quando não foi registrada (vale a do perfil). */
  serviceVlan: number | null;
  /** RX medido na ONU (sinal de descida). */
  rxOnuDbm: Metric<number>;
  /** RX medido na OLT para esta ONU (sinal de subida). */
  rxOltDbm: Metric<number>;
  /** TX da ONU, quando a fonte informa. */
  txOnuDbm: Metric<number>;
  opticalLevel: OpticalLevel | null;
  lastOpticalReadingAt: string | null;
  authorizedAt: string;
}

export interface OnuQuery {
  ponId?: string;
  status?: OnuStatus;
  serial?: string;
  page?: number;
  pageSize?: number;
}

export interface OnuEvent {
  id: string;
  at: string;
  kind: "status" | "optical" | "operation" | "inventory";
  message: string;
  source: string;
}

export interface OpticalThresholds {
  rxOnuWarnDbm: number;
  rxOnuCritDbm: number;
  rxOltWarnDbm: number;
  rxOltCritDbm: number;
}

/**
 * Tipo de serviço que o perfil aplica:
 *  - bridge: VLAN na porta LAN da ONU (PPPoE no roteador do cliente);
 *  - veip: ONT roteador de outro fabricante; a OLT só entrega a VLAN, PPPoE e Wi-Fi ficam na ONT;
 *  - router: ONT roteador Fiberhome, com PPPoE e Wi-Fi configurados pela OLT.
 */
export type ServiceType = "bridge" | "veip" | "router";

/**
 * Rádio Wi-Fi da ONT nos perfis "router": escolhe a sequência de Wi-Fi que a OLT aceita.
 *  - dual_wifi6: 2,4 e 5 GHz, padrão Wi-Fi 6 (ax);
 *  - dual_wifi5: 2,4 e 5 GHz, padrão Wi-Fi 5 (sem ax);
 *  - single_2g: banda única, só 2,4 GHz (a OLT recusa o 5 GHz neste tipo de ONT).
 */
// manual: preserva o Wi-Fi pré-configurado, aplica apenas a WAN.
export type WifiRadio = "dual_wifi6" | "dual_wifi5" | "single_2g" | "manual";
export const WIFI_RADIOS = ["dual_wifi6", "dual_wifi5", "single_2g", "manual"] as const satisfies readonly WifiRadio[];
/** Perfil "router" criado antes de existir a escolha do rádio. */
export const DEFAULT_WIFI_RADIO: WifiRadio = "dual_wifi6";
export const WIFI_RADIO_LABEL: Record<WifiRadio, string> = {
  dual_wifi6: "Wi-Fi 6 em 2,4 e 5 GHz",
  dual_wifi5: "Wi-Fi 5 em 2,4 e 5 GHz",
  single_2g: "Wi-Fi só em 2,4 GHz (banda única)",
  manual: "Somente PPPoE — Wi-Fi manual na ONT",
};
/** Rádio em vigor num perfil: só existe nos perfis "router". */
export function wifiRadioOf(type: ServiceType, radio: WifiRadio | null | undefined): WifiRadio | null {
  return type === "router" ? (radio ?? DEFAULT_WIFI_RADIO) : null;
}
/** Nome do tipo de serviço do perfil, com o rádio Wi-Fi nos perfis "router". */
export function profileServiceLabel(p: { serviceType: ServiceType; wifiRadio?: WifiRadio | null }): string {
  const radio = wifiRadioOf(p.serviceType, p.wifiRadio);
  return radio ? `${SERVICE_TYPE_LABEL[p.serviceType]} · ${WIFI_RADIO_LABEL[radio]}` : SERVICE_TYPE_LABEL[p.serviceType];
}

/** Formato de um tipo de ONU na CLI da OLT (ex.: 5506-SFU, HG6145E). */
export const ONU_TYPE_PATTERN = "^[\\w.-]{1,32}$";
/**
 * Tipo usado para autorizar a ONU na OLT: o que o perfil fixar ou, sem isso, o que a OLT informou
 * na descoberta. Existe porque a OLT pode sugerir um tipo que não libera tudo o que a ONT tem
 * (a HG6145D aparece como 5506-SFU, tipo que recusa o Wi-Fi de 5 GHz).
 */
export function authorizeType(discoveredModel: string, profileOnuType: string | null | undefined): string {
  return profileOnuType ? profileOnuType : discoveredModel;
}

/** Acesso do cliente exigido pelos perfis "router". Enviado só na confirmação; nunca é devolvido. */
export interface DiscoveryRefreshResult {
  status: "completed" | "failed" | "queued";
  queuedAt: string;
  completedAt: string | null;
  reason: string | null;
}

export interface CustomerAccess {
  pppoeUser: string;
  pppoePassword: string;
  wifiSsid: string;
  /** Nome independente do 5 GHz; exigido nos perfis dual band. */
  wifiSsid5g?: string;
  wifiPassword: string;
}
/** Formato aceito em cada campo: sem espaços nem caracteres que a CLI da OLT interpreta. */
export const CUSTOMER_ACCESS_PATTERNS = {
  pppoeUser: "^[A-Za-z0-9._@-]{1,64}$",
  pppoePassword: "^[A-Za-z0-9._@+=%:*$-]{1,64}$",
  wifiSsid: "^[A-Za-z0-9._-]{1,32}$",
  wifiSsid5g: "^[A-Za-z0-9._-]{1,32}$",
  wifiPassword: "^[A-Za-z0-9._@+=%:*$-]{8,63}$",
} as const satisfies Record<keyof CustomerAccess, string>;
export const CUSTOMER_ACCESS_LABELS = {
  pppoeUser: "Usuário PPPoE",
  pppoePassword: "Senha PPPoE",
  wifiSsid: "Nome da rede Wi-Fi 2,4 GHz",
  wifiSsid5g: "Nome da rede Wi-Fi 5 GHz",
  wifiPassword: "Senha do Wi-Fi",
} as const satisfies Record<keyof CustomerAccess, string>;
export const CUSTOMER_ACCESS_HINTS = {
  pppoeUser: "Até 64 caracteres: letras, números e . _ @ -",
  pppoePassword: "Até 64 caracteres, sem espaços: letras, números e . _ @ + = % : * $ -",
  wifiSsid: "Até 32 caracteres, sem espaços: letras, números e . _ -",
  wifiSsid5g: "Até 32 caracteres, sem espaços: letras, números e . _ -",
  wifiPassword: "De 8 a 63 caracteres, sem espaços: letras, números e . _ @ + = % : * $ -",
} as const satisfies Record<keyof CustomerAccess, string>;

/** Primeiro problema no acesso do cliente, ou null quando os campos exigidos pelo rádio são aceitos. */
export function customerAccessProblem(c: Partial<Record<keyof CustomerAccess, unknown>> | null | undefined, radio?: WifiRadio | null): string | null {
  for (const key of Object.keys(CUSTOMER_ACCESS_PATTERNS) as (keyof CustomerAccess)[]) {
    if (radio === "manual" && key.startsWith("wifi")) continue;
    if (key === "wifiSsid5g" && (radio === "single_2g" || (radio === undefined && c?.wifiSsid5g === undefined))) continue;
    const v = c?.[key];
    if (typeof v !== "string" || !new RegExp(CUSTOMER_ACCESS_PATTERNS[key]).test(v)) return `${CUSTOMER_ACCESS_LABELS[key]} inválido. ${CUSTOMER_ACCESS_HINTS[key]}.`;
  }
  return null;
}

export const SERVICE_TYPE_LABEL: Record<ServiceType, string> = {
  bridge: "ONU bridge",
  veip: "ONT de outro fabricante (VLAN na VEIP)",
  router: "ONT Fiberhome (PPPoE e Wi-Fi pela OLT)",
};
/** O que o tipo de serviço aplica na OLT, para a prévia. */
export function serviceSummary(type: ServiceType, vlan: number, lanPort: number, wifiRadio?: WifiRadio | null): string {
  if (type === "veip") return `VLAN ${vlan} entregue à ONT (VEIP); PPPoE e Wi-Fi são configurados na própria ONT, com a WAN marcada na mesma VLAN ${vlan}`;
  if (type === "router" && wifiRadio === "manual") return `PPPoE na VLAN ${vlan} e IPv4/IPv6 pela OLT; Wi-Fi e acesso remoto configurados manualmente na ONT`;
  if (type === "router") return `PPPoE na VLAN ${vlan} e ${WIFI_RADIO_LABEL[wifiRadio ?? DEFAULT_WIFI_RADIO]} configurados pela OLT`;
  return `VLAN ${vlan} sem tag na porta LAN ${lanPort} (PPPoE no roteador do cliente)`;
}

// ---- VLANs de serviço ----
/**
 * VLAN de serviço cadastrada no painel. Cada uma pertence a uma porta PON ou, com `ponId` null,
 * é coringa: vale em qualquer PON (equipamento novo ou resetado). Cadastro local, sem escrita na OLT.
 */
export interface ServiceVlan {
  id: string;
  vlan: number;
  description: string;
  ponId: string | null;
  ponLabel: string | null;
}
export interface ServiceVlanInput {
  vlan: number;
  description: string;
  /** null = coringa. */
  ponId: string | null;
}
/** Primeiro problema no cadastro de uma VLAN, ou null. */
export function serviceVlanProblem(input: Partial<Record<keyof ServiceVlanInput, unknown>> | null | undefined, radio?: WifiRadio | null): string | null {
  const v = input?.vlan;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 4094) return "Informe uma VLAN entre 1 e 4094.";
  const d = input?.description;
  if (typeof d !== "string" || d.trim().length > 80 || /[\x00-\x1f\x7f]/.test(d)) return "A descrição deve ter uma linha de até 80 caracteres.";
  if (input?.ponId !== null && typeof input?.ponId !== "string") return "Escolha a porta PON ou marque a VLAN como coringa.";
  return null;
}
type VlanRef = Pick<ServiceVlan, "vlan" | "ponId">;
/** VLANs que um provisionamento na PON pode usar: primeiro as da própria PON, depois as coringas. */
export function vlanChoicesFor<T extends VlanRef>(vlans: readonly T[], ponId: string): T[] {
  const byVlan = (a: T, b: T) => a.vlan - b.vlan;
  return [...vlans.filter((v) => v.ponId === ponId).sort(byVlan), ...vlans.filter((v) => v.ponId === null).sort(byVlan)];
}
/**
 * VLAN de um provisionamento. Sem pedido, vale a da PON; PON sem VLAN cadastrada usa a do perfil.
 * Um pedido só é aceito se a VLAN for da própria PON ou coringa — nunca a de outra PON.
 */
export function resolveServiceVlan(vlans: readonly VlanRef[], ponId: string, profileVlan: number, requested?: number | null): { vlan: number; problem: null } | { vlan: null; problem: string } {
  const choices = vlanChoicesFor(vlans, ponId);
  const own = choices.filter((v) => v.ponId === ponId);
  if (requested === undefined || requested === null) return { vlan: own[0]?.vlan ?? profileVlan, problem: null };
  if (choices.some((v) => v.vlan === requested) || (own.length === 0 && requested === profileVlan)) return { vlan: requested, problem: null };
  const other = vlans.find((v) => v.vlan === requested);
  return { vlan: null, problem: other ? `A VLAN ${requested} está cadastrada para outra porta PON.` : `A VLAN ${requested} não está cadastrada para esta PON nem como coringa.` };
}

export interface Profile {
  id: string;
  name: string;
  version: number;
  models: string[];
  serviceType: ServiceType;
  /** Rádio Wi-Fi da ONT; null fora dos perfis "router". */
  wifiRadio: WifiRadio | null;
  /** Tipo com que a ONU é autorizada na OLT; null = o tipo que a OLT informou na descoberta. */
  onuType: string | null;
  authMode: string;
  vlanMode: string;
  vlan: number;
  lanPort: number;
  lineProfile: string | null;
  homologation: "approved" | "pending";
  homologationNote: string;
  thresholds: OpticalThresholds;
  versions: { version: number; at: string; note: string }[];
}

export interface OnuDetail extends Onu {
  events: OnuEvent[];
  addressHistory: { ponLabel: string; onuId: number; from: string; to: string | null }[];
  profile: Profile | null;
  /** Limites em vigor: os do perfil ou, sem perfil, os padrões do servidor. */
  thresholds: OpticalThresholds;
}

export interface OpticsPoint {
  t: string;
  rxOnuDbm: number | null;
  rxOltDbm: number | null;
  txOnuDbm: number | null;
}

export interface OpticsHistory {
  onuId: string;
  from: string;
  to: string;
  stepSeconds: number;
  thresholds: OpticalThresholds;
  points: OpticsPoint[];
}

export interface OpticsRefreshResult {
  status: "completed" | "failed";
  queuedAt: string;
  completedAt: string;
  queueWaitMs: number;
  reason: string | null;
  onu: Onu;
}

export interface Discovery {
  id: string;
  serial: string;
  model: string;
  ponId: string;
  ponLabel: string;
  firstSeenAt: string;
  lastSeenAt: string;
  compatibleProfileIds: string[];
}

// ---- Alarmes ----
export type AlarmSeverity = "critical" | "major" | "minor" | "warning";
export type AlarmScope = "olt" | "pon" | "onu";

export interface Alarm {
  id: string;
  severity: AlarmSeverity;
  /** Fonte que forneceu a evidência (trap, syslog, reconciliação, painel). */
  source: string;
  scope: AlarmScope;
  scopeLabel: string;
  entityId: string | null;
  type: string;
  typeLabel: string;
  evidence: string;
  openedAt: string;
  lastOccurrenceAt: string;
  occurrences: number;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  clearedAt: string | null;
}

export interface AlarmQuery {
  state?: "active" | "cleared";
  severity?: AlarmSeverity;
  scope?: AlarmScope;
  page?: number;
  pageSize?: number;
}

// ---- Uplink ----
export interface Uplink {
  id: string;
  name: string;
  physicalPort: string;
  ifIndex: number;
  ifDescr: string;
  /** null quando a velocidade não é conhecida: não há cálculo de utilização. */
  speedBps: number | null;
  operStatus: Metric<"up" | "down">;
}

export interface TrafficPoint {
  t: string;
  rxBps: number | null;
  txBps: number | null;
  /** Motivo da lacuna (amostra inicial, reinício de contador, descontinuidade...). */
  gapReason: string | null;
}

export interface TrafficHistory {
  uplinkId: string;
  from: string;
  to: string;
  stepSeconds: number;
  speedBps: number | null;
  source: string;
  points: TrafficPoint[];
}

// ---- Operações ----
export type OperationKind = "provision" | "deprovision";
export type OperationStatus = "queued" | "running" | "succeeded" | "failed" | "needs_review";
export type StepStatus = "pending" | "running" | "ok" | "failed" | "skipped" | "indeterminate";

export interface OperationTarget {
  /** Identificação local informada na confirmação, nunca enviada à OLT. */
  label?: string;
  ponId: string;
  ponLabel: string;
  onuId: number;
  serial: string;
  model: string;
}

export interface PlannedStep {
  name: string;
  kind: "read" | "write" | "verify";
  /** No modo real os comandos ficam no servidor local: null até a etapa ser executada. */
  command: string | null;
}

export interface OperationPreviewRequest {
  kind: OperationKind;
  /** provision */
  discoveryId?: string;
  profileId?: string;
  /** provision: VLAN escolhida entre as da PON e as coringas; sem ela vale a VLAN da PON. */
  vlan?: number;
  /** deprovision */
  onuId?: string;
}

export interface OperationPreview {
  /** Vincula a confirmação a alvo, perfil/versão e validade. */
  previewToken: string;
  expiresAt: string;
  kind: OperationKind;
  target: OperationTarget;
  profile: { id: string; name: string; version: number } | null;
  /** VLAN do serviço: a da PON (ou coringa) escolhida no provisionamento, ou a do perfil; null sem perfil associado. */
  vlan: number | null;
  services: string[];
  effect: string;
  steps: PlannedStep[];
  warnings: string[];
  requiresSerialConfirmation: boolean;
  /** true quando o perfil é "router": a confirmação precisa trazer o acesso do cliente. */
  requiresCustomerAccess: boolean;
  /** Preenchido quando a operação não pode ser confirmada. */
  blockedReason: string | null;
}

/** Identificação local: texto livre, sem controles, até 200 caracteres. */
export function onuLabelProblem(value: unknown): string | null {
  if (typeof value !== "string") return "Informe a identificação em texto.";
  if (value.trim().length > 200) return "A identificação deve ter no máximo 200 caracteres.";
  if (/[\x00-\x1f\x7f]/.test(value)) return "A identificação deve estar em uma única linha, sem caracteres de controle.";
  return null;
}

export interface OperationCreateRequest {
  /** Nome do cliente/descrição local, opcional e apenas no provisionamento. */
  label?: string;
  previewToken: string;
  confirmSerial?: string;
  /** Obrigatório quando a prévia traz requiresCustomerAccess; recusado nos outros casos. */
  customer?: CustomerAccess;
}

export interface OperationStep extends PlannedStep {
  index: number;
  status: StepStatus;
  startedAt: string | null;
  finishedAt: string | null;
  detail: string | null;
}

/** Resultado de uma conferência feita ao fim da operação. */
export type CheckState = "confirmed" | "not_confirmed" | "not_checked" | "not_applicable";
export interface OperationCheck {
  state: CheckState;
  detail: string | null;
}
/** Serviço configurado, ativação óptica e teste PPPoE são conferências independentes. */
export interface OperationChecks {
  service: OperationCheck;
  opticalActivation: OperationCheck;
  pppoe: OperationCheck;
}
/** O que havia antes de um desprovisionamento, guardado para refazer o serviço. */
export interface OperationRecovery {
  recordedAt: string;
  profile: { id: string; name: string; version: number } | null;
  settings: string[];
}

export interface Operation {
  id: string;
  kind: OperationKind;
  status: OperationStatus;
  /** true quando nenhum comando foi enviado à OLT (modo demonstração). */
  simulated: boolean;
  target: OperationTarget;
  profile: { id: string; name: string; version: number } | null;
  requestedBy: { name: string; role: Role };
  idempotencyKey: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  preconditions: string[];
  steps: OperationStep[];
  appliedChanges: string[];
  persistence: "pending" | "confirmed" | "not_confirmed" | "not_applicable";
  checks: OperationChecks;
  recovery: OperationRecovery | null;
  summary: string | null;
}

export interface OperationQuery {
  search?: string;
  kind?: OperationKind;
  status?: OperationStatus;
  page?: number;
  pageSize?: number;
}

// ---- Configuração ----
export interface Capability {
  id: string;
  label: string;
  kind: "read" | "write";
  state: "verified" | "simulated" | "unverified" | "disabled";
  source: string | null;
  /** Razão quando a operação está indisponível. */
  reason: string | null;
}

export interface Collector {
  id: string;
  label: string;
  source: string;
  intervalSeconds: number;
  lastSuccessAt: string | null;
  delaySeconds: number | null;
  health: "ok" | "degraded" | "failing" | "disabled";
  detail: string | null;
}

export interface SystemInfo {
  mode: "demo" | "real";
  writeMode: "read_only" | "simulated" | "enabled";
  olt: {
    name: string;
    model: string;
    firmwareReported: string;
    hardwareRevision: string | null;
    cards: string[];
  };
  capabilities: Capability[];
  collectors: Collector[];
  profiles: Profile[];
  retention: { rawDays: number; aggregateDays: number };
}

/** Cenários de resultado simulado — existem apenas no modo demonstração. */
export type DemoOutcome = "success" | "failure" | "session_lost";
