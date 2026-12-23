import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Field, PageHeader, Panel, Pill, QueryState, type Tone } from "@/components/olt/ui";
import { fmtBps, fmtDateTime } from "@/lib/olt/format";
import { profileServiceLabel } from "@/lib/olt/types";
import { q } from "@/lib/olt/queries";
import type { Capability, Collector, SystemInfo } from "@/lib/olt/types";

export const Route = createFileRoute("/configuracao")({
  head: () => ({
    meta: [
      { title: "Configuração — GTech OLT Manager" },
      { name: "description", content: "Firmware reportado, uplinks mapeados, capacidades verificadas, saúde dos coletores e perfis homologados." },
      { property: "og:title", content: "Configuração — GTech OLT Manager" },
      { property: "og:description", content: "Firmware reportado, uplinks mapeados, capacidades verificadas, saúde dos coletores e perfis homologados." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: ConfigPage,
});

const CAP: Record<Capability["state"], [Tone, string]> = {
  verified: ["success", "Verificada"],
  simulated: ["primary", "Simulada"],
  unverified: ["warning", "Não verificada"],
  disabled: ["muted", "Bloqueada"],
};
const HEALTH: Record<Collector["health"], [Tone, string]> = {
  ok: ["success", "Saudável"],
  degraded: ["warning", "Degradado"],
  failing: ["danger", "Falhando"],
  disabled: ["muted", "Desativado"],
};
const WRITE: Record<SystemInfo["writeMode"], string> = {
  read_only: "Somente leitura",
  simulated: "Escrita simulada (demonstração)",
  enabled: "Escrita habilitada por operação",
};

function Capabilities({ items, title }: { items: Capability[]; title: string }) {
  return (
    <Panel title={title}>
      <ul className="divide-y">
        {items.map((c) => {
          const [tone, label] = CAP[c.state];
          return (
            <li key={c.id} className="px-4 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm">{c.label}</p>
                <Pill tone={tone}>{label}</Pill>
              </div>
              {c.source ? <p className="mt-0.5 font-mono text-xs text-muted-foreground">{c.source}</p> : null}
              {c.reason ? <p className="mt-0.5 text-xs text-muted-foreground">{c.reason}</p> : null}
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

function ConfigPage() {
  const system = useQuery(q.system());
  const uplinks = useQuery(q.uplinks());
  return (
    <>
      <PageHeader title="Configuração" description="Somente consulta. Credenciais e destinos de rede ficam na configuração protegida do servidor." />
      <QueryState query={system} rows={10}>
        {(s) => (
          <div className="space-y-5">
            <Panel title="OLT">
              <dl className="grid grid-cols-2 gap-4 p-4 md:grid-cols-4">
                <Field label="Nome">{s.olt.name}</Field>
                <Field label="Modelo">{s.olt.model}</Field>
                <Field label="Firmware reportado">
                  <span className="font-mono">{s.olt.firmwareReported}</span>
                </Field>
                <Field label="Revisão de hardware">{s.olt.hardwareRevision ?? "Não identificada"}</Field>
                <Field label="Placas">{s.olt.cards.join(", ")}</Field>
                <Field label="Origem dos dados">{s.mode === "demo" ? "Adaptador de demonstração" : "API local"}</Field>
                <Field label="Modo de escrita">{WRITE[s.writeMode]}</Field>
                <Field label="Retenção">
                  {s.retention.rawDays} dias brutos · {s.retention.aggregateDays} dias agregados
                </Field>
              </dl>
            </Panel>

            <Panel title="Uplinks mapeados">
              <QueryState query={uplinks} rows={2}>
                {(list) => (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Nome</TableHead>
                        <TableHead>Porta física</TableHead>
                        <TableHead>ifIndex</TableHead>
                        <TableHead>Descrição</TableHead>
                        <TableHead>Velocidade</TableHead>
                        <TableHead>Estado</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {list.map((u) => (
                        <TableRow key={u.id}>
                          <TableCell>{u.name}</TableCell>
                          <TableCell>{u.physicalPort}</TableCell>
                          <TableCell className="font-mono">{u.ifIndex}</TableCell>
                          <TableCell className="font-mono">{u.ifDescr}</TableCell>
                          <TableCell>{u.speedBps ? fmtBps(u.speedBps) : "Desconhecida"}</TableCell>
                          <TableCell>{u.operStatus.value === "up" ? <Pill tone="success">Up</Pill> : u.operStatus.value === "down" ? <Pill tone="danger">Down</Pill> : <Pill tone="muted">Sem leitura</Pill>}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </QueryState>
            </Panel>

            <div className="grid gap-5 lg:grid-cols-2">
              <Capabilities title="Capacidades de leitura" items={s.capabilities.filter((c) => c.kind === "read")} />
              <Capabilities title="Capacidades de escrita" items={s.capabilities.filter((c) => c.kind === "write")} />
            </div>

            <Panel title="Coletores">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Coletor</TableHead>
                    <TableHead>Fonte</TableHead>
                    <TableHead>Intervalo</TableHead>
                    <TableHead>Último sucesso</TableHead>
                    <TableHead>Atraso</TableHead>
                    <TableHead>Saúde</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {s.collectors.map((c) => {
                    const [tone, label] = HEALTH[c.health];
                    return (
                      <TableRow key={c.id}>
                        <TableCell>
                          <p>{c.label}</p>
                          {c.detail ? <p className="max-w-md text-xs text-muted-foreground">{c.detail}</p> : null}
                        </TableCell>
                        <TableCell className="text-xs">{c.source}</TableCell>
                        <TableCell className="font-mono text-xs">{c.intervalSeconds > 0 ? `${c.intervalSeconds}s` : "por evento"}</TableCell>
                        <TableCell className="font-mono text-xs">{fmtDateTime(c.lastSuccessAt)}</TableCell>
                        <TableCell className="font-mono text-xs">{c.delaySeconds === null ? "—" : `${c.delaySeconds}s`}</TableCell>
                        <TableCell>
                          <Pill tone={tone}>{label}</Pill>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </Panel>

            <Panel title="Perfis">
              <ul className="divide-y">
                {s.profiles.map((p) => (
                  <li key={p.id} className="px-4 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-medium">
                        {p.name} <span className="font-mono text-muted-foreground">v{p.version}</span>
                      </p>
                      {p.homologation === "approved" ? <Pill tone="success">Homologado</Pill> : <Pill tone="warning">Homologação pendente</Pill>}
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {profileServiceLabel(p)} · Modelos: {p.models.join(", ")}
                      {p.onuType ? ` · autoriza como ${p.onuType}` : ""} · {p.authMode} · VLAN {p.vlan} ({p.vlanMode}), LAN {p.lanPort}
                      {p.lineProfile ? ` · ${p.lineProfile}` : ""}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">{p.homologationNote}</p>
                    <ul className="mt-1.5 space-y-0.5 text-xs text-muted-foreground">
                      {p.versions.map((v) => (
                        <li key={v.version}>
                          <span className="font-mono">v{v.version}</span> · <span className="font-mono">{fmtDateTime(v.at)}</span> · {v.note}
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            </Panel>
          </div>
        )}
      </QueryState>
    </>
  );
}
