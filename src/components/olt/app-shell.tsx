import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, FlaskConical, LayoutDashboard, ListChecks, LogOut, Network, Router, Settings } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { LoginScreen } from "@/components/olt/login";
import { ApiError } from "@/lib/olt/errors";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { getApi, IS_DEMO } from "@/lib/olt/client";
import { q } from "@/lib/olt/queries";
import type { Role } from "@/lib/olt/types";

export const ROLE_LABEL: Record<Role, string> = { viewer: "Visualizador", operator: "Operador", admin: "Administrador" };
const DEMO_USER: Record<Role, string> = { viewer: "visualizador", operator: "operador", admin: "admin" };

const NAV = [
  { to: "/", label: "Dashboard", icon: LayoutDashboard },
  { to: "/onus", label: "ONUs", icon: Router },
  { to: "/alarmes", label: "Alarmes", icon: Bell },
  { to: "/operacoes", label: "Operações", icon: ListChecks },
  { to: "/vlans", label: "VLANs", icon: Network },
  { to: "/configuracao", label: "Configuração", icon: Settings },
] as const;

function BrandMark() {
  return (
    <svg viewBox="0 0 32 32" className="size-7 shrink-0" aria-hidden="true">
      <rect width="32" height="32" rx="6" className="fill-secondary" />
      <path d="M6 16h7m0 0 7-8h6m-13 8h13m-13 0 7 8h6" fill="none" className="stroke-primary" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="6" cy="16" r="2.6" className="fill-demo" />
    </svg>
  );
}

function DemoBanner() {
  return (
    <div role="status" className="demo-stripes px-3 py-1">
      <p className="mx-auto flex w-fit max-w-full flex-wrap items-center justify-center gap-x-2 rounded bg-demo px-3 py-0.5 text-center text-xs font-semibold text-demo-foreground">
        <FlaskConical className="size-3.5 shrink-0" />
        <span className="uppercase tracking-wider">Modo demonstração</span>
        <span className="font-normal">Dados sintéticos. Nenhum comando é enviado à OLT.</span>
      </p>
    </div>
  );
}

function RoleSwitcher() {
  const qc = useQueryClient();
  const session = useQuery(q.session());
  const change = useMutation({
    mutationFn: (role: Role) => getApi().createSession({ username: DEMO_USER[role], password: "demo" }),
    onSuccess: (s) => {
      qc.setQueryData(q.session().queryKey, s);
      toast.success(`Papel simulado: ${ROLE_LABEL[s.user.role]}`);
    },
    onError: (e) => toast.error(e.message),
  });
  const role = session.data?.user.role;
  if (!role) return null;
  if (!IS_DEMO) return <UserMenu name={session.data?.user.name ?? ""} role={role} />;
  return (
    <div className="flex items-center gap-2">
      <span className="hidden text-xs text-muted-foreground sm:inline">Papel simulado</span>
      <Select value={role} onValueChange={(v) => change.mutate(v as Role)}>
        <SelectTrigger className="h-8 w-40" aria-label="Papel simulado">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {(Object.keys(ROLE_LABEL) as Role[]).map((r) => (
            <SelectItem key={r} value={r}>
              {ROLE_LABEL[r]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function UserMenu({ name, role }: { name: string; role: Role }) {
  const qc = useQueryClient();
  const logout = useMutation({
    mutationFn: () => getApi().deleteSession(),
    // Limpa tudo o que estava em memória; a sessão é consultada de novo e cai no login.
    onSettled: () => qc.resetQueries(),
  });
  return (
    <div className="flex items-center gap-3">
      <span className="text-xs text-muted-foreground">
        <span className="text-foreground">{name}</span> · {ROLE_LABEL[role]}
      </span>
      <Button size="sm" variant="outline" disabled={logout.isPending} onClick={() => logout.mutate()}>
        <LogOut className="size-3.5" /> Sair
      </Button>
    </div>
  );
}

/** No modo real nada é exibido sem sessão válida; a permissão em si é validada no servidor. */
function SessionGate({ children }: { children: ReactNode }) {
  const session = useQuery(q.session());
  if (IS_DEMO || session.data) return <>{children}</>;
  if (session.isPending) return <p className="p-8 text-center text-sm text-muted-foreground">Carregando…</p>;
  if (session.error instanceof ApiError && session.error.status === 401) return <LoginScreen />;
  return (
    <div role="alert" className="mx-auto mt-16 max-w-md rounded-lg border border-destructive/50 bg-destructive/10 p-5 text-sm">
      <p className="font-semibold">Falha da API</p>
      <p className="mt-1 text-muted-foreground">{session.error?.message ?? "Erro desconhecido."}</p>
      <Button className="mt-4" size="sm" variant="outline" onClick={() => void session.refetch()}>
        Tentar novamente
      </Button>
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  return (
    <SessionGate>
      <Shell>{children}</Shell>
    </SessionGate>
  );
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col">
      {IS_DEMO ? <DemoBanner /> : null}
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <aside className="shrink-0 border-b bg-sidebar md:w-56 md:border-b-0 md:border-r">
          <div className="flex items-center gap-2.5 px-4 py-3">
            <BrandMark />
            <div className="min-w-0 leading-tight">
              <p className="truncate text-sm font-semibold">GTech OLT Manager</p>
              <p className="truncate font-mono text-[11px] text-muted-foreground">AN6001-G16 · RP1300-IB</p>
            </div>
          </div>
          <nav aria-label="Seções" className="flex gap-1 overflow-x-auto px-2 pb-2 md:flex-col md:overflow-visible">
            {NAV.map(({ to, label, icon: Icon }) => (
              <Link
                key={to}
                to={to}
                activeOptions={{ exact: to === "/" }}
                className="flex shrink-0 items-center gap-2.5 rounded-md px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                activeProps={{ className: "bg-sidebar-accent text-sidebar-accent-foreground font-medium" }}
              >
                <Icon className="size-4" />
                {label}
              </Link>
            ))}
          </nav>
        </aside>
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 md:px-6">
            <p className="text-xs text-muted-foreground">
              Horários em America/Sao_Paulo
            </p>
            <RoleSwitcher />
          </header>
          <main className="min-w-0 flex-1 px-4 py-5 md:px-6">{children}</main>
        </div>
      </div>
    </div>
  );
}
