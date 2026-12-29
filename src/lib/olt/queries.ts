import { queryOptions } from "@tanstack/react-query";
import { getApi } from "./client";
import { withOpticalFreshness } from "./optics";
import type { AlarmQuery, OnuQuery, OperationQuery } from "./types";

/** Dados operacionais envelhecem rápido: revalida sozinho em intervalos curtos. */
const live = { staleTime: 10_000, refetchInterval: 30_000 } as const;

export type Period = "1h" | "24h" | "7d" | "30d";
const PERIOD_MS: Record<Period, number> = {
  "1h": 3600_000,
  "24h": 86400_000,
  "7d": 7 * 86400_000,
  "30d": 30 * 86400_000,
};
function rangeFor(period: Period) {
  const to = Date.now();
  return { from: new Date(to - PERIOD_MS[period]).toISOString(), to: new Date(to).toISOString() };
}

export const q = {
  session: () => queryOptions({ queryKey: ["session"], queryFn: () => getApi().getSession() }),
  dashboard: () => queryOptions({ queryKey: ["dashboard"], queryFn: () => getApi().getDashboard(), ...live }),
  pons: () => queryOptions({ queryKey: ["pons"], queryFn: () => getApi().getPons(), ...live }),
  onus: (query: OnuQuery) =>
    queryOptions({ queryKey: ["onus", query], queryFn: async () => {
      const page = await getApi().getOnus(query);
      return { ...page, items: page.items.map((onu) => withOpticalFreshness(onu)) };
    }, ...live }),
  onu: (id: string) => queryOptions({ queryKey: ["onu", id], queryFn: async () => withOpticalFreshness(await getApi().getOnu(id)), ...live }),
  optics: (id: string, period: Period) =>
    queryOptions({
      queryKey: ["onu", id, "optics", period],
      queryFn: () => getApi().getOnuOptics(id, rangeFor(period)),
      staleTime: 60_000,
    }),
  discoveries: () =>
    queryOptions({ queryKey: ["discoveries"], queryFn: () => getApi().getDiscoveries(), ...live }),
  alarms: (query: AlarmQuery) =>
    queryOptions({ queryKey: ["alarms", query], queryFn: () => getApi().getAlarms(query), ...live }),
  uplinks: () => queryOptions({ queryKey: ["uplinks"], queryFn: () => getApi().getUplinks(), ...live }),
  traffic: (id: string, period: Period) =>
    queryOptions({
      queryKey: ["uplink", id, "traffic", period],
      queryFn: () => getApi().getUplinkTraffic(id, rangeFor(period)),
      staleTime: 15_000,
      refetchInterval: period === "1h" ? 30_000 : 300_000,
    }),
  operations: (query: OperationQuery) =>
    queryOptions({ queryKey: ["operations", query], queryFn: () => getApi().getOperations(query), staleTime: 5_000 }),
  operation: (id: string) =>
    queryOptions({
      queryKey: ["operation", id],
      queryFn: () => getApi().getOperation(id),
      // Acompanha o progresso por etapa até a operação encerrar.
      refetchInterval: (query) => (query.state.data && query.state.data.finishedAt ? false : 700),
    }),
  vlans: () => queryOptions({ queryKey: ["vlans"], queryFn: () => getApi().getVlans(), staleTime: 30_000 }),
  users: () => queryOptions({ queryKey: ["users"], queryFn: () => getApi().getUsers(), staleTime: 30_000 }),
  system: () => queryOptions({ queryKey: ["system"], queryFn: () => getApi().getSystem(), staleTime: 30_000 }),
};
