import { useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { getApi } from "@/lib/olt/client";
import { PASSWORD_MIN_LENGTH, passwordProblem } from "@/lib/olt/types";

/** Nova senha digitada duas vezes; devolve o problema a mostrar, ou null quando pode enviar. */
export function newPasswordProblem(password: string, repeat: string): string | null {
  if (password === "") return null;
  return passwordProblem(password) ?? (repeat !== "" && repeat !== password ? "As senhas não conferem." : null);
}

export function NewPasswordFields({ idPrefix, password, repeat, onPassword, onRepeat }: { idPrefix: string; password: string; repeat: string; onPassword: (v: string) => void; onRepeat: (v: string) => void }) {
  const problem = newPasswordProblem(password, repeat);
  return (
    <>
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-new`}>Nova senha</Label>
        <Input id={`${idPrefix}-new`} type="password" autoComplete="new-password" value={password} onChange={(e) => onPassword(e.target.value)} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-repeat`}>Repita a nova senha</Label>
        <Input id={`${idPrefix}-repeat`} type="password" autoComplete="new-password" value={repeat} onChange={(e) => onRepeat(e.target.value)} />
      </div>
      <p className={problem ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{problem ?? `Mínimo de ${PASSWORD_MIN_LENGTH} caracteres.`}</p>
    </>
  );
}

/** Troca da própria senha: exige a senha atual. */
export function OwnPasswordDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const close = (next: boolean) => {
    if (!next) {
      setCurrent("");
      setPassword("");
      setRepeat("");
      change.reset();
    }
    onOpenChange(next);
  };
  const change = useMutation({
    mutationFn: () => getApi().changeOwnPassword({ currentPassword: current, newPassword: password }),
    onSuccess: () => {
      toast.success("Senha alterada. Outros aparelhos com esta conta foram desconectados.");
      close(false);
    },
  });
  const ready = current !== "" && password !== "" && repeat === password && passwordProblem(password) === null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (ready) change.mutate();
  };
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Alterar minha senha</DialogTitle>
          <DialogDescription>Informe a senha atual e escolha a nova.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="own-current">Senha atual</Label>
            <Input id="own-current" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
          </div>
          <NewPasswordFields idPrefix="own" password={password} repeat={repeat} onPassword={setPassword} onRepeat={setRepeat} />
          {change.error ? (
            <p role="alert" className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm">
              {change.error.message}
            </p>
          ) : null}
          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={() => close(false)}>
              Cancelar
            </Button>
            <Button type="submit" disabled={!ready || change.isPending}>
              {change.isPending ? "Salvando…" : "Salvar senha"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
