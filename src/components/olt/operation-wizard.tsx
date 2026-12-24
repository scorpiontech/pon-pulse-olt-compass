import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, FlaskConical, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, Panel, Pill, QueryState } from "@/components/olt/ui";
import { getApi, IS_DEMO } from "@/lib/olt/client";
import { fmtDateTime } from "@/lib/olt/format";
import { newIdempotencyKey } from "@/lib/olt/idempotency";
import { q } from "@/lib/olt/queries";
import { onuLabelProblem, CUSTOMER_ACCESS_HINTS, CUSTOMER_ACCESS_LABELS, CUSTOMER_ACCESS_PATTERNS, customerAccessProblem, wifiRadioOf, profileServiceLabel, resolveServiceVlan, vlanChoicesFor } from "@/lib/olt/types";
import type { CustomerAccess, DemoOutcome, OperationKind, OperationPreview, OperationPreviewRequest } from "@/lib/olt/types";

const KIND_LABEL: Record<OperationKind, string> = { provision: "Provisionar ONU", deprovision: "Desprovisionar ONU" };
const STEP_KIND = { read: "Leitura", write: "Escrita", verify: "Verificação" } as const;
const EMPTY_CUSTOMER: CustomerAccess = { pppoeUser: "", pppoePassword: "", wifiSsid: "", wifiSsid5g: "", wifiPassword: "" };
const CUSTOMER_FIELDS = Object.keys(CUSTOMER_ACCESS_LABELS) as (keyof CustomerAccess)[];

interface Props {
  kind: OperationKind;
  discoveryId?: string;
  onuId?: string;
  onTarget: (id: string) => void;
  onCancel: () => void;
}

function Section({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <div className="border-b p-4 last:border-b-0">
      <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold">
        <span className="flex size-5 items-center justify-center rounded-full bg-primary font-mono text-[11px] text-primary-foreground">{n}</span>
        {title}
      </h3>
      {children}
    </div>
  );
}

