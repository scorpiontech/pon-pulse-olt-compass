import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { getApi } from "@/lib/olt/client";
import { q } from "@/lib/olt/queries";

/** Login local do modo real. Usuários são criados por procedimento administrativo no servidor. */
export function LoginScreen() {
  const qc = useQueryClient();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const login = useMutation({
    mutationFn: () => getApi().createSession({ username: username.trim(), password }),
    onSuccess: (session) => {
      setPassword("");
      qc.setQueryData(q.session().queryKey, session);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (username.trim() && password) login.mutate();
  };

  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <form onSubmit={submit} className="w-full max-w-sm rounded-lg border bg-card p-6">
        <h1 className="text-lg font-semibold tracking-tight">GTech OLT Manager</h1>
        <p className="mt-1 text-sm text-muted-foreground">Acesso restrito à rede administrativa.</p>
        <div className="mt-5 space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="login-user">Usuário</Label>
            <Input id="login-user" autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={(e) => setUsername(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="login-pass">Senha</Label>
            <Input id="login-pass" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          {login.error ? (
            <p role="alert" className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm">
              {login.error.message}
            </p>
          ) : null}
          <Button type="submit" className="w-full" disabled={login.isPending || !username.trim() || !password}>
            {login.isPending ? "Entrando…" : "Entrar"}
          </Button>
        </div>
      </form>
    </div>
  );
}
