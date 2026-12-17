import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Check, CircleDashed, HelpCircle, Loader2, Minus, X } from "lucide-react";
import { Field, OpStatusPill, PageHeader, Panel, Pill, QueryState, STEP_STATUS } from "@/components/olt/ui";
import { ROLE_LABEL } from "@/components/olt/app-shell";
import { fmtDateTime } from "@/lib/olt/format";
import { q } from "@/lib/olt/queries";
import type { CheckState, Operation, OperationCheck, StepStatus } from "@/lib/olt/types";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/operacoes/$opId")({
  head: () => ({
    meta: [
      { title: "Operação — GTech OLT Manager" },
      { name: "description", content: "Progresso por etapa, resultado e auditoria de uma operação na OLT." },
      { property: "og:title", content: "Operação — GTech OLT Manager" },
      { property: "og:description", content: "Progresso por etapa, resultado e auditoria de uma operação na OLT." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: OperationPage,
});

const ICON: Record<StepStatus, typeof Check> = { pending: CircleDashed, running: Loader2, ok: Check, failed: X, skipped: Minus, indeterminate: HelpCircle };
const KIND = { read: "Leitura", write: "Escrita", verify: "Verificação" } as const;
const PERSISTENCE: Record<Operation["persistence"], string> = {
  pending: "Aguardando",
  confirmed: "Confirmada",
  not_confirmed: "Não confirmada",
  not_applicable: "Não se aplica",
};
const RESULT: Record<Operation["status"], string> = {
  queued: "border-border",
  running: "border-info/40 bg-info/10",
  succeeded: "border-success/40 bg-success/10",
  failed: "border-destructive/50 bg-destructive/10",
  needs_review: "border-warning/50 bg-warning/10",
};

const CHECK: Record<CheckState, ["success" | "warning" | "muted", string]> = {
  confirmed: ["success", "Confirmado"],
  not_confirmed: ["warning", "Não confirmado"],
  not_checked: ["muted", "Não verificado"],
  not_applicable: ["muted", "Não se aplica"],
};

function CheckRow({ label, check, testId }: { label: string; check: OperationCheck; testId: string }) {
  const [tone, text] = CHECK[check.state];
  return (
    <li className="px-4 py-3" data-testid={testId}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm">{label}</p>
        <Pill tone={tone}>{text}</Pill>
      </div>
      {check.detail ? <p className="mt-1 text-xs text-muted-foreground">{check.detail}</p> : null}
    </li>
  );
}

function View({ op }: { op: Operation }) {
  return (
    <div className="space-y-5">
      <div role="status" data-testid="operation-result" className={cn("rounded-lg border p-4", RESULT[op.status])}>
        <div className="flex flex-wrap items-center gap-2">
          <OpStatusPill status={op.status} />
          {op.simulated ? <Pill tone="muted">Simulada — nenhum comando enviado à OLT</Pill> : null}
        </div>
        <p className="mt-2 text-sm">{op.summary ?? (op.status === "queued" ? "Aguardando a fila da OLT." : "Executando as etapas em ordem.")}</p>
      </div>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Panel title="Progresso por etapa">
          <ol className="divide-y">
            {op.steps.map((s) => {
              const Icon = ICON[s.status];
              const [tone, label] = STEP_STATUS[s.status];
              return (
                <li key={s.index} className="flex gap-3 px-4 py-3">
                  <Icon className={cn("mt-0.5 size-4 shrink-0", s.status === "running" && "animate-spin text-info", s.status === "ok" && "text-success", s.status === "failed" && "text-destructive", s.status === "indeterminate" && "text-warning", (s.status === "pending" || s.status === "skipped") && "text-muted-foreground")} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="min-w-0 flex-1 text-sm">
                        {s.index}. {s.name}
                      </p>
                      <Pill tone="muted">{KIND[s.kind]}</Pill>
                      <Pill tone={tone}>{label}</Pill>
                    </div>
                    {s.command ? <code className="mt-1 block break-all font-mono text-xs text-muted-foreground">{s.command}</code> : null}
                    {s.detail ? <p className="mt-1 text-xs text-muted-foreground">{s.detail}</p> : null}
                    {s.finishedAt ? <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">{fmtDateTime(s.finishedAt)}</p> : null}
                  </div>
                </li>
              );
            })}
          </ol>
        </Panel>

        <div className="space-y-5">
          <Panel title="Verificações">
            <ul className="divide-y">
              <CheckRow label={op.kind === "provision" ? "Serviço configurado na OLT" : "Remoção dos vínculos na OLT"} check={op.checks.service} testId="check-service" />
              <CheckRow label="Ativação óptica da ONU" check={op.checks.opticalActivation} testId="check-optical" />
              <CheckRow label="Teste PPPoE" check={op.checks.pppoe} testId="check-pppoe" />
            </ul>
            <p className="border-t px-4 py-2.5 text-xs text-muted-foreground">Cada item é conferido em separado: serviço configurado não significa ONU ativa nem sessão PPPoE estabelecida.</p>
          </Panel>

          {op.recovery ? (
            <Panel title="Registro para recuperação">
              <dl className="grid grid-cols-2 gap-4 p-4">
                <Field label="Perfil aplicado">{op.recovery.profile ? `${op.recovery.profile.name} v${op.recovery.profile.version}` : "Sem perfil associado"}</Field>
                <Field label="Registrado em">
                  <span className="font-mono text-xs">{fmtDateTime(op.recovery.recordedAt)}</span>
                </Field>
              </dl>
              <ul className="list-inside list-disc space-y-1 break-words border-t p-4 text-sm">
                {op.recovery.settings.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </Panel>
          ) : null}

          <Panel title="Alterações já aplicadas">
            {op.appliedChanges.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">Nenhuma alteração aplicada{op.finishedAt ? "." : " até agora."}</p>
            ) : (
              <ul className="list-inside list-disc space-y-1 p-4 text-sm">
                {op.appliedChanges.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            )}
            {op.status === "failed" || op.status === "needs_review" ? (
              <p className="border-t px-4 py-2.5 text-xs text-warning">As alterações acima permanecem até a reconciliação por leitura; não repita a operação às cegas.</p>
            ) : null}
          </Panel>

          <Panel title="Auditoria">
            <dl className="grid grid-cols-2 gap-4 p-4">
              <Field label="Ação">{op.kind === "provision" ? "Provisionar" : "Desprovisionar"}</Field>
              <Field label="Solicitante">
                {op.requestedBy.name} <span className="text-muted-foreground">({ROLE_LABEL[op.requestedBy.role]})</span>
              </Field>
              <Field label="Alvo">
                <span className="font-mono text-xs">
                  {op.target.serial} · {op.target.ponLabel}:{op.target.onuId}
                </span>
              </Field>
              <Field label="Perfil">
                {op.profile ? `${op.profile.name} v${op.profile.version}` : "—"}
              </Field>
              <Field label="Solicitada em">
                <span className="font-mono text-xs">{fmtDateTime(op.createdAt)}</span>
              </Field>
              <Field label="Encerrada em">
                <span className="font-mono text-xs">{fmtDateTime(op.finishedAt)}</span>
              </Field>
              <Field label="Persistência">{PERSISTENCE[op.persistence]}</Field>
              <Field label="Chave de idempotência">
                <span className="break-all font-mono text-xs">{op.idempotencyKey}</span>
              </Field>
            </dl>
            <div className="border-t p-4">
              <p className="text-xs text-muted-foreground">Pré-condições validadas</p>
              <ul className="mt-1 list-inside list-disc text-sm">
                {op.preconditions.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}

function OperationPage() {
  const { opId } = Route.useParams();
  const op = useQuery(q.operation(opId));
  return (
    <>
      <Link to="/operacoes" className="mb-3 inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Operações
      </Link>
      <PageHeader title={`Operação ${opId}`} />
      <QueryState query={op} rows={8}>
        {(o) => <View op={o} />}
      </QueryState>
    </>
  );
}
