import type {
  Alarm,
  AlarmQuery,
  Dashboard,
  DateRange,
  DemoOutcome,
  Discovery,
  Onu,
  OnuDetail,
  OnuQuery,
  Operation,
  OperationCreateRequest,
  OperationPreview,
  OperationPreviewRequest,
  OperationQuery,
  OpticsHistory,
  OpticsRefreshResult,
  Page,
  PonPort,
  ServiceVlan,
  ServiceVlanInput,
  Session,
  SystemInfo,
  TrafficHistory,
  Uplink,
  UserAccount,
  UserCreateInput,
  UserUpdateInput,
} from "./types";

export { ApiError } from "./errors";

/** Uma implementação por modo: demonstração (dados sintéticos) e real (/api/v1). */
export interface OltApi {
  readonly mode: "demo" | "real";
  getSession(): Promise<Session>;
  createSession(input: { username: string; password: string }): Promise<Session>;
  deleteSession(): Promise<void>;
  getDashboard(): Promise<Dashboard>;
  getPons(): Promise<PonPort[]>;
  getOnus(query: OnuQuery): Promise<Page<Onu>>;
  getOnu(id: string): Promise<OnuDetail>;
  updateOnuLabel(id: string, label: string): Promise<{ label: string }>;
  getOnuOptics(id: string, range: DateRange): Promise<OpticsHistory>;
  refreshOnuOptics(id: string): Promise<OpticsRefreshResult>;
  getDiscoveries(): Promise<Discovery[]>;
  refreshDiscoveries(): Promise<import("./types").DiscoveryRefreshResult>;
  getAlarms(query: AlarmQuery): Promise<Page<Alarm>>;
  acknowledgeAlarm(id: string): Promise<Alarm>;
  getUplinks(): Promise<Uplink[]>;
  getUplinkTraffic(id: string, range: DateRange): Promise<TrafficHistory>;
  previewOperation(req: OperationPreviewRequest): Promise<OperationPreview>;
  createOperation(req: OperationCreateRequest, idempotencyKey: string): Promise<Operation>;
  getOperations(query: OperationQuery): Promise<Page<Operation>>;
  getOperation(id: string): Promise<Operation>;
  getSystem(): Promise<SystemInfo>;
  /** Cadastro local de VLANs por porta PON; não escreve na OLT. */
  getVlans(): Promise<ServiceVlan[]>;
  createVlan(input: ServiceVlanInput): Promise<ServiceVlan>;
  deleteVlan(id: string): Promise<void>;
  /** Contas do painel: só o administrador consulta e altera. */
  getUsers(): Promise<UserAccount[]>;
  createUser(input: UserCreateInput): Promise<UserAccount>;
  updateUser(id: string, change: UserUpdateInput): Promise<UserAccount>;
  /** Troca a senha de quem está logado; exige a senha atual. */
  changeOwnPassword(input: { currentPassword: string; newPassword: string }): Promise<void>;
  /** Só existe no modo demonstração. */
  setDemoOutcome?(outcome: DemoOutcome): void;
}

import { createDemoApi } from "./demo/adapter";
import { createHttpApi } from "./http-adapter";

/** "real" só quando o build define VITE_API_MODE=real; o preview usa demonstração. */
export const API_MODE: "demo" | "real" =
  import.meta.env["VITE_API_MODE"] === "real" ? "real" : "demo";
export const IS_DEMO = API_MODE === "demo";

let instance: OltApi | undefined;
export function getApi(): OltApi {
  // No modo real não há retorno para dados sintéticos: falha da API aparece como falha.
  instance ??= IS_DEMO ? createDemoApi() : createHttpApi("/api/v1");
  return instance;
}
