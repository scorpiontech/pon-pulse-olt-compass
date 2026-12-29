import { useState, type FormEvent } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, UserCheck, UserX } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ROLE_LABEL } from "@/components/olt/app-shell";
import { NewPasswordFields } from "@/components/olt/password-dialog";
import { Empty, PageHeader, Panel, Pill, QueryState } from "@/components/olt/ui";
import { getApi } from "@/lib/olt/client";
import { fmtDateTime } from "@/lib/olt/format";
import { q } from "@/lib/olt/queries";
import { passwordProblem, ROLES, usernameProblem } from "@/lib/olt/types";
import type { Role, UserAccount, UserUpdateInput } from "@/lib/olt/types";

const DESCRIPTION = "Contas de acesso ao painel e o perfil de cada uma: visualizador, operador ou administrador.";

export const Route = createFileRoute("/usuarios")({
  head: () => ({
    meta: [
      { title: "Usuários — GTech OLT Manager" },
      { name: "description", content: DESCRIPTION },
      { property: "og:title", content: "Usuários — GTech OLT Manager" },
      { property: "og:description", content: DESCRIPTION },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: UsersPage,
});

const ROLE_HELP: Record<Role, string> = {
  viewer: "Só consulta: dashboard, ONUs, alarmes e histórico.",
  operator: "Consulta, provisiona ONUs, força descoberta, reconhece alarmes e edita a identificação do cliente.",
  admin: "Tudo do operador, mais desprovisionar, cadastrar VLANs e gerenciar usuários.",
};

function RoleSelect({ id, value, onChange, disabled, label }: { id?: string; value: Role; onChange: (r: Role) => void; disabled?: boolean; label: string }) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as Role)} {...(disabled ? { disabled } : {})}>
      <SelectTrigger {...(id ? { id } : {})} className="h-9 w-full sm:w-44" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {ROLES.map((r) => (
          <SelectItem key={r} value={r}>
            {ROLE_LABEL[r]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function UsersPage() {
  const session = useQuery(q.session());
  if (session.data && session.data.user.role !== "admin")
    return (
      <>
        <PageHeader title="Usuários" />
        <p role="alert" className="rounded-md border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
          Somente administradores gerenciam os usuários do painel.
        </p>
      </>
    );
  return session.data ? <UsersAdmin me={session.data.user.id} /> : null;
}

function UsersAdmin({ me }: { me: string }) {
  const qc = useQueryClient();
  const users = useQuery(q.users());
  const refresh = () => qc.invalidateQueries({ queryKey: ["users"] });

  const [username, setUsername] = useState("");
  const [role, setRole] = useState<Role>("operator");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [resetFor, setResetFor] = useState<UserAccount | null>(null);

  const nameProblem = username === "" ? null : usernameProblem(username);
  const ready = username !== "" && nameProblem === null && passwordProblem(password) === null && repeat === password;

  const create = useMutation({
    mutationFn: () => getApi().createUser({ username, role, password }),
    onSuccess: (u) => {
      toast.success(`Usuário ${u.username} criado como ${ROLE_LABEL[u.role]}.`);
      setUsername("");
      setPassword("");
      setRepeat("");
      void refresh();
    },
    onError: (e) => toast.error(e.message),
  });
  const update = useMutation({
    mutationFn: ({ user, change }: { user: UserAccount; change: UserUpdateInput }) => getApi().updateUser(user.id, change),
    onSuccess: (u, { change }) => {
      toast.success(
        change.role !== undefined ? `${u.username} agora é ${ROLE_LABEL[u.role]}.` : change.active === false ? `${u.username} desativado e desconectado.` : `${u.username} reativado.`,
      );
      void refresh();
    },
    onError: (e) => toast.error(e.message),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (ready) create.mutate();
  };

  return (
    <>
      <PageHeader title="Usuários" description="Cada pessoa da equipe entra com a própria conta. O perfil define o que ela pode fazer no painel." />
      <div className="space-y-5">
        <Panel title="Novo usuário">
          <form onSubmit={submit} className="grid gap-4 p-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1.5">
              <Label htmlFor="us-name">Usuário</Label>
              <Input id="us-name" autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="ex.: joao.silva" value={username} onChange={(e) => setUsername(e.target.value.toLowerCase().replace(/\s/g, ""))} />
              {nameProblem ? <p className="text-xs text-destructive">{nameProblem}</p> : null}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="us-role">Perfil de acesso</Label>
              <RoleSelect id="us-role" label="Perfil de acesso" value={role} onChange={setRole} />
              <p className="text-xs text-muted-foreground">{ROLE_HELP[role]}</p>
            </div>
            <div className="space-y-1.5 sm:col-span-2 sm:grid sm:grid-cols-2 sm:gap-4 sm:space-y-0 [&>p]:sm:col-span-2">
              <NewPasswordFields idPrefix="us" password={password} repeat={repeat} onPassword={setPassword} onRepeat={setRepeat} />
            </div>
            <div className="sm:col-span-2 lg:col-span-4">
              <Button type="submit" className="w-full sm:w-auto" disabled={!ready || create.isPending}>
                {create.isPending ? "Criando…" : "Criar usuário"}
              </Button>
            </div>
          </form>
        </Panel>

        <Panel title="Usuários cadastrados">
          <QueryState query={users} rows={4}>
            {(list) =>
              list.length === 0 ? (
                <Empty>Nenhum usuário cadastrado.</Empty>
              ) : (
                <ul className="divide-y">
                  {list.map((u) => {
                    const self = u.id === me;
                    return (
                      <li key={u.id} data-testid={`user-${u.username}`} className="grid gap-3 p-4 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center">
                        <div className="min-w-0">
                          <p className="flex flex-wrap items-center gap-2">
                            <span className="truncate font-mono text-sm font-medium">{u.username}</span>
                            {self ? <Pill tone="primary">Você</Pill> : null}
                            <Pill tone={u.active ? "success" : "muted"}>{u.active ? "Ativo" : "Desativado"}</Pill>
                          </p>
                          <p className="mt-1 text-xs text-muted-foreground">
                            Último acesso: {u.lastSeenAt ? fmtDateTime(u.lastSeenAt) : "nunca entrou"} · Criado em {fmtDateTime(u.createdAt)}
                          </p>
                        </div>
                        {self ? (
                          <p className="text-xs text-muted-foreground lg:max-w-xs lg:text-right">
                            {ROLE_LABEL[u.role]}. A própria conta só muda de perfil por outro administrador; a senha, em “Alterar minha senha”.
                          </p>
                        ) : (
                          <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
                            <div className="col-span-2">
                              <RoleSelect label={`Perfil de ${u.username}`} value={u.role} disabled={update.isPending} onChange={(r) => r !== u.role && update.mutate({ user: u, change: { role: r } })} />
                            </div>
                            <Button size="sm" variant="outline" className="h-9" onClick={() => setResetFor(u)}>
                              <KeyRound className="size-4" /> Redefinir senha
                            </Button>
                            <Button size="sm" variant="outline" className="h-9" disabled={update.isPending} onClick={() => update.mutate({ user: u, change: { active: !u.active } })}>
                              {u.active ? <UserX className="size-4" /> : <UserCheck className="size-4" />}
                              {u.active ? "Desativar" : "Reativar"}
                            </Button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )
            }
          </QueryState>
        </Panel>

        <Panel title="O que cada perfil pode fazer">
          <dl className="grid gap-4 p-4 sm:grid-cols-3">
            {ROLES.map((r) => (
              <div key={r}>
                <dt className="text-sm font-medium">{ROLE_LABEL[r]}</dt>
                <dd className="mt-1 text-xs text-muted-foreground">{ROLE_HELP[r]}</dd>
              </div>
            ))}
          </dl>
        </Panel>
      </div>
      <ResetPasswordDialog user={resetFor} onClose={() => setResetFor(null)} />
    </>
  );
}

function ResetPasswordDialog({ user, onClose }: { user: UserAccount | null; onClose: () => void }) {
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const close = () => {
    setPassword("");
    setRepeat("");
    reset.reset();
    onClose();
  };
  const reset = useMutation({
    mutationFn: (u: UserAccount) => getApi().updateUser(u.id, { password }),
    onSuccess: (u) => {
      toast.success(`Senha de ${u.username} redefinida. As sessões abertas foram encerradas.`);
      close();
    },
  });
  const ready = passwordProblem(password) === null && repeat === password;
  return (
    <Dialog open={user !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Redefinir senha</DialogTitle>
          <DialogDescription>
            Nova senha para <span className="font-mono">{user?.username}</span>. Quem estiver conectado com esta conta será desconectado.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (user && ready) reset.mutate(user);
          }}
        >
          <NewPasswordFields idPrefix="rs" password={password} repeat={repeat} onPassword={setPassword} onRepeat={setRepeat} />
          {reset.error ? (
            <p role="alert" className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm">
              {reset.error.message}
            </p>
          ) : null}
          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={close}>
              Cancelar
            </Button>
            <Button type="submit" disabled={!ready || reset.isPending}>
              {reset.isPending ? "Salvando…" : "Redefinir senha"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
