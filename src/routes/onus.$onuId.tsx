import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { onuLabelProblem } from "@/lib/olt/types";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { OpticsChart } from "@/components/olt/charts";
import { Field, MetricValue, OnuStatusPill, PageHeader, Panel, Pill, QualityPill, QueryState } from "@/components/olt/ui";
import { getApi } from "@/lib/olt/client";
import { fmtDateTime, fmtDbm } from "@/lib/olt/format";
import { q } from "@/lib/olt/queries";
import type { Metric, OnuDetail, OpticalLevel } from "@/lib/olt/types";

type Periodo = "24h" | "7d" | "30d";
interface Search {
  periodo?: Periodo;
}

export const Route = createFileRoute("/onus/$onuId")({
  validateSearch: (s: Record<string, unknown>): Search => {
    const p = s["periodo"];
    return p === "24h" || p === "7d" || p === "30d" ? { periodo: p } : {};
  },
  head: () => ({
    meta: [
      { title: "Detalhe da ONU — GTech OLT Manager" },
      { name: "description", content: "Histórico de potência óptica, eventos e perfil de uma ONU." },
      { property: "og:title", content: "Detalhe da ONU — GTech OLT Manager" },
      { property: "og:description", content: "Histórico de potência óptica, eventos e perfil de uma ONU." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: OnuPage,
});

function Reading({ label, hint, metric, level }: { label: string; hint: string; metric: Metric<number>; level?: OpticalLevel | null }) {
  return (
    <div className="rounded-md border bg-background p-3">
      <div className="flex items-start justify-between gap-2">
        <p className="text-xs font-medium">{label}</p>
        <QualityPill quality={metric.quality} />
      </div>
      <p className="mt-2 text-xl font-semibold leading-none">
        <MetricValue metric={metric} format={fmtDbm} level={level ?? null} />
      </p>
      <p className="mt-2 text-[11px] text-muted-foreground">{hint}</p>
      {metric.quality !== "available" ? (
        <p className="mt-1 text-[11px] text-muted-foreground">
          {metric.reason} {metric.lastValidAt ? `Última amostra válida: ${fmtDateTime(metric.lastValidAt)}.` : ""}
        </p>
      ) : null}
    </div>
  );
}

function Detail({ onu }: { onu: OnuDetail }) {
  const { periodo = "24h" } = Route.useSearch();
  const navigate = Route.useNavigate();
  const qc = useQueryClient();
  const session = useQuery(q.session());
  const optics = useQuery(q.optics(onu.id, periodo));
  const role = session.data?.user.role;
  const refresh = useMutation({
    mutationFn: () => getApi().refreshOnuOptics(onu.id),
    onSuccess: (r) => {
      if (r.status === "completed") toast.success("Leitura óptica atualizada.");
      else toast.warning(`Coleta sem leitura: ${r.reason ?? "motivo não informado"}`);
      void qc.invalidateQueries({ queryKey: ["onu", onu.id] });
      void qc.invalidateQueries({ queryKey: ["onus"] });
    },
    onError: (e) => toast.error(e.message),
  });
  const [editing, setEditing] = useState(false);
  const [label, setLabel] = useState(onu.label);
  const saveLabel = useMutation({
    mutationFn: () => getApi().updateOnuLabel(onu.id, label),
    onSuccess: () => {
      setEditing(false);
      toast.success("Identificação salva.");
      void qc.invalidateQueries({ queryKey: ["onu", onu.id] });
      void qc.invalidateQueries({ queryKey: ["onus"] });
    },
    onError: (e) => toast.error(e.message),
  });
  const t = onu.thresholds;

  return (
    <div className="space-y-5">
      <Panel
        title="Potência óptica atual"
        aside={
          <div className="flex flex-wrap items-center gap-2">
            {role === "viewer" ? <span className="text-xs text-muted-foreground">Coleta sob demanda indisponível para visualizador</span> : null}
            <Button size="sm" variant="outline" disabled={refresh.isPending || role === "viewer" || !role} onClick={() => refresh.mutate()}>
              <RefreshCw className={refresh.isPending ? "size-3.5 animate-spin" : "size-3.5"} />
              {refresh.isPending ? "Na fila da OLT…" : "Coletar óptica agora"}
            </Button>
          </div>
        }
      >
        <div className="grid gap-3 p-3 md:grid-cols-3">
          <Reading label="RX da ONU" hint={`Medido na ONU (descida). Limites: aviso ${fmtDbm(t.rxOnuWarnDbm)}, crítico ${fmtDbm(t.rxOnuCritDbm)}.`} metric={onu.rxOnuDbm} level={onu.opticalLevel} />
          <Reading label="RX da OLT" hint={`Medido na OLT para esta ONU (subida). Limites: aviso ${fmtDbm(t.rxOltWarnDbm)}, crítico ${fmtDbm(t.rxOltCritDbm)}.`} metric={onu.rxOltDbm} level={onu.opticalLevel} />
          <Reading label="TX da ONU" hint="Potência transmitida pela ONU, quando a fonte informa." metric={onu.txOnuDbm} />
        </div>
      </Panel>

      <Panel
        title="Histórico de potência"
        aside={
          <ToggleGroup
            type="single"
            size="sm"
            variant="outline"
            value={periodo}
            aria-label="Período"
            onValueChange={(v) => {
              if (v) void navigate({ to: ".", search: { periodo: v as Periodo }, replace: true });
            }}
          >
            <ToggleGroupItem value="24h">24h</ToggleGroupItem>
            <ToggleGroupItem value="7d">7 dias</ToggleGroupItem>
            <ToggleGroupItem value="30d">30 dias</ToggleGroupItem>
          </ToggleGroup>
        }
      >
        <QueryState query={optics} rows={6}>
          {(h) => {
            const valid = h.points.filter((p) => p.rxOnuDbm !== null).length;
            return (
              <>
                <OpticsChart data={h} />
                <p className="border-t px-4 py-2.5 text-xs text-muted-foreground">
                  {valid} de {h.points.length} amostras com leitura · passo de {h.stepSeconds / 60} min · trechos sem leitura aparecem como lacuna.
                </p>
              </>
            );
          }}
        </QueryState>
      </Panel>

      <div className="grid gap-5 lg:grid-cols-2">
        <Panel title="Cadastro e perfil" aside={role === "admin" || role === "operator" ? (
          <Button size="sm" variant="outline" disabled={editing} onClick={() => { setLabel(onu.label); setEditing(true); }}>Editar identificação</Button>
        ) : null}>
          {editing ? (
            <form className="space-y-3 border-b p-4" onSubmit={(e) => { e.preventDefault(); if (!onuLabelProblem(label)) saveLabel.mutate(); }}>
              <Label htmlFor="onu-label">Nome do cliente / Descrição</Label>
              <Input id="onu-label" maxLength={200} value={label} onChange={(e) => setLabel(e.target.value)} disabled={saveLabel.isPending} aria-describedby="onu-label-hint" />
              <p id="onu-label-hint" className="text-xs text-muted-foreground">Opcional, até 200 caracteres. Salvo somente no painel, sem alterar a OLT. Deixe vazio para remover.</p>
              <div className="flex gap-2">
                <Button size="sm" type="submit" disabled={saveLabel.isPending || Boolean(onuLabelProblem(label))}>{saveLabel.isPending ? "Salvando…" : "Salvar identificação"}</Button>
                <Button size="sm" type="button" variant="ghost" disabled={saveLabel.isPending} onClick={() => setEditing(false)}>Cancelar</Button>
              </div>
            </form>
          ) : null}
          <dl className="grid grid-cols-2 gap-4 p-4">
            <Field label="Nome do cliente / Descrição"><span className="break-words">{onu.label || "Não informado"}</span></Field>
            <Field label="Modelo">{onu.model}</Field>
            <Field label="PON">
              <span className="font-mono">{onu.ponLabel}</span>
            </Field>
            <Field label="ONU-ID">
              <span className="font-mono">{onu.onuId}</span>
            </Field>
            <Field label="Perfil">
              {onu.profile ? (
                <>
                  {onu.profile.name} <span className="text-muted-foreground">v{onu.profile.version}</span>
                </>
              ) : (
                <span className="text-muted-foreground">Sem perfil associado no painel</span>
              )}
            </Field>
            <Field label="Autenticação">{onu.profile?.authMode ?? "—"}</Field>
            <Field label="Serviço">
              {onu.profile ? `VLAN ${onu.serviceVlan ?? onu.profile.vlan} (${onu.profile.vlanMode}), LAN ${onu.profile.lanPort}` : "—"}
            </Field>
            <Field label="Inventariada em">
              <span className="font-mono text-xs">{fmtDateTime(onu.authorizedAt)}</span>
            </Field>
          </dl>
          <div className="flex flex-wrap items-center gap-3 border-t px-4 py-3">
            {role === "admin" ? (
              <Button asChild size="sm" variant="destructive">
                <Link to="/operacoes" search={{ acao: "desprovisionar", onu: onu.id }}>
                  Desprovisionar
                </Link>
              </Button>
            ) : (
              <>
                <Button size="sm" variant="destructive" disabled>
                  Desprovisionar
                </Button>
                <span className="text-xs text-muted-foreground">Restrito a administradores.</span>
              </>
            )}
          </div>
        </Panel>

        <Panel title="Eventos">
          <ul className="divide-y">
            {onu.events.map((e) => (
              <li key={e.id} className="px-4 py-2.5 text-sm">
                <p>{e.message}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  <span className="font-mono">{fmtDateTime(e.at)}</span> · {e.source}
                </p>
              </li>
            ))}
          </ul>
          <p className="border-t px-4 py-2.5 text-xs text-muted-foreground">
            Endereços: {onu.addressHistory.map((a) => `${a.ponLabel}:${a.onuId} desde ${fmtDateTime(a.from)}`).join("; ")}
          </p>
        </Panel>
      </div>
    </div>
  );
}

function OnuPage() {
  const { onuId } = Route.useParams();
  const onu = useQuery(q.onu(onuId));
  return (
    <>
      <Link to="/onus" className="mb-3 inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> ONUs
      </Link>
      <PageHeader
        title={onu.data ? `ONU ${onu.data.serial}` : "ONU"}
        {...(onu.data ? { description: `${onu.data.ponLabel} · ONU-ID ${onu.data.onuId} · ${onu.data.model}` } : {})}
        actions={
          onu.data ? (
            <>
              <OnuStatusPill status={onu.data.status} />
              {onu.data.statusQuality !== "available" ? <Pill tone="warning">Estado desatualizado</Pill> : null}
            </>
          ) : null
        }
      />
      <QueryState query={onu} rows={8}>
        {(o) => (
          <>
            {o.statusReason ? <p className="mb-4 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">{o.statusReason}</p> : null}
            <Detail onu={o} />
          </>
        )}
      </QueryState>
    </>
  );
}
