import type { OltApi } from "./client";
import { ApiError } from "./errors";
import type { ApiErrorBody, Session } from "./types";

type Params = Record<string, string | number | undefined>;

function qs(params: Params): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}

/** Adaptador do modo real: fala com a API local em /api/v1 (cookie de sessão + CSRF). */
export function createHttpApi(base: string): OltApi {
  let csrf: string | null = null;

  async function call<T>(method: string, path: string, body?: unknown, headers?: Record<string, string>) {
    let res: Response;
    try {
      res = await fetch(base + path, {
        method,
        credentials: "same-origin",
        headers: {
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(method !== "GET" && csrf ? { "X-CSRF-Token": csrf } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new ApiError(0, "network_error", "Falha da API: servidor inacessível.");
    }
    if (res.status === 204) return undefined as T;
    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const err = (data as ApiErrorBody | null)?.error;
      throw new ApiError(res.status, err?.code ?? "api_error", err?.message ?? `Falha da API (HTTP ${res.status}).`);
    }
    return data as T;
  }
  const get = <T>(path: string, params: Params = {}) => call<T>("GET", path + qs(params));
  const list = async <T>(path: string) => (await get<{ items: T[] }>(path)).items;
  const keep = (s: Session) => {
    csrf = s.csrfToken;
    return s;
  };

  return {
    mode: "real",
    getSession: async () => keep(await get<Session>("/session")),
    createSession: async (input) => keep(await call<Session>("POST", "/session", input)),
    deleteSession: () => call<void>("DELETE", "/session"),
    getDashboard: () => get("/dashboard"),
    getPons: () => list("/pons"),
    getOnus: (q) => get("/onus", { ...q }),
    getOnu: (id) => get(`/onus/${encodeURIComponent(id)}`),
    updateOnuLabel: (id, label) => call("POST", `/onus/${encodeURIComponent(id)}/identification`, { label }),
    getOnuOptics: (id, r) => get(`/onus/${encodeURIComponent(id)}/optics`, { ...r }),
    refreshOnuOptics: (id) => call("POST", `/onus/${encodeURIComponent(id)}/optics/refresh`),
    getDiscoveries: () => list("/discoveries"),
    refreshDiscoveries: () => call("POST", "/discoveries/refresh"),
    getAlarms: (q) => get("/alarms", { ...q }),
    acknowledgeAlarm: (id) => call("POST", `/alarms/${encodeURIComponent(id)}/acknowledge`),
    getUplinks: () => list("/uplinks"),
    getUplinkTraffic: (id, r) => get(`/uplinks/${encodeURIComponent(id)}/traffic`, { ...r }),
    previewOperation: (req) => call("POST", "/operations/preview", req),
    createOperation: (req, key) => call("POST", "/operations", req, { "Idempotency-Key": key }),
    getOperations: (q) => get("/operations", { ...q }),
    getOperation: (id) => get(`/operations/${encodeURIComponent(id)}`),
    getSystem: () => get("/system"),
    getVlans: () => list("/vlans"),
    createVlan: (input) => call("POST", "/vlans", input),
    deleteVlan: (id) => call<void>("DELETE", `/vlans/${encodeURIComponent(id)}`),
    getUsers: () => list("/users"),
    createUser: (input) => call("POST", "/users", input),
    updateUser: (id, change) => call("PATCH", `/users/${encodeURIComponent(id)}`, change),
    changeOwnPassword: (input) => call<void>("POST", "/session/password", input),
  };
}
