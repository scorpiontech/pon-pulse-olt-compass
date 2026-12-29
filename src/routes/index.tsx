import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { TrafficChart } from "@/components/olt/charts";
import { MetricValue, PageHeader, Panel, Pill, QualityPill, QueryState } from "@/components/olt/ui";
import { fmtAgo, fmtBps, fmtDateTime, fmtDbm, fmtPercent, fmtUptime } from "@/lib/olt/format";
import { q } from "@/lib/olt/queries";
import type { Dashboard, InventoryCounts, Metric, PonPort, TrafficHistory, Uplink } from "@/lib/olt/types";
import { cn } from "@/lib/utils";

type Periodo = "1h" | "24h" | "7d";
interface Search {
  uplink?: string;
  periodo?: Periodo;
}

export const Route = createFileRoute("/")({
  validateSearch: (s: Record<string, unknown>): Search => {
    const out: Search = {};
    const uplink = s["uplink"];
    const periodo = s["periodo"];
    if (typeof uplink === "string" && uplink) out.uplink = uplink;
    if (periodo === "1h" || periodo === "24h" || periodo === "7d") out.periodo = periodo;
    return out;
  },
  head: () => ({
    meta: [
      { title: "Dashboard — GTech OLT Manager" },
      { name: "description", content: "Visão geral da OLT: ONUs por estado, 16 portas PON, CPU, uptime e tráfego do uplink." },
      { property: "og:title", content: "Dashboard — GTech OLT Manager" },
      { property: "og:description", content: "Visão geral da OLT: ONUs por estado, 16 portas PON, CPU, uptime e tráfego do uplink." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: DashboardPage,
});

function StatCard<T>({ label, metric, format, tone, hint }: { label: string; metric: Metric<T>; format: (v: T) => string; tone?: string; hint?: string }) {
  return (
    <div className="rounded-lg border bg-card p-3.5">
      <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1.5">
        <p className="text-xs text-muted-foreground">{label}</p>
        <QualityPill quality={metric.quality} />
      </div>
      <p className="mt-2 text-2xl font-semibold leading-none">
        <MetricValue metric={metric} format={format} {...(tone ? { className: tone } : {})} />
      </p>
      <p className="mt-2 truncate text-[11px] text-muted-foreground" title={metric.source ?? undefined}>
        {hint ? `${hint} · ` : ""}
        {metric.lastValidAt ? `coletado ${fmtAgo(metric.lastValidAt)}` : (metric.reason ?? "sem amostra válida")}
      </p>
    </div>
  );
}

function Cards({ d }: { d: Dashboard }) {
  const part = (pick: (c: NonNullable<Dashboard["inventory"]["value"]>) => number): Metric<number> => ({
    ...d.inventory,
    value: d.inventory.value ? pick(d.inventory.value) : null,
  });
  // Sem fonte para o estado das ONUs, online/offline não são contagens: ficam sem valor.
  const byState = (pick: (c: InventoryCounts) => number): Metric<number> =>
    d.onuState.quality === "unsupported" ? { value: null, quality: "unsupported", reason: d.onuState.reason, lastValidAt: null, source: null } : part(pick);
  const n = (v: number) => String(v);
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <StatCard label="OLT acessível" metric={d.reachable} format={(v) => (v ? "Sim" : "Não")} tone={d.reachable.value ? "text-success" : "text-destructive"} hint={d.olt.name} />
      <StatCard label="ONUs autorizadas" metric={part((c) => c.authorized)} format={n} />
      <StatCard label="Online" metric={byState((c) => c.online)} format={n} tone="text-success" />
      <StatCard label="Offline" metric={byState((c) => c.offline)} format={n} tone="text-destructive" />
      <StatCard label="Estado desconhecido" metric={part((c) => c.unknown)} format={n} tone="text-unknown" />
      <StatCard label="Descobertas pendentes" metric={d.pendingDiscoveries} format={n} tone="text-info" hint="fora das autorizadas" />
      <StatCard label="CPU" metric={d.cpu} format={fmtPercent} hint={d.cpu.scope} />
      <div className="rounded-lg border bg-card p-3.5">
        <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1.5">
          <p className="text-xs text-muted-foreground">Uptime</p>
          <QualityPill quality={d.agentUptimeSeconds.quality} />
        </div>
        <p className="mt-2 text-2xl font-semibold leading-none">
          <MetricValue metric={d.agentUptimeSeconds} format={fmtUptime} />
        </p>
        <p className="mt-2 text-[11px] text-muted-foreground">Tempo do agente SNMP (sysUpTime.0)</p>
        <p className="mt-1 text-[11px] text-muted-foreground">
          Uptime do sistema: <MetricValue metric={d.systemUptimeSeconds} format={fmtUptime} /> ({d.systemUptimeSeconds.quality === "unsupported" ? "não suportado" : "ver detalhe"})
        </p>
      </div>
    </div>
  );
}

function PonGrid({ pons, stateKnown }: { pons: PonPort[]; stateKnown: boolean }) {
  return (
    <div className="grid grid-cols-2 gap-2 p-3 sm:grid-cols-4 xl:grid-cols-8">
      {pons.map((p) => {
        const c = p.counts.value;
        const stale = p.counts.quality !== "available";
        return (
          <Link
            key={p.id}
            to="/onus"
            search={{ pon: p.id }}
            aria-label={`${p.name} (${p.label}): ver ONUs`}
            className={cn("rounded-md border bg-background p-2.5 transition-colors hover:border-primary", stale && "border-warning/50")}
          >
            <div className="flex items-baseline justify-between gap-1">
              <span className="text-sm font-semibold">{p.name}</span>
              <span className="font-mono text-[11px] text-muted-foreground">{p.label}</span>
            </div>
            {c ? (
              <>
                <p className="mt-1.5 font-mono text-lg leading-none">
                  {c.authorized}
                  {stale ? <span className="text-warning">*</span> : null}
                  <span className="ml-1 font-sans text-[11px] text-muted-foreground">ONUs</span>
                </p>
                {stateKnown ? (
                  <p className="mt-1.5 flex flex-wrap gap-x-2 font-mono text-[11px]">
                    <span className="text-success">{c.online} on</span>
                    <span className="text-destructive">{c.offline} off</span>
                    <span className="text-unknown">{c.unknown} ?</span>
                  </p>
                ) : (
                  <p className="mt-1.5 text-[11px] text-unknown">estado sem fonte</p>
                )}
              </>
            ) : (
              <p className="mt-1.5 text-sm text-muted-foreground">— sem leitura</p>
            )}
            <p className="mt-1.5 text-[11px] text-muted-foreground">
              {stale ? (
                <span className="text-warning">Desatualizado · {fmtAgo(p.counts.lastValidAt)}</span>
              ) : c?.authorized === 0 ? (
                "Porta verificada, vazia"
              ) : p.pendingDiscoveries > 0 ? (
                <span className="text-info">{p.pendingDiscoveries} descoberta(s)</span>
              ) : p.moduleTxDbm.value !== null ? (
                <>TX módulo {fmtDbm(p.moduleTxDbm.value)}</>
              ) : (
                p.authMode
              )}
            </p>
          </Link>
        );
      })}
    </div>
  );
}

function TrafficSummary({ data, uplink }: { data: TrafficHistory; uplink: Uplink }) {
  const last = [...data.points].reverse().find((p) => p.rxBps !== null);
  const gaps = data.points.filter((p) => p.gapReason).map((p) => p.gapReason as string);
  const util = (v: number | null | undefined) => (uplink.speedBps && v !== null && v !== undefined ? fmtPercent((v / uplink.speedBps) * 100) : null);
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-1 border-t px-4 py-2.5 text-xs text-muted-foreground">
      <span>
        RX atual <span className="font-mono text-foreground">{fmtBps(last?.rxBps)}</span>
        {util(last?.rxBps) ? ` (${util(last?.rxBps)})` : ""}
      </span>
      <span>
        TX atual <span className="font-mono text-foreground">{fmtBps(last?.txBps)}</span>
        {util(last?.txBps) ? ` (${util(last?.txBps)})` : ""}
      </span>
      <span>{uplink.speedBps ? `Velocidade ${fmtBps(uplink.speedBps)}` : "Velocidade desconhecida: utilização não calculada"}</span>
      <span>Amostra a cada {data.stepSeconds >= 60 ? `${data.stepSeconds / 60} min` : `${data.stepSeconds}s`}</span>
      {gaps.length > 0 ? (
        <Pill tone="warning">
          {gaps.length} lacuna(s): {[...new Set(gaps)].join(", ").toLowerCase()}
        </Pill>
      ) : null}
    </div>
  );
}

function DashboardPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const dashboard = useQuery(q.dashboard());
  const pons = useQuery(q.pons());
  const uplinks = useQuery(q.uplinks());
  const periodo: Periodo = search.periodo ?? "24h";
  const uplink = uplinks.data?.find((u) => u.id === search.uplink) ?? uplinks.data?.[0];
  const traffic = useQuery({ ...q.traffic(uplink?.id ?? "", periodo), enabled: Boolean(uplink) });

  return (
    <>
      <PageHeader
        title="Dashboard"
        description={dashboard.data ? `${dashboard.data.olt.model} · firmware ${dashboard.data.olt.firmware} · última coleta ${fmtDateTime(dashboard.data.lastCollectionAt)}` : "Visão geral da OLT"}
      />
      <div className="space-y-5">
        <QueryState query={dashboard} rows={3}>
          {(d) => (
            <>
              <Cards d={d} />
              {d.inventory.quality !== "available" && d.inventory.reason ? (
                <p className="mt-2 text-xs text-warning">* {d.inventory.reason}</p>
              ) : null}
            </>
          )}
        </QueryState>

        <Panel title="Portas PON" aside={<span className="text-xs text-muted-foreground">Clique em uma porta para ver as ONUs</span>}>
          <QueryState query={pons}>{(list) => <PonGrid pons={list} stateKnown={dashboard.data?.onuState.quality !== "unsupported"} />}</QueryState>
        </Panel>

        <Panel
          title="Tráfego do uplink"
          aside={
            <div className="flex flex-wrap items-center gap-2">
              {uplinks.data && uplink ? (
                <Select value={uplink.id} onValueChange={(v) => void navigate({ to: ".", search: (prev) => ({ ...prev, uplink: v }) })}>
                  <SelectTrigger className="h-8 w-56" aria-label="Uplink">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {uplinks.data.map((u) => (
                      <SelectItem key={u.id} value={u.id}>
                        {u.name} · {u.physicalPort}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : null}
              <ToggleGroup
                type="single"
                size="sm"
                variant="outline"
                value={periodo}
                aria-label="Período"
                onValueChange={(v) => {
                  if (v) void navigate({ to: ".", search: (prev) => ({ ...prev, periodo: v as Periodo }) });
                }}
              >
                <ToggleGroupItem value="1h">1h</ToggleGroupItem>
                <ToggleGroupItem value="24h">24h</ToggleGroupItem>
                <ToggleGroupItem value="7d">7 dias</ToggleGroupItem>
              </ToggleGroup>
            </div>
          }
        >
          <QueryState query={uplinks}>
            {() =>
              uplink ? (
                <>
                  <p className="px-4 pt-3 text-xs text-muted-foreground">
                    {uplink.name} · ifIndex {uplink.ifIndex} ({uplink.ifDescr}) · {uplink.physicalPort}
                  </p>
                  <QueryState query={traffic} rows={6}>
                    {(t) => (
                      <>
                        <TrafficChart data={t} />
                        <TrafficSummary data={t} uplink={uplink} />
                      </>
                    )}
                  </QueryState>
                </>
              ) : (
                <p className="p-4 text-sm text-muted-foreground">Nenhum uplink mapeado.</p>
              )
            }
          </QueryState>
        </Panel>
      </div>
    </>
  );
}
