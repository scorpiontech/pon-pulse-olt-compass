/**
 * Fila por OLT para tudo que usa a sessão Telnet: uma tarefa por vez. Pedidos de
 * operador (prioridade alta) passam à frente da varredura em lote, sem interromper
 * a tarefa que já está em voo.
 */
export class OltQueue {
  private high: (() => Promise<void>)[] = [];
  private low: (() => Promise<void>)[] = [];
  private running = false;

  get pending(): number {
    return this.high.length + this.low.length;
  }

  push<T>(priority: "high" | "low", task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      (priority === "high" ? this.high : this.low).push(() => task().then(resolve, reject));
      void this.drain();
    });
  }

  private async drain() {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const next = this.high.shift() ?? this.low.shift();
        if (!next) break;
        await next();
      }
    } finally {
      this.running = false;
    }
  }
}
