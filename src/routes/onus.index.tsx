import { createFileRoute, Link } from "@tanstack/react-router";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Empty, Field, MetricValue, OnuStatusPill, PageHeader, Pager, Panel, Pill, QueryState } from "@/components/olt/ui";
import { fmtDateTime, fmtDbm } from "@/lib/olt/format";
import { toast } from "sonner";
import { getApi } from "@/lib/olt/client";
import { q } from "@/lib/olt/queries";
import type { OnuQuery, OnuStatus } from "@/lib/olt/types";

interface Search {
  pon?: string;
  status?: OnuStatus;
  serial?: string;
  page?: number;
  aba?: "descobertas";
}
const ALL = "todas";

export const Route = createFileRoute("/onus/")({
  validateSearch: (s: Record<string, unknown>): Search => {
    const out: Search = {};
    const pon = s["pon"];
    const status = s["status"];
    const serial = s["serial"];
    const page = s["page"];
    if (typeof pon === "string" && pon) out.pon = pon;
    if (status === "online" || status === "offline" || status === "unknown") out.status = status;
    if ((typeof serial === "string" || typeof serial === "number") && String(serial)) out.serial = String(serial);
    if (typeof page === "number" && page > 1) out.page = Math.floor(page);
    if (s["aba"] === "descobertas") out.aba = "descobertas";
    return out;
  },
  head: () => ({
    meta: [
      { title: "ONUs — GTech OLT Manager" },
      { name: "description", content: "ONUs por porta PON com status, potência RX da ONU e da OLT, pesquisa por serial ou cliente e descobertas pendentes." },
      { property: "og:title", content: "ONUs — GTech OLT Manager" },
      { property: "og:description", content: "ONUs por porta PON com status, potência RX da ONU e da OLT, pesquisa por serial ou cliente e descobertas pendentes." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: OnusPage,
});

function OnusPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const pons = useQuery(q.pons());
  const discoveries = useQuery(q.discoveries());
  const qc = useQueryClient();
  const refresh = useMutation({
    mutationFn: () => getApi().refreshDiscoveries(),
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: ["discoveries"] });
      if (result.status === "completed") toast.success("Descoberta concluída. Lista atualizada.");
      else if (result.status === "failed") toast.error(result.reason ?? "Falha na descoberta. A lista anterior foi preservada.");
      else toast.info(result.reason);
    },
    onError: (error) => toast.error(error.message),
  });
  const session = useQuery(q.session());
  const query: OnuQuery = { page: search.page ?? 1, pageSize: 25 };
  if (search.pon) query.ponId = search.pon;
  if (search.status) query.status = search.status;
  if (search.serial) query.serial = search.serial;
  const onus = useQuery({ ...q.onus(query), placeholderData: keepPreviousData });
  const set = (patch: Partial<Search>) =>
    void navigate({
      to: ".",
      replace: true,
      search: (prev) => {
        const next: Search = { ...prev, ...patch };
        delete next.page;
        if (patch.page && patch.page > 1) next.page = patch.page;
        if (!next.pon) delete next.pon;
        if (!next.status) delete next.status;
        if (!next.serial) delete next.serial;
        return next;
      },
    });
  const pon = pons.data?.find((p) => p.id === search.pon);
  const filtered = Boolean(search.pon || search.status || search.serial);
  const canProvision = session.data?.user.role === "operator" || session.data?.user.role === "admin";

  return (
    <>
      <PageHeader title="ONUs" description="Inventário de ONUs autorizadas e descobertas pendentes de provisionamento." />
      <Tabs
        value={search.aba ?? "autorizadas"}
        onValueChange={(v) =>
          void navigate({
            to: ".",
            search: (prev) => {
              const next: Search = { ...prev };
              delete next.aba;
              if (v === "descobertas") next.aba = "descobertas";
              return next;
            },
          })
        }
      >
        <TabsList>
          <TabsTrigger value="autorizadas">Autorizadas</TabsTrigger>
          <TabsTrigger value="descobertas">
            Descobertas pendentes{discoveries.data ? ` (${discoveries.data.length})` : ""}
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {search.aba === "descobertas" ? (
        <Panel className="mt-4" title="Descobertas pendentes" aside={<Button size="sm" variant="outline" disabled={!canProvision || refresh.isPending} onClick={() => refresh.mutate()} title={!canProvision ? "Somente operador ou administrador pode solicitar descoberta." : "Solicita nova leitura na OLT, sem autorizar ONUs."}><RefreshCw className={refresh.isPending ? "size-4 animate-spin" : "size-4"} />{refresh.isPending ? "Buscando na OLT…" : "Forçar descoberta"}</Button>}>
          <QueryState query={discoveries}>
            {(list) =>
              list.length === 0 ? (
                <Empty>Nenhuma descoberta pendente.</Empty>
              ) : (
                <>
                <ul className="divide-y md:hidden">
                  {list.map((d) => (
                    <li key={d.id} className="space-y-3 p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="break-all font-mono text-sm font-medium">{d.serial}</span>
                        <Pill tone="muted">PON {d.ponLabel}</Pill>
                      </div>
                      <dl className="grid grid-cols-2 gap-3">
                        <Field label="Modelo">{d.model}</Field>
                        <Field label="Perfis compatíveis">{d.compatibleProfileIds.length > 0 ? d.compatibleProfileIds.length : <Pill tone="warning">Nenhum perfil</Pill>}</Field>
                        <Field label="Primeira detecção"><span className="font-mono text-xs">{fmtDateTime(d.firstSeenAt)}</span></Field>
                        <Field label="Última detecção"><span className="font-mono text-xs">{fmtDateTime(d.lastSeenAt)}</span></Field>
                      </dl>
                      {canProvision ? (
                        <Button asChild className="w-full">
                          <Link to="/operacoes" search={{ acao: "provisionar", descoberta: d.id }}>
                            Provisionar
                          </Link>
                        </Button>
                      ) : (
                        <p className="text-xs text-muted-foreground">Seu papel (visualizador) não permite provisionar.</p>
                      )}
                    </li>
                  ))}
                </ul>
                <div className="hidden md:block">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>PON</TableHead>
                      <TableHead>Serial / PHY-ID</TableHead>
                      <TableHead>Modelo</TableHead>
                      <TableHead>Primeira detecção</TableHead>
                      <TableHead>Última detecção</TableHead>
                      <TableHead>Perfis compatíveis</TableHead>
                      <TableHead className="text-right">Ação</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {list.map((d) => (
                      <TableRow key={d.id}>
                        <TableCell className="font-mono">{d.ponLabel}</TableCell>
                        <TableCell className="font-mono">{d.serial}</TableCell>
                        <TableCell>{d.model}</TableCell>
                        <TableCell className="font-mono text-xs">{fmtDateTime(d.firstSeenAt)}</TableCell>
                        <TableCell className="font-mono text-xs">{fmtDateTime(d.lastSeenAt)}</TableCell>
                        <TableCell>{d.compatibleProfileIds.length > 0 ? d.compatibleProfileIds.length : <Pill tone="warning">Nenhum perfil</Pill>}</TableCell>
                        <TableCell className="text-right">
                          {canProvision ? (
                            <Button asChild size="sm">
                              <Link to="/operacoes" search={{ acao: "provisionar", descoberta: d.id }}>
                                Provisionar
                              </Link>
                            </Button>
                          ) : (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span tabIndex={0}>
                                  <Button size="sm" disabled>
                                    Provisionar
                                  </Button>
                                </span>
                              </TooltipTrigger>
                              <TooltipContent>Seu papel (visualizador) não permite provisionar.</TooltipContent>
                            </Tooltip>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                </div>
                </>
              )
            }
          </QueryState>
        </Panel>
      ) : (
        <Panel className="mt-4">
          <div className="grid grid-cols-2 gap-2 border-b p-3 sm:flex sm:flex-wrap sm:items-center">
            <Select value={search.pon ?? ALL} onValueChange={(v) => set({ pon: v === ALL ? "" : v })}>
              <SelectTrigger className="h-9 w-full sm:w-44" aria-label="Filtrar por PON">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>Todas as PONs</SelectItem>
                {pons.data?.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name} ({p.label})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={search.status ?? ALL} onValueChange={(v) => set({ status: v === ALL ? undefined : (v as OnuStatus) } as Partial<Search>)}>
              <SelectTrigger className="h-9 w-full sm:w-44" aria-label="Filtrar por status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>Todos os status</SelectItem>
                <SelectItem value="online">Online</SelectItem>
                <SelectItem value="offline">Offline</SelectItem>
                <SelectItem value="unknown">Desconhecido</SelectItem>
              </SelectContent>
            </Select>
            <div className="relative col-span-2 min-w-0 sm:min-w-52 sm:flex-1 sm:max-w-xs">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
              <Input
                className="h-9 pl-8 font-mono"
                maxLength={200}
                placeholder="Pesquisar por serial ou cliente"
                aria-label="Pesquisar por serial ou cliente"
                value={search.serial ?? ""}
                onChange={(e) => set({ serial: e.target.value })}
              />
            </div>
            {filtered ? (
              <Button variant="ghost" size="sm" className="col-span-2 justify-self-start" onClick={() => void navigate({ to: ".", search: {} })}>
                <X className="size-3.5" /> Limpar filtros
              </Button>
            ) : null}
          </div>
          {pon && pon.counts.quality !== "available" ? (
            <p className="border-b bg-warning/10 px-4 py-2 text-xs text-warning">
              {pon.counts.reason} Última coleta válida: {fmtDateTime(pon.counts.lastValidAt)}.
            </p>
          ) : null}
          <QueryState query={onus} rows={10}>
            {(page) => (
              <>
                {page.total === 0 ? (
                  <Empty>
                    {filtered
                      ? pon?.counts.quality === "available" && pon.counts.value?.authorized === 0 && !search.status && !search.serial
                        ? "Porta verificada e vazia: nenhuma ONU autorizada."
                        : "Nenhuma ONU corresponde aos filtros."
                      : "Nenhuma ONU no inventário."}
                  </Empty>
                ) : (
                  <>
                  <ul className="divide-y md:hidden">
                    {page.items.map((o) => (
                      <li key={o.id}>
                        <Link to="/onus/$onuId" params={{ onuId: o.id }} className="block space-y-2 p-4 active:bg-muted/50" aria-label={`ONU ${o.serial}: ver detalhes`}>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="break-all font-mono text-sm font-medium text-primary">{o.serial}</span>
                            <span className="inline-flex items-center gap-1.5">
                              <OnuStatusPill status={o.status} />
                              {o.statusQuality === "stale" ? <Pill tone="warning">Desatualizado</Pill> : null}
                            </span>
                          </div>
                          <p className="break-words text-sm">{o.label || <span className="text-muted-foreground">Cliente não informado</span>}</p>
                          <p className="text-xs text-muted-foreground">
                            <span className="font-mono">{o.ponLabel}:{o.onuId}</span> · {o.model}
                          </p>
                          <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                            <span>RX da ONU <MetricValue metric={o.rxOnuDbm} format={fmtDbm} level={o.opticalLevel} className="text-sm" /></span>
                            <span>RX da OLT <MetricValue metric={o.rxOltDbm} format={fmtDbm} level={o.opticalLevel} className="text-sm" /></span>
                            {[o.rxOnuDbm, o.rxOltDbm, o.txOnuDbm].some((m) => m.quality === "stale") ? <Pill tone="warning">Óptica desatualizada</Pill> : null}
                          </p>
                        </Link>
                      </li>
                    ))}
                  </ul>
                  <div className="hidden md:block">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>PON</TableHead>
                        <TableHead>ONU-ID</TableHead>
                        <TableHead>Serial / PHY-ID · Cliente</TableHead>
                        <TableHead>Modelo</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead className="text-right">RX da ONU</TableHead>
                        <TableHead className="text-right">RX da OLT</TableHead>
                        <TableHead>Última leitura</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {page.items.map((o) => (
                        <TableRow key={o.id}>
                          <TableCell className="font-mono">{o.ponLabel}</TableCell>
                          <TableCell className="font-mono">{o.onuId}</TableCell>
                          <TableCell>
                            <Link to="/onus/$onuId" params={{ onuId: o.id }} className="font-mono text-primary hover:underline">
                              {o.serial}
                            </Link>
                            <p className="mt-1 max-w-64 break-words text-xs text-muted-foreground">{o.label || "Cliente não informado"}</p>
                          </TableCell>
                          <TableCell>{o.model}</TableCell>
                          <TableCell>
                            <span className="inline-flex items-center gap-1.5">
                              <OnuStatusPill status={o.status} />
                              {o.statusQuality === "stale" ? <Pill tone="warning">Desatualizado</Pill> : null}
                            </span>
                          </TableCell>
                          <TableCell className="text-right">
                            <MetricValue metric={o.rxOnuDbm} format={fmtDbm} level={o.opticalLevel} />
                          </TableCell>
                          <TableCell className="text-right">
                            <MetricValue metric={o.rxOltDbm} format={fmtDbm} level={o.opticalLevel} />
                          </TableCell>
                          <TableCell className="font-mono text-xs text-muted-foreground">
                            <div className="space-y-1">
                              <p>{fmtDateTime(o.lastOpticalReadingAt)}</p>
                              {[o.rxOnuDbm, o.rxOltDbm, o.txOnuDbm].some((m) => m.quality === "stale") ? (
                                <Pill tone="warning">Óptica desatualizada</Pill>
                              ) : null}
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  </div>
                  </>
                )}
                <Pager page={page.page} pageSize={page.pageSize} total={page.total} onPage={(p) => set({ page: p })} />
              </>
            )}
          </QueryState>
        </Panel>
      )}
    </>
  );
}
