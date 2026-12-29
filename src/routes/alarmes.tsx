import { createFileRoute, Link } from "@tanstack/react-router";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Empty, PageHeader, Pager, Panel, Pill, QueryState, SeverityPill } from "@/components/olt/ui";
import { getApi } from "@/lib/olt/client";
import { fmtDateTime } from "@/lib/olt/format";
import { q } from "@/lib/olt/queries";
import type { AlarmQuery, AlarmScope, AlarmSeverity } from "@/lib/olt/types";

interface Search {
  estado?: "normalizados" | "todos";
  severidade?: AlarmSeverity;
  escopo?: AlarmScope;
  page?: number;
}
const ALL = "todos";
const SCOPE: Record<AlarmScope, string> = { olt: "OLT", pon: "PON", onu: "ONU" };

export const Route = createFileRoute("/alarmes")({
  validateSearch: (s: Record<string, unknown>): Search => {
    const out: Search = {};
    const e = s["estado"];
    const sev = s["severidade"];
    const esc = s["escopo"];
    const page = s["page"];
    if (e === "normalizados" || e === "todos") out.estado = e;
    if (sev === "critical" || sev === "major" || sev === "minor" || sev === "warning") out.severidade = sev;
    if (esc === "olt" || esc === "pon" || esc === "onu") out.escopo = esc;
    if (typeof page === "number" && page > 1) out.page = Math.floor(page);
    return out;
  },
  head: () => ({
    meta: [
      { title: "Alarmes — GTech OLT Manager" },
      { name: "description", content: "Alarmes da OLT, PONs e ONUs com severidade, origem, reconhecimento e normalização." },
      { property: "og:title", content: "Alarmes — GTech OLT Manager" },
      { property: "og:description", content: "Alarmes da OLT, PONs e ONUs com severidade, origem, reconhecimento e normalização." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: AlarmsPage,
});

function AlarmsPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const qc = useQueryClient();
  const session = useQuery(q.session());
  const query: AlarmQuery = { page: search.page ?? 1, pageSize: 20 };
  if (!search.estado) query.state = "active";
  else if (search.estado === "normalizados") query.state = "cleared";
  if (search.severidade) query.severity = search.severidade;
  if (search.escopo) query.scope = search.escopo;
  const alarms = useQuery({ ...q.alarms(query), placeholderData: keepPreviousData });
  const ack = useMutation({
    mutationFn: (id: string) => getApi().acknowledgeAlarm(id),
    onSuccess: () => {
      toast.success("Alarme reconhecido no painel.");
      void qc.invalidateQueries({ queryKey: ["alarms"] });
    },
    onError: (e) => toast.error(e.message),
  });
  const canAck = session.data !== undefined && session.data.user.role !== "viewer";
  const set = (patch: Search) =>
    void navigate({
      to: ".",
      search: (prev) => {
        const next: Search = { ...prev, ...patch };
        if (!("page" in patch)) delete next.page;
        return next;
      },
    });
  const drop = (key: keyof Search) =>
    void navigate({
      to: ".",
      search: (prev) => {
        const next: Search = { ...prev };
        delete next[key];
        delete next.page;
        return next;
      },
    });

  return (
    <>
      <PageHeader
        title="Alarmes"
        description="Reconhecer registra o operador no painel e não limpa o alarme na OLT. Cada tipo só aparece quando a fonte fornece a evidência correspondente."
      />
      <Panel>
        <div className="grid gap-2 border-b p-3 sm:flex sm:flex-wrap sm:items-center">
          <Select value={search.estado ?? "ativos"} onValueChange={(v) => (v === "ativos" ? drop("estado") : set({ estado: v as "normalizados" | "todos" }))}>
            <SelectTrigger className="h-9 w-full sm:w-44" aria-label="Estado">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ativos">Ativos</SelectItem>
              <SelectItem value="normalizados">Normalizados</SelectItem>
              <SelectItem value="todos">Todos</SelectItem>
            </SelectContent>
          </Select>
          <Select value={search.severidade ?? ALL} onValueChange={(v) => (v === ALL ? drop("severidade") : set({ severidade: v as AlarmSeverity }))}>
            <SelectTrigger className="h-9 w-full sm:w-48" aria-label="Severidade">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Todas as severidades</SelectItem>
              <SelectItem value="critical">Crítico</SelectItem>
              <SelectItem value="major">Maior</SelectItem>
              <SelectItem value="minor">Menor</SelectItem>
              <SelectItem value="warning">Aviso</SelectItem>
            </SelectContent>
          </Select>
          <Select value={search.escopo ?? ALL} onValueChange={(v) => (v === ALL ? drop("escopo") : set({ escopo: v as AlarmScope }))}>
            <SelectTrigger className="h-9 w-full sm:w-44" aria-label="Escopo">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Todos os escopos</SelectItem>
              <SelectItem value="olt">OLT</SelectItem>
              <SelectItem value="pon">PON</SelectItem>
              <SelectItem value="onu">ONU</SelectItem>
            </SelectContent>
          </Select>
          {!canAck && session.data ? <span className="text-xs text-muted-foreground">Visualizador não reconhece alarmes.</span> : null}
        </div>
        <QueryState query={alarms} rows={8}>
          {(page) => (
            <>
              {page.total === 0 ? (
                <Empty>Nenhum alarme para os filtros selecionados.</Empty>
              ) : (
                <>
                <ul className="divide-y md:hidden">
                  {page.items.map((a) => (
                    <li key={a.id} className="space-y-2 p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <SeverityPill severity={a.severity} />
                        {a.clearedAt ? <span className="font-mono text-xs text-muted-foreground">Normalizado {fmtDateTime(a.clearedAt)}</span> : <Pill tone="danger">Ativo</Pill>}
                      </div>
                      <p className="text-sm font-medium">{a.typeLabel}</p>
                      <p className="break-words text-xs text-muted-foreground">{a.evidence}</p>
                      <p className="text-xs text-muted-foreground">
                        {SCOPE[a.scope]}{" "}
                        {a.scope === "onu" && a.entityId ? (
                          <Link to="/onus/$onuId" params={{ onuId: a.entityId }} className="font-mono text-primary hover:underline">
                            {a.scopeLabel}
                          </Link>
                        ) : (
                          <span className="font-mono text-foreground">{a.scopeLabel}</span>
                        )}{" "}
                        · {a.source}
                      </p>
                      <p className="font-mono text-xs text-muted-foreground">
                        Aberto {fmtDateTime(a.openedAt)}
                        {a.occurrences > 1 ? ` · ${a.occurrences}× (última ${fmtDateTime(a.lastOccurrenceAt)})` : ""}
                      </p>
                      {a.acknowledgedAt ? (
                        <p className="text-xs text-muted-foreground">
                          Reconhecido por <span className="text-foreground">{a.acknowledgedBy}</span> em <span className="font-mono">{fmtDateTime(a.acknowledgedAt)}</span>
                        </p>
                      ) : (
                        <Button size="sm" variant="outline" className="h-9 w-full" disabled={!canAck || ack.isPending} onClick={() => ack.mutate(a.id)}>
                          Reconhecer
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
                <div className="hidden md:block">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Severidade</TableHead>
                      <TableHead>Tipo</TableHead>
                      <TableHead>Escopo</TableHead>
                      <TableHead>Origem</TableHead>
                      <TableHead>Abertura</TableHead>
                      <TableHead>Última ocorrência</TableHead>
                      <TableHead>Reconhecimento</TableHead>
                      <TableHead>Normalização</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {page.items.map((a) => (
                      <TableRow key={a.id} data-testid={`alarm-${a.id}`}>
                        <TableCell>
                          <SeverityPill severity={a.severity} />
                        </TableCell>
                        <TableCell>
                          <p className="font-medium">{a.typeLabel}</p>
                          <p className="max-w-xs text-xs text-muted-foreground">{a.evidence}</p>
                        </TableCell>
                        <TableCell>
                          <p className="text-xs text-muted-foreground">{SCOPE[a.scope]}</p>
                          {a.scope === "onu" && a.entityId ? (
                            <Link to="/onus/$onuId" params={{ onuId: a.entityId }} className="font-mono text-xs text-primary hover:underline">
                              {a.scopeLabel}
                            </Link>
                          ) : (
                            <span className="font-mono text-xs">{a.scopeLabel}</span>
                          )}
                        </TableCell>
                        <TableCell className="text-xs">{a.source}</TableCell>
                        <TableCell className="font-mono text-xs">{fmtDateTime(a.openedAt)}</TableCell>
                        <TableCell className="font-mono text-xs">
                          {fmtDateTime(a.lastOccurrenceAt)}
                          {a.occurrences > 1 ? <span className="text-muted-foreground"> · {a.occurrences}×</span> : null}
                        </TableCell>
                        <TableCell>
                          {a.acknowledgedAt ? (
                            <div className="text-xs">
                              <p>{a.acknowledgedBy}</p>
                              <p className="font-mono text-muted-foreground">{fmtDateTime(a.acknowledgedAt)}</p>
                            </div>
                          ) : (
                            <Button size="sm" variant="outline" disabled={!canAck || ack.isPending} onClick={() => ack.mutate(a.id)}>
                              Reconhecer
                            </Button>
                          )}
                        </TableCell>
                        <TableCell>
                          {a.clearedAt ? <span className="font-mono text-xs">{fmtDateTime(a.clearedAt)}</span> : <Pill tone="danger">Ativo</Pill>}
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
    </>
  );
}
