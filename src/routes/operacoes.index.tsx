import { createFileRoute, Link } from "@tanstack/react-router";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { OperationWizard } from "@/components/olt/operation-wizard";
import { Empty, OP_STATUS, OpStatusPill, PageHeader, Pager, Panel, Pill, QueryState } from "@/components/olt/ui";
import { fmtDateTime } from "@/lib/olt/format";
import { q } from "@/lib/olt/queries";
import type { OperationQuery, OperationStatus } from "@/lib/olt/types";

interface Search {
  acao?: "provisionar" | "desprovisionar";
  descoberta?: string;
  onu?: string;
  busca?: string;
  status?: OperationStatus;
  page?: number;
}
const ALL = "todos";

export const Route = createFileRoute("/operacoes/")({
  validateSearch: (s: Record<string, unknown>): Search => {
    const out: Search = {};
    const acao = s["acao"];
    const descoberta = s["descoberta"];
    const onu = s["onu"];
    const busca = s["busca"];
    const status = s["status"];
    const page = s["page"];
    if (acao === "provisionar" || acao === "desprovisionar") out.acao = acao;
    if (typeof descoberta === "string" && descoberta) out.descoberta = descoberta;
    if (typeof onu === "string" && onu) out.onu = onu;
    if ((typeof busca === "string" || typeof busca === "number") && String(busca)) out.busca = String(busca);
    if (typeof status === "string" && status in OP_STATUS) out.status = status as OperationStatus;
    if (typeof page === "number" && page > 1) out.page = Math.floor(page);
    return out;
  },
  head: () => ({
    meta: [
      { title: "Operações e auditoria — GTech OLT Manager" },
      { name: "description", content: "Provisionamento e desprovisionamento de ONUs com prévia, confirmação, progresso por etapa e histórico auditável." },
      { property: "og:title", content: "Operações e auditoria — GTech OLT Manager" },
      { property: "og:description", content: "Provisionamento e desprovisionamento de ONUs com prévia, confirmação, progresso por etapa e histórico auditável." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: OperationsPage,
});

function OperationsPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const session = useQuery(q.session());
  const role = session.data?.user.role;
  const query: OperationQuery = { page: search.page ?? 1, pageSize: 15 };
  if (search.busca) query.search = search.busca;
  if (search.status) query.status = search.status;
  const ops = useQuery({ ...q.operations(query), placeholderData: keepPreviousData });
  const history = (patch: (next: Search) => void) =>
    void navigate({
      to: ".",
      replace: true,
      search: (prev) => {
        const next: Search = { ...prev };
        delete next.page;
        patch(next);
        return next;
      },
    });
  const start = (acao: NonNullable<Search["acao"]>) => void navigate({ to: ".", search: { acao } });

  return (
    <>
      <PageHeader title="Operações e auditoria" description="Toda escrita passa por prévia, confirmação e registro de cada etapa. Operações em lote e alterações globais de PON, VLAN e uplink estão bloqueadas neste MVP." />
      <div className="space-y-5">
        {search.acao ? (
          <OperationWizard
            key={search.acao}
            kind={search.acao === "provisionar" ? "provision" : "deprovision"}
            {...(search.descoberta ? { discoveryId: search.descoberta } : {})}
            {...(search.onu ? { onuId: search.onu } : {})}
            onTarget={(id) =>
              void navigate({
                to: ".",
                replace: true,
                search: search.acao === "provisionar" ? { acao: "provisionar", descoberta: id } : { acao: "desprovisionar", onu: id },
              })
            }
            onCancel={() => void navigate({ to: ".", search: {} })}
          />
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            <div className="rounded-lg border bg-card p-4">
              <h2 className="text-sm font-semibold">Provisionar ONU</h2>
              <p className="mt-1 text-sm text-muted-foreground">Autoriza uma ONU descoberta e aplica um perfil homologado.</p>
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <Button size="sm" className="h-9" disabled={!role || role === "viewer"} onClick={() => start("provisionar")}>
                  Iniciar provisionamento
                </Button>
                {role === "viewer" ? <span className="text-xs text-muted-foreground">Indisponível: visualizador não provisiona.</span> : null}
              </div>
            </div>
            <div className="rounded-lg border bg-card p-4">
              <h2 className="text-sm font-semibold">Desprovisionar ONU</h2>
              <p className="mt-1 text-sm text-muted-foreground">Retira o serviço e a autorização de uma ONU existente.</p>
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <Button size="sm" variant="destructive" disabled={role !== "admin"} onClick={() => start("desprovisionar")}>
                  Iniciar desprovisionamento
                </Button>
                {role && role !== "admin" ? <span className="text-xs text-muted-foreground">Indisponível: restrito a administradores.</span> : null}
              </div>
            </div>
          </div>
        )}

        <Panel title="Histórico">
          <div className="flex flex-wrap items-center gap-2 border-b p-3">
            <div className="relative min-w-0 basis-full sm:min-w-52 sm:flex-1 sm:basis-auto sm:max-w-sm">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
              <Input
                className="h-9 pl-8"
                placeholder="Serial, operação, PON, usuário ou perfil"
                aria-label="Pesquisar no histórico"
                value={search.busca ?? ""}
                onChange={(e) =>
                  history((n) => {
                    if (e.target.value) n.busca = e.target.value;
                    else delete n.busca;
                  })
                }
              />
            </div>
            <Select
              value={search.status ?? ALL}
              onValueChange={(v) =>
                history((n) => {
                  if (v === ALL) delete n.status;
                  else n.status = v as OperationStatus;
                })
              }
            >
              <SelectTrigger className="h-9 w-full sm:w-48" aria-label="Resultado">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>Todos os resultados</SelectItem>
                {(Object.keys(OP_STATUS) as OperationStatus[]).map((s) => (
                  <SelectItem key={s} value={s}>
                    {OP_STATUS[s][1]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <QueryState query={ops} rows={6}>
            {(page) => (
              <>
                {page.total === 0 ? (
                  <Empty>Nenhuma operação encontrada.</Empty>
                ) : (
                  <>
                  <ul className="divide-y md:hidden">
                    {page.items.map((o) => (
                      <li key={o.id}>
                        <Link to="/operacoes/$opId" params={{ opId: o.id }} className="block space-y-2 p-4 active:bg-muted/50" aria-label={`Operação ${o.id}: ver etapas`}>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-sm font-medium">
                              {o.kind === "provision" ? "Provisionar" : "Desprovisionar"} <span className="font-mono text-primary">{o.id}</span>
                            </span>
                            <span className="inline-flex items-center gap-1.5">
                              <OpStatusPill status={o.status} />
                              {o.simulated ? <Pill tone="muted">Simulada</Pill> : null}
                            </span>
                          </div>
                          <p className="break-all font-mono text-xs">
                            {o.target.serial} · {o.target.ponLabel}:{o.target.onuId}
                          </p>
                          <p className="text-xs text-muted-foreground">{o.profile ? `${o.profile.name} v${o.profile.version}` : "Sem perfil"}</p>
                          <p className="text-xs text-muted-foreground">
                            {o.requestedBy.name} · <span className="font-mono">{fmtDateTime(o.createdAt)}</span>
                          </p>
                        </Link>
                      </li>
                    ))}
                  </ul>
                  <div className="hidden md:block">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Operação</TableHead>
                        <TableHead>Ação</TableHead>
                        <TableHead>Alvo</TableHead>
                        <TableHead>Perfil</TableHead>
                        <TableHead>Usuário</TableHead>
                        <TableHead>Solicitada em</TableHead>
                        <TableHead>Resultado</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {page.items.map((o) => (
                        <TableRow key={o.id}>
                          <TableCell>
                            <Link to="/operacoes/$opId" params={{ opId: o.id }} className="font-mono text-primary hover:underline">
                              {o.id}
                            </Link>
                          </TableCell>
                          <TableCell>{o.kind === "provision" ? "Provisionar" : "Desprovisionar"}</TableCell>
                          <TableCell className="font-mono text-xs">
                            {o.target.serial} · {o.target.ponLabel}:{o.target.onuId}
                          </TableCell>
                          <TableCell className="text-xs">
                            {o.profile ? `${o.profile.name} v${o.profile.version}` : "—"}
                          </TableCell>
                          <TableCell className="text-xs">{o.requestedBy.name}</TableCell>
                          <TableCell className="font-mono text-xs">{fmtDateTime(o.createdAt)}</TableCell>
                          <TableCell>
                            <span className="inline-flex items-center gap-1.5">
                              <OpStatusPill status={o.status} />
                              {o.simulated ? <Pill tone="muted">Simulada</Pill> : null}
                            </span>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  </div>
                  </>
                )}
                <Pager page={page.page} pageSize={page.pageSize} total={page.total} onPage={(p) => history((n) => { if (p > 1) n.page = p; })} />
              </>
            )}
          </QueryState>
        </Panel>
      </div>
    </>
  );
}
