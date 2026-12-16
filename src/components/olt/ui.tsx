import type { ReactNode } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { IS_DEMO } from "@/lib/olt/client";
import { fmtDateTime, QUALITY_LABEL } from "@/lib/olt/format";
import type {
  AlarmSeverity,
  Metric,
  OnuStatus,
  OperationStatus,
  OpticalLevel,
  Quality,
  StepStatus,
} from "@/lib/olt/types";

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {description ? <p className="mt-1 text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

export function Panel({ title, aside, children, className }: { title?: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("rounded-lg border bg-card", className)}>
      {title || aside ? (
        <header className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5">
          <h2 className="text-sm font-semibold">{title}</h2>
          {aside}
        </header>
      ) : null}
      {children}
    </section>
  );
}

/** Carregando, falha da API ou conteúdo. No modo real a falha nunca vira dado sintético. */
export function QueryState<T>({ query, children, rows = 4 }: { query: UseQueryResult<T>; children: (data: T) => ReactNode; rows?: number }) {
  if (query.data !== undefined) return <>{children(query.data)}</>;
  if (query.isError)
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-destructive/50 bg-destructive/10 p-4 text-sm">
        <AlertTriangle className="size-4 shrink-0 text-destructive" />
        <div className="min-w-0 flex-1">
          <p className="font-semibold">{IS_DEMO ? "Falha no adaptador de demonstração" : "Falha da API"}</p>
          <p className="text-muted-foreground">{query.error instanceof Error ? query.error.message : "Erro desconhecido."}</p>
        </div>
        <Button size="sm" variant="outline" onClick={() => void query.refetch()}>
          <RefreshCw className="size-3.5" /> Tentar novamente
        </Button>
      </div>
    );
  return (
    <div className="space-y-2 p-4" aria-busy="true" aria-label="Carregando">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-7 w-full" />
      ))}
    </div>
  );
}

const TONE = {
  success: "border-success/40 bg-success/10 text-success",
  warning: "border-warning/40 bg-warning/10 text-warning",
  danger: "border-destructive/50 bg-destructive/15 text-destructive",
  info: "border-info/40 bg-info/10 text-info",
  unknown: "border-unknown/40 bg-unknown/10 text-unknown",
  muted: "border-border bg-muted text-muted-foreground",
  primary: "border-primary/40 bg-primary/10 text-primary",
} as const;
export type Tone = keyof typeof TONE;

export function Pill({ tone, children, className }: { tone: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1 whitespace-nowrap rounded border px-1.5 py-0.5 text-xs font-medium", TONE[tone], className)}>
      {children}
    </span>
  );
}

const QUALITY_TONE: Record<Quality, Tone> = { available: "success", stale: "warning", unavailable: "danger", unsupported: "muted" };
export function QualityPill({ quality }: { quality: Quality }) {
  return <Pill tone={QUALITY_TONE[quality]}>{QUALITY_LABEL[quality]}</Pill>;
}

const STATUS: Record<OnuStatus, [Tone, string]> = { online: ["success", "Online"], offline: ["danger", "Offline"], unknown: ["unknown", "Desconhecido"] };
export function OnuStatusPill({ status }: { status: OnuStatus }) {
  const [tone, label] = STATUS[status];
  return <Pill tone={tone}>{label}</Pill>;
}

const SEVERITY: Record<AlarmSeverity, [Tone, string]> = { critical: ["danger", "Crítico"], major: ["warning", "Maior"], minor: ["info", "Menor"], warning: ["muted", "Aviso"] };
export function SeverityPill({ severity }: { severity: AlarmSeverity }) {
  const [tone, label] = SEVERITY[severity];
  return <Pill tone={tone}>{label}</Pill>;
}

export const OP_STATUS: Record<OperationStatus, [Tone, string]> = {
  queued: ["muted", "Na fila"],
  running: ["info", "Em andamento"],
  succeeded: ["success", "Sucesso"],
  failed: ["danger", "Falha"],
  needs_review: ["warning", "Requer revisão"],
};
export function OpStatusPill({ status }: { status: OperationStatus }) {
  const [tone, label] = OP_STATUS[status];
  return <Pill tone={tone}>{label}</Pill>;
}

export const STEP_STATUS: Record<StepStatus, [Tone, string]> = {
  pending: ["muted", "Pendente"],
  running: ["info", "Executando"],
  ok: ["success", "Concluída"],
  failed: ["danger", "Falhou"],
  skipped: ["muted", "Não executada"],
  indeterminate: ["warning", "Indeterminada"],
};

const LEVEL: Record<OpticalLevel, string> = { ok: "", warning: "text-warning", critical: "text-destructive" };

/**
 * Valor de uma leitura. Sem valor mostra "—" com o motivo; nunca 0.
 * Leituras desatualizadas mantêm o último valor, marcadas.
 */
export function MetricValue<T>({ metric, format, level, className }: { metric: Metric<T>; format: (v: T) => string; level?: OpticalLevel | null; className?: string }) {
  const hasValue = metric.value !== null;
  const flagged = metric.quality !== "available";
  const body = (
    <span className={cn("font-mono", !hasValue && "text-muted-foreground", metric.quality === "stale" && "text-warning/90", hasValue && level ? LEVEL[level] : "", flagged && "cursor-help underline decoration-dotted underline-offset-4", className)}>
      {hasValue ? format(metric.value as T) : "—"}
      {metric.quality === "stale" ? "*" : ""}
    </span>
  );
  if (!flagged) return body;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{body}</TooltipTrigger>
      <TooltipContent className="max-w-xs text-xs">
        <p className="font-semibold">{QUALITY_LABEL[metric.quality]}</p>
        {metric.reason ? <p>{metric.reason}</p> : null}
        <p>Última amostra válida: {fmtDateTime(metric.lastValidAt)}</p>
      </TooltipContent>
    </Tooltip>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="px-4 py-8 text-center text-sm text-muted-foreground">{children}</p>;
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-sm">{children}</dd>
    </div>
  );
}

export function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-2.5 text-sm text-muted-foreground">
      <span>
        {from}–{Math.min(page * pageSize, total)} de {total}
      </span>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Anterior
        </Button>
        <span className="font-mono text-xs">
          {page}/{pages}
        </span>
        <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => onPage(page + 1)}>
          Próxima
        </Button>
      </div>
    </div>
  );
}