function PreviewView({ p }: { p: OperationPreview }) {
  return (
    <div className="space-y-4" data-testid="operation-preview">
      <dl className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Field label="PON">
          <span className="font-mono">{p.target.ponLabel}</span>
        </Field>
        <Field label="ONU-ID">
          <span className="font-mono">{p.target.onuId}</span>
        </Field>
        <Field label="Serial / PHY-ID">
          <span className="font-mono">{p.target.serial}</span>
        </Field>
        <Field label="Modelo">{p.target.model}</Field>
        <Field label="Perfil">
          {p.profile ? (
            <>
              {p.profile.name} <span className="text-muted-foreground">v{p.profile.version}</span>
            </>
          ) : (
            "Sem perfil associado"
          )}
        </Field>
        <Field label="VLAN">
          <span className="font-mono">{p.vlan ?? "—"}</span>
        </Field>
        <Field label="Prévia válida até">
          <span className="font-mono text-xs">{fmtDateTime(p.expiresAt)}</span>
        </Field>
      </dl>
      <div>
        <p className="text-xs text-muted-foreground">Efeito</p>
        <p className="text-sm">{p.effect}</p>
        <ul className="mt-1 list-inside list-disc text-sm text-muted-foreground">
          {p.services.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
      </div>
      <div className={p.steps.length === 0 ? "hidden" : undefined}>
        <p className="mb-1.5 text-xs text-muted-foreground">Etapas previstas</p>
        <ol className="space-y-1.5">
          {p.steps.map((s, i) => (
            <li key={s.name} className="rounded-md border bg-background px-3 py-2 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs text-muted-foreground">{i + 1}.</span>
                <span className="min-w-0 flex-1">{s.name}</span>
                <Pill tone={s.kind === "write" ? "warning" : "muted"}>{STEP_KIND[s.kind]}</Pill>
              </div>
              {s.command ? <code className="mt-1 block break-all font-mono text-xs text-muted-foreground">{s.command}</code> : null}
            </li>
          ))}
        </ol>
      </div>
      <ul className="space-y-1 text-xs text-muted-foreground">
        {p.warnings.map((w) => (
          <li key={w} className="flex gap-1.5">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" />
            {w}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function OperationWizard({ kind, discoveryId, onuId, onTarget, onCancel }: Props) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const discoveries = useQuery({ ...q.discoveries(), enabled: kind === "provision" });
  const system = useQuery(q.system());
  const vlans = useQuery({ ...q.vlans(), enabled: kind === "provision" });
  const onu = useQuery({ ...q.onu(onuId ?? ""), enabled: kind === "deprovision" && Boolean(onuId) });
  const [serialSearch, setSerialSearch] = useState("");
  const matches = useQuery({
    ...q.onus({ serial: serialSearch.trim(), pageSize: 6 }),
    enabled: kind === "deprovision" && !onuId && serialSearch.trim().length >= 3,
  });
  const [profileChoice, setProfileChoice] = useState<string>();
  const [vlanChoice, setVlanChoice] = useState<number>();
  const [outcome, setOutcome] = useState<DemoOutcome>("success");
  const [confirmSerial, setConfirmSerial] = useState("");
  const [label, setLabel] = useState("");
  // PPPoE e Wi-Fi do cliente ficam só nesta tela até a confirmação; nunca vão na prévia.
  const [customer, setCustomer] = useState<CustomerAccess>(EMPTY_CUSTOMER);
  // A chave de idempotência nasce com a prévia e é reusada em qualquer reenvio.
  const [draft, setDraft] = useState<{ preview: OperationPreview; key: string }>();

  const discovery = discoveries.data?.find((d) => d.id === discoveryId);
  const profiles = system.data?.profiles ?? [];
  const usable = profiles.filter((p) => p.homologation === "approved" && discovery && p.models.includes(discovery.model));
  const profileId = profileChoice ?? usable[0]?.id;
  // VLAN: a da porta PON da descoberta por padrão; as coringas valem em qualquer PON.
  const profile = profiles.find((pr) => pr.id === profileId);
  const choices = discovery && vlans.data ? vlanChoicesFor(vlans.data, discovery.ponId) : [];
  const ponHasVlan = choices.some((v) => v.ponId !== null);
  const vlanOptions = [
    ...choices.filter((v) => v.ponId !== null).map((v) => ({ vlan: v.vlan, text: `${v.vlan} · PON ${v.ponLabel}${v.description ? ` · ${v.description}` : ""}` })),
    ...(!ponHasVlan && profile ? [{ vlan: profile.vlan, text: `${profile.vlan} · VLAN do perfil` }] : []),
    ...choices.filter((v) => v.ponId === null && (ponHasVlan || v.vlan !== profile?.vlan)).map((v) => ({ vlan: v.vlan, text: `${v.vlan} · Coringa${v.description ? ` · ${v.description}` : ""}` })),
  ];
  const vlan = discovery && profile && vlans.data ? (vlanChoice ?? resolveServiceVlan(vlans.data, discovery.ponId, profile.vlan).vlan ?? undefined) : undefined;

  const preview = useMutation({
    mutationFn: (req: OperationPreviewRequest) => getApi().previewOperation(req),
    onSuccess: (p) => setDraft({ preview: p, key: newIdempotencyKey() }),
    onError: (e) => toast.error(e.message),
  });
  const create = useMutation({
    mutationFn: (d: { preview: OperationPreview; key: string }) => {
      const api = getApi();
      api.setDemoOutcome?.(outcome);
      return api.createOperation(
        {
          previewToken: d.preview.previewToken,
          ...(kind === "provision" ? { label: label.trim() } : {}),
          ...(d.preview.requiresSerialConfirmation ? { confirmSerial } : {}),
          ...(d.preview.requiresCustomerAccess ? { customer: radio === "manual" ? { pppoeUser: customer.pppoeUser, pppoePassword: customer.pppoePassword, wifiSsid: "", wifiPassword: "" } : radio === "single_2g" ? { pppoeUser: customer.pppoeUser, pppoePassword: customer.pppoePassword, wifiSsid: customer.wifiSsid, wifiPassword: customer.wifiPassword } : customer } : {}),
        },
        d.key,
      );
    },
    onSuccess: (op) => {
      setCustomer(EMPTY_CUSTOMER);
      void qc.invalidateQueries({ queryKey: ["operations"] });
      void navigate({ to: "/operacoes/$opId", params: { opId: op.id } });
    },
    onError: (e) => toast.error(e.message),
  });

  const reset = () => {
    setDraft(undefined);
    setConfirmSerial("");
  };
  const request: OperationPreviewRequest | null =
    kind === "provision"
      ? discoveryId && profileId
        ? { kind, discoveryId, profileId, ...(vlan !== undefined ? { vlan } : {}) }
        : null
      : onuId
        ? { kind, onuId }
        : null;
  const p = draft?.preview;
  const serialOk = !p?.requiresSerialConfirmation || confirmSerial.trim().toUpperCase() === p.target.serial;
  const radio = profile ? wifiRadioOf(profile.serviceType, profile.wifiRadio) : undefined;
  const customerOk = !p?.requiresCustomerAccess || customerAccessProblem(customer, radio) === null;

  return (
    <Panel
      title={KIND_LABEL[kind]}
      aside={
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancelar
        </Button>
      }
    >
      <Section n={1} title="Alvo">
        {kind === "provision" ? (
          <QueryState query={discoveries} rows={2}>
            {(list) =>
              list.length === 0 ? (
                <p className="text-sm text-muted-foreground">Nenhuma descoberta pendente para provisionar.</p>
              ) : (
                <div className="grid gap-4 md:grid-cols-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="wz-discovery">ONU descoberta</Label>
                    <Select
                      {...(discoveryId ? { value: discoveryId } : {})}
                      onValueChange={(v) => {
                        reset();
                        setProfileChoice(undefined);
                        setVlanChoice(undefined);
                        setLabel("");
                        onTarget(v);
                      }}
                    >
                      <SelectTrigger id="wz-discovery" aria-label="ONU descoberta">
                        <SelectValue placeholder="Selecione uma descoberta" />
                      </SelectTrigger>
                      <SelectContent>
                        {list.map((d) => (
                          <SelectItem key={d.id} value={d.id}>
                            {d.serial} · {d.model} · PON {d.ponLabel}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="wz-profile">Perfil</Label>
                    <Select
                      {...(profileId ? { value: profileId } : {})}
                      disabled={!discovery}
                      onValueChange={(v) => {
                        reset();
                        setProfileChoice(v);
                      }}
                    >
                      <SelectTrigger id="wz-profile" aria-label="Perfil">
                        <SelectValue placeholder={discovery ? "Nenhum perfil compatível" : "Escolha a descoberta primeiro"} />
                      </SelectTrigger>
                      <SelectContent>
                        {profiles.map((pr) => {
                          const why = pr.homologation !== "approved" ? "não homologado" : discovery && !pr.models.includes(discovery.model) ? "modelo incompatível" : null;
                          return (
                            <SelectItem key={pr.id} value={pr.id} disabled={why !== null}>
                              {pr.name} v{pr.version} · {profileServiceLabel(pr)}
                              {why ? ` — ${why}` : ""}
                            </SelectItem>
                          );
                        })}
                      </SelectContent>
                    </Select>
                    {discovery && usable.length === 0 ? (
                      <p className="text-xs text-warning">Nenhum perfil homologado atende o modelo {discovery.model}. A operação fica indisponível.</p>
                    ) : null}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="wz-vlan">VLAN</Label>
                    <Select
                      {...(vlan !== undefined ? { value: String(vlan) } : {})}
                      disabled={vlan === undefined}
                      onValueChange={(v) => {
                        reset();
                        setVlanChoice(Number(v));
                      }}
                    >
                      <SelectTrigger id="wz-vlan" aria-label="VLAN">
                        <SelectValue placeholder={discovery ? "Escolha o perfil primeiro" : "Escolha a descoberta primeiro"} />
                      </SelectTrigger>
                      <SelectContent>
                        {vlanOptions.map((o) => (
                          <SelectItem key={o.vlan} value={String(o.vlan)}>
                            {o.text}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {discovery && vlans.data ? (
                      choices.some((v) => v.vlan === vlan && v.ponId === null) ? (
                        <p className="text-xs text-muted-foreground">VLAN coringa: vale em qualquer porta PON.</p>
                      ) : ponHasVlan ? (
                        <p className="text-xs text-muted-foreground">VLAN da porta PON {discovery.ponLabel}, conforme o cadastro de VLANs.</p>
                      ) : (
                        <p className="text-xs text-warning">A PON {discovery.ponLabel} não tem VLAN cadastrada: vale a VLAN do perfil.</p>
                      )
                    ) : null}
                  </div>
                </div>
              )
            }
          </QueryState>
        ) : onuId ? (
          <QueryState query={onu} rows={2}>
            {(o) => (
              <div className="space-y-3">
                <dl className="grid grid-cols-2 gap-4 md:grid-cols-5">
                  <Field label="PON">
                    <span className="font-mono">{o.ponLabel}</span>
                  </Field>
                  <Field label="ONU-ID">
                    <span className="font-mono">{o.onuId}</span>
                  </Field>
                  <Field label="Serial / PHY-ID">
                    <span className="font-mono">{o.serial}</span>
                  </Field>
                  <Field label="Perfil">
                    {o.profileName ? `${o.profileName} v${o.profileVersion}` : "Sem perfil associado"}
                  </Field>
                  <Field label="Identificação">{o.label || "—"}</Field>
                </dl>
                <p className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">
                  <ShieldAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
                  Desprovisionar interrompe o serviço deste assinante.
                </p>
              </div>
            )}
          </QueryState>
        ) : (
          <div className="space-y-2">
            <Label htmlFor="wz-serial">Localizar ONU por serial</Label>
            <Input id="wz-serial" className="max-w-sm font-mono" placeholder="Digite ao menos 3 caracteres" value={serialSearch} onChange={(e) => setSerialSearch(e.target.value)} />
            {matches.data ? (
              matches.data.items.length === 0 ? (
                <p className="text-sm text-muted-foreground">Nenhuma ONU com esse serial.</p>
              ) : (
                <ul className="max-w-xl divide-y rounded-md border">
                  {matches.data.items.map((o) => (
                    <li key={o.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                      <span className="font-mono">
                        {o.serial} · {o.ponLabel}:{o.onuId}
                      </span>
                      <Button size="sm" variant="outline" onClick={() => onTarget(o.id)}>
                        Selecionar
                      </Button>
                    </li>
                  ))}
                </ul>
              )
            ) : null}
          </div>
        )}
      </Section>

      {kind === "provision" ? (
        <div className="space-y-2 border-b p-4">
          <Label htmlFor="wz-label">Nome do cliente / Descrição</Label>
          <Input id="wz-label" maxLength={200} placeholder="Opcional: nome do cliente ou identificação do local" value={label} onChange={(e) => setLabel(e.target.value)} disabled={create.isPending} />
          <p className="text-xs text-muted-foreground">Até 200 caracteres. Fica no cadastro do painel após o provisionamento, sem enviar comandos de descrição à OLT.</p>
        </div>
      ) : null}

      <Section n={2} title="Prévia (sem escrita)">
        {IS_DEMO ? (
          <div className="mb-4 flex flex-wrap items-center gap-3 rounded-md border border-demo/40 bg-demo/10 px-3 py-2">
            <FlaskConical className="size-4 shrink-0 text-demo" />
            <Label htmlFor="wz-outcome" className="text-sm">
              Resultado simulado
            </Label>
            <Select value={outcome} onValueChange={(v) => setOutcome(v as DemoOutcome)}>
              <SelectTrigger id="wz-outcome" className="h-8 w-72" aria-label="Resultado simulado">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="success">Sucesso</SelectItem>
                <SelectItem value="failure">Falha em uma etapa de escrita</SelectItem>
                <SelectItem value="session_lost">Sessão perdida (estado indeterminado)</SelectItem>
              </SelectContent>
            </Select>
            <span className="text-xs text-muted-foreground">Existe só na demonstração.</span>
          </div>
        ) : null}
        {p ? (
          <PreviewView p={p} />
        ) : (
          <p className="text-sm text-muted-foreground">A prévia mostra alvo, perfil, VLAN e etapas sem enviar nada à OLT. Ela vale por alguns minutos e só para quem a gerou.</p>
        )}
        <div className="mt-4">
          <Button variant={p ? "outline" : "default"} disabled={!request || preview.isPending} onClick={() => request && preview.mutate(request)}>
            {preview.isPending ? "Gerando prévia…" : p ? "Gerar nova prévia" : "Gerar prévia"}
          </Button>
        </div>
      </Section>

      {p ? (
        <Section n={3} title="Confirmação">
          {p.blockedReason ? (
            <p role="alert" className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">
              <ShieldAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
              <span>
                <span className="font-semibold">Operação indisponível.</span> {p.blockedReason}
              </span>
            </p>
          ) : (
            <div className="space-y-3">
              {p.requiresSerialConfirmation ? (
                <div className="space-y-1.5">
                  <Label htmlFor="wz-confirm">Digite o serial {p.target.serial} para confirmar</Label>
                  <Input id="wz-confirm" className="max-w-sm font-mono" autoComplete="off" value={confirmSerial} onChange={(e) => setConfirmSerial(e.target.value)} />
                </div>
              ) : null}
              {p.requiresCustomerAccess ? (
                <fieldset className="space-y-3 rounded-md border p-3">
                  <legend className="px-1 text-sm font-medium">Acesso do cliente</legend>
                  <p className="text-xs text-muted-foreground">
                    {radio === "manual" ? "Informe apenas o acesso PPPoE. O Wi-Fi e a ACL de acesso remoto devem ser preparados na ONT; nenhum comando Wi-Fi será enviado pela OLT." : "Digite o nome de cada banda; a senha do Wi-Fi é compartilhada. A OLT grava estes dados na ONT."} As senhas não ficam guardadas no painel nem aparecem no histórico da operação.
                  </p>
                  <div className="grid gap-3 md:grid-cols-2">
                    {CUSTOMER_FIELDS.filter((f) => radio === "manual" ? !f.startsWith("wifi") : f !== "wifiSsid5g" || radio !== "single_2g").map((f) => {
                      const bad = (customer[f] ?? "") !== "" && !new RegExp(CUSTOMER_ACCESS_PATTERNS[f]).test(customer[f] ?? "");
                      return (
                        <div key={f} className="space-y-1.5">
                          <Label htmlFor={`wz-${f}`}>{CUSTOMER_ACCESS_LABELS[f]}</Label>
                          <Input
                            id={`wz-${f}`}
                            className="font-mono"
                            type={f === "pppoePassword" || f === "wifiPassword" ? "password" : "text"}
                            autoComplete="off"
                            aria-invalid={bad}
                            aria-describedby={`wz-${f}-hint`}
                            value={customer[f] ?? ""}
                            onChange={(e) => setCustomer((c) => ({ ...c, [f]: e.target.value }))}
                          />
                          <p id={`wz-${f}-hint`} className={bad ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
                            {CUSTOMER_ACCESS_HINTS[f]}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                </fieldset>
              ) : null}
              <Button variant={kind === "deprovision" ? "destructive" : "default"} disabled={!serialOk || !customerOk || (kind === "provision" && Boolean(onuLabelProblem(label))) || create.isPending} onClick={() => draft && create.mutate(draft)}>
                {create.isPending ? "Enviando…" : IS_DEMO ? "Confirmar e executar (simulado)" : "Confirmar e executar"}
              </Button>
            </div>
          )}
        </Section>
      ) : null}
    </Panel>
  );
}
