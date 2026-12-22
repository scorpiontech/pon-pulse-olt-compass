import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PageHeader, Panel, Pill, QueryState } from "@/components/olt/ui";
import { getApi } from "@/lib/olt/client";
import { q } from "@/lib/olt/queries";
import { serviceVlanProblem } from "@/lib/olt/types";
import type { PonPort, ServiceVlan, ServiceVlanInput } from "@/lib/olt/types";

const DESCRIPTION = "VLAN de serviço de cada porta PON e VLANs coringa usadas no provisionamento das ONUs.";

export const Route = createFileRoute("/vlans")({
  head: () => ({
    meta: [
      { title: "VLANs — GTech OLT Manager" },
      { name: "description", content: DESCRIPTION },
      { property: "og:title", content: "VLANs — GTech OLT Manager" },
      { property: "og:description", content: DESCRIPTION },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: VlansPage,
});

const ANY_PON = "coringa";

function VlansPage() {
  const qc = useQueryClient();
  const session = useQuery(q.session());
  const pons = useQuery(q.pons());
  const vlans = useQuery(q.vlans());
  const isAdmin = session.data?.user.role === "admin";

  const [vlan, setVlan] = useState("");
  const [pon, setPon] = useState<string>();
  const [description, setDescription] = useState("");
  const [first, setFirst] = useState("");

  const input: ServiceVlanInput | null = pon ? { vlan: Number(vlan), description, ponId: pon === ANY_PON ? null : pon } : null;
  const problem = vlan === "" ? null : serviceVlanProblem(input ?? { vlan: Number(vlan), description, ponId: null });
  const refresh = () => qc.invalidateQueries({ queryKey: ["vlans"] });

  const create = useMutation({
    mutationFn: (i: ServiceVlanInput) => getApi().createVlan(i),
    onSuccess: (v) => {
      toast.success(`VLAN ${v.vlan} cadastrada${v.ponLabel ? ` para a PON ${v.ponLabel}` : " como coringa"}.`);
      setVlan("");
      setDescription("");
      void refresh();
    },
    onError: (e) => toast.error(e.message),
  });
  const remove = useMutation({
    mutationFn: (v: ServiceVlan) => getApi().deleteVlan(v.id),
    onSuccess: (_r, v) => {
      toast.success(`VLAN ${v.vlan} removida do cadastro.`);
      void refresh();
    },
    onError: (e) => toast.error(e.message),
  });

  // Sequência: primeira VLAN na PON 1, a seguinte na PON 2... só nas portas ainda sem VLAN.
  const firstVlan = Number(first);
  const missing = (pons.data ?? []).filter((p) => !(vlans.data ?? []).some((v) => v.ponId === p.id));
  const sequence = missing.map((p) => ({ pon: p, vlan: firstVlan + p.number - 1 }));
  const sequenceOk = first !== "" && sequence.length > 0 && sequence.every((s) => serviceVlanProblem({ vlan: s.vlan, description: "", ponId: s.pon.id }) === null);
  const fill = useMutation({
    mutationFn: async (items: { pon: PonPort; vlan: number }[]) => {
      for (const s of items) await getApi().createVlan({ vlan: s.vlan, description: `Clientes da ${s.pon.name}`, ponId: s.pon.id });
      return items.length;
    },
    onSuccess: (n) => {
      toast.success(n === 1 ? "VLAN cadastrada na porta que faltava." : `${n} VLANs cadastradas, uma por porta PON.`);
      setFirst("");
    },
    onError: (e) => toast.error(e.message),
    onSettled: () => void refresh(),
  });

  return (
    <>
      <PageHeader
        title="VLANs"
        description="VLAN de serviço de cada porta PON. O provisionamento sugere a VLAN da porta onde a ONU foi descoberta; as coringas valem em qualquer PON."
      />
      <div className="space-y-5">
        <p className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          Cadastro do painel: nada aqui cria ou altera VLAN na OLT nem no uplink. Remover uma VLAN não mexe nas ONUs já provisionadas.
          {isAdmin ? "" : " Somente administradores alteram este cadastro."}
        </p>

        {isAdmin ? (
          <Panel title="Cadastrar VLAN">
            <form
              className="grid gap-4 p-4 md:grid-cols-[8rem_minmax(0,1fr)_minmax(0,1.5fr)_auto] md:items-end"
              onSubmit={(e) => {
                e.preventDefault();
                if (input && !problem) create.mutate(input);
              }}
            >
              <div className="space-y-1.5">
                <Label htmlFor="vl-vlan">VLAN</Label>
                <Input id="vl-vlan" className="font-mono" inputMode="numeric" placeholder="3001" value={vlan} onChange={(e) => setVlan(e.target.value.replace(/\D/g, "").slice(0, 4))} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="vl-pon">Porta PON</Label>
                <Select {...(pon ? { value: pon } : {})} onValueChange={setPon}>
                  <SelectTrigger id="vl-pon" aria-label="Porta PON">
                    <SelectValue placeholder="Selecione a porta" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ANY_PON}>Qualquer PON (coringa)</SelectItem>
                    {(pons.data ?? []).map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name} · {p.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="vl-description">Descrição</Label>
                <Input id="vl-description" maxLength={80} placeholder="Opcional: ex. equipamento novo ou resetado" value={description} onChange={(e) => setDescription(e.target.value)} />
              </div>
              <Button type="submit" disabled={!input || vlan === "" || problem !== null || create.isPending}>
                {create.isPending ? "Cadastrando…" : "Cadastrar"}
              </Button>
              {problem ? <p className="text-xs text-destructive md:col-span-4">{problem}</p> : null}
            </form>
            {missing.length > 0 ? (
              <form
                className="flex flex-wrap items-end gap-4 border-t p-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (sequenceOk) fill.mutate(sequence);
                }}
              >
                <div className="space-y-1.5">
                  <Label htmlFor="vl-first">Preencher em sequência a partir da VLAN</Label>
                  <Input id="vl-first" className="w-32 font-mono" inputMode="numeric" placeholder="3001" value={first} onChange={(e) => setFirst(e.target.value.replace(/\D/g, "").slice(0, 4))} />
                </div>
                <Button type="submit" variant="outline" disabled={!sequenceOk || fill.isPending}>
                  {fill.isPending ? "Cadastrando…" : missing.length === 1 ? "Cadastrar na porta sem VLAN" : `Cadastrar nas ${missing.length} portas sem VLAN`}
                </Button>
                <p className="basis-full text-xs text-muted-foreground">
                  {sequenceOk
                    ? `Será cadastrado: ${sequence[0]?.pon.name} = ${sequence[0]?.vlan}${sequence.length > 1 ? ` … ${sequence[sequence.length - 1]?.pon.name} = ${sequence[sequence.length - 1]?.vlan}` : ""}.`
                    : "A primeira VLAN vale para a PON 1 e cada porta seguinte recebe a VLAN seguinte (ex.: 3001 na PON 1 até 3016 na PON 16)."}
                </p>
              </form>
            ) : null}
          </Panel>
        ) : null}

        <Panel title="VLANs cadastradas">
          <QueryState query={vlans} rows={6}>
            {(list) => (
              <QueryState query={pons} rows={6}>
                {(ports) => (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Porta PON</TableHead>
                        <TableHead>VLAN</TableHead>
                        <TableHead>Descrição</TableHead>
                        <TableHead className="w-0" />
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {ports.flatMap((p) => {
                        const own = list.filter((v) => v.ponId === p.id);
                        if (own.length === 0)
                          return [
                            <TableRow key={p.id}>
                              <TableCell>
                                {p.name} <span className="font-mono text-xs text-muted-foreground">{p.label}</span>
                              </TableCell>
                              <TableCell colSpan={3} className="text-xs text-warning">
                                Sem VLAN cadastrada: o provisionamento usa a VLAN do perfil.
                              </TableCell>
                            </TableRow>,
                          ];
                        return own.map((v) => <VlanRow key={v.id} v={v} where={<>{p.name} <span className="font-mono text-xs text-muted-foreground">{p.label}</span></>} isAdmin={isAdmin} busy={remove.isPending} onRemove={() => remove.mutate(v)} />);
                      })}
                      {list
                        .filter((v) => v.ponId === null)
                        .map((v) => (
                          <VlanRow key={v.id} v={v} where={<Pill tone="primary">Qualquer PON (coringa)</Pill>} isAdmin={isAdmin} busy={remove.isPending} onRemove={() => remove.mutate(v)} />
                        ))}
                    </TableBody>
                  </Table>
                )}
              </QueryState>
            )}
          </QueryState>
        </Panel>
      </div>
    </>
  );
}

function VlanRow({ v, where, isAdmin, busy, onRemove }: { v: ServiceVlan; where: React.ReactNode; isAdmin: boolean; busy: boolean; onRemove: () => void }) {
  return (
    <TableRow data-testid={`vlan-${v.vlan}`}>
      <TableCell>{where}</TableCell>
      <TableCell className="font-mono">{v.vlan}</TableCell>
      <TableCell className="text-muted-foreground">{v.description || "—"}</TableCell>
      <TableCell className="text-right">
        {isAdmin ? (
          <Button size="sm" variant="ghost" aria-label={`Remover VLAN ${v.vlan}`} disabled={busy} onClick={onRemove}>
            <Trash2 className="size-4" /> Remover
          </Button>
        ) : null}
      </TableCell>
    </TableRow>
  );
}
