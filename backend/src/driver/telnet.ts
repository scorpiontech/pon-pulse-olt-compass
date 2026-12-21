import net from "node:net";
import { DeviceError, TransportError, ValidationError } from "./errors.js";

const IAC = 255;
const DONT = 254;
const DO = 253;
const WONT = 252;
const WILL = 251;
const SB = 250;
const SE = 240;
const OPT_ECHO = 1;
const OPT_SGA = 3;

export interface TelnetOptions {
  host: string;
  port: number;
  username: string;
  password: string;
  timeoutMs: number;
  /** Fim de saída que indica o prompt da CLI. */
  promptPattern?: RegExp;
  loginPattern?: RegExp;
  passwordPattern?: RegExp;
  pagerPattern?: RegExp;
  errorPattern?: RegExp;
}

export const DEFAULT_PATTERNS = {
  prompt: /(?:^|[\r\n])[\w.\-/()\[\] ]{1,64}[>#]\s?$/,
  login: /(?:user ?name|login)\s*:\s*$/i,
  password: /password\s*:\s*$/i,
  pager: /-{2,}\s*more\s*-{2,}\s*$|press any key to continue.*$/i,
  error: /^\s*(?:%|error\b|unknown command|invalid (?:input|command|parameter)|incomplete command|command not found|command executes failed)/im,
} as const;

/** Só caracteres imprimíveis: nenhum comando carrega quebra de linha ou controle. */
export function assertSafeCommand(cmd: string): void {
  if (cmd.length === 0 || cmd.length > 400 || !/^[\x20-\x7e]+$/.test(cmd)) throw new ValidationError("Comando com caracteres não permitidos.");
}

function clean(text: string): string {
  let out = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r\n?/g, "\n").replace(/\0/g, "");
  // Aplica backspaces usados pelo paginador para apagar o próprio aviso.
  while (/[^\n]\x08/.test(out)) out = out.replace(/[^\n]\x08/, "");
  return out.replace(/\x08/g, "");
}

export interface CommandRunner {
  exec(command: string): Promise<string>;
  /** Prompt que encerrou a última resposta: mostra em que modo da CLI a sessão está. */
  lastPrompt?: string;
  close(): void;
}

export class TelnetSession implements CommandRunner {
  private buf = "";
  private waiter: (() => void) | null = null;
  private closed: Error | null = null;
  private pending = Buffer.alloc(0);
  lastPrompt = "";

  private constructor(
    private socket: net.Socket,
    private opts: Required<TelnetOptions>,
  ) {
    socket.on("data", (d: Buffer) => this.onData(d));
    socket.on("error", (e) => this.fail(new TransportError(`Conexão Telnet falhou: ${e.message}`, "closed")));
    socket.on("close", () => this.fail(new TransportError("Conexão Telnet encerrada pela OLT.", "closed")));
  }

  static async connect(options: TelnetOptions): Promise<TelnetSession> {
    const opts: Required<TelnetOptions> = {
      promptPattern: DEFAULT_PATTERNS.prompt,
      loginPattern: DEFAULT_PATTERNS.login,
      passwordPattern: DEFAULT_PATTERNS.password,
      pagerPattern: DEFAULT_PATTERNS.pager,
      errorPattern: DEFAULT_PATTERNS.error,
      ...options,
    };
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.createConnection({ host: opts.host, port: opts.port });
      const timer = setTimeout(() => {
        s.destroy();
        reject(new TransportError("Timeout ao conectar por Telnet.", "connect"));
      }, opts.timeoutMs);
      s.once("connect", () => {
        clearTimeout(timer);
        resolve(s);
      });
      s.once("error", (e) => {
        clearTimeout(timer);
        reject(new TransportError(`Não foi possível conectar por Telnet: ${e.message}`, "connect"));
      });
    });
    socket.setNoDelay(true);
    const session = new TelnetSession(socket, opts);
    try {
      await session.login();
    } catch (e) {
      session.close();
      throw e;
    }
    return session;
  }

  private fail(e: Error) {
    this.closed ??= e;
    this.waiter?.();
  }

  /** Remove a negociação Telnet do fluxo e recusa opções que não usamos. */
  private onData(chunk: Buffer) {
    const data = Buffer.concat([this.pending, chunk]);
    const text: number[] = [];
    let i = 0;
    while (i < data.length) {
      const b = data[i] as number;
      if (b !== IAC) {
        text.push(b);
        i += 1;
        continue;
      }
      const cmd = data[i + 1];
      if (cmd === undefined) break;
      if (cmd === IAC) {
        text.push(IAC);
        i += 2;
      } else if (cmd === DO || cmd === DONT || cmd === WILL || cmd === WONT) {
        const opt = data[i + 2];
        if (opt === undefined) break;
        if (cmd === DO) this.socket.write(Buffer.from([IAC, WONT, opt]));
        if (cmd === WILL) this.socket.write(Buffer.from([IAC, opt === OPT_ECHO || opt === OPT_SGA ? DO : DONT, opt]));
        i += 3;
      } else if (cmd === SB) {
        let end = -1;
        for (let j = i + 2; j < data.length - 1; j++)
          if (data[j] === IAC && data[j + 1] === SE) {
            end = j;
            break;
          }
        if (end < 0) break;
        i = end + 2;
      } else i += 2;
    }
    this.pending = data.subarray(i);
    if (text.length) {
      this.buf += Buffer.from(text).toString("latin1");
      this.waiter?.();
    }
  }

  /** Espera a saída acumulada casar com um dos padrões; devolve qual e o texto consumido. */
  private async waitFor(patterns: RegExp[], deadline: number, sent: boolean): Promise<{ index: number; text: string }> {
    for (;;) {
      const text = clean(this.buf);
      const index = patterns.findIndex((p) => p.test(text));
      if (index >= 0) {
        this.buf = "";
        return { index, text };
      }
      if (this.closed) throw new TransportError(this.closed.message, "closed", sent);
      const left = deadline - Date.now();
      if (left <= 0) throw new TransportError("Timeout aguardando resposta da OLT.", "timeout", sent);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, left);
        const self = this;
        function done() {
          clearTimeout(timer);
          self.waiter = null;
          resolve();
        }
        this.waiter = done;
      });
    }
  }

  private async login() {
    const { loginPattern, passwordPattern, promptPattern, timeoutMs } = this.opts;
    const deadline = Date.now() + timeoutMs;
    let step = await this.waitFor([loginPattern, passwordPattern, promptPattern], deadline, false);
    if (step.index === 0) {
      this.socket.write(`${this.opts.username}\r\n`);
      const next = await this.waitFor([passwordPattern, promptPattern], deadline, false);
      step = { index: next.index + 1, text: next.text };
    }
    if (step.index === 1) {
      this.socket.write(`${this.opts.password}\r\n`);
      const r = await this.waitFor([promptPattern, loginPattern, passwordPattern], deadline, false);
      if (r.index !== 0) throw new TransportError("Login Telnet recusado pela OLT.", "auth");
    }
  }

  /** Responde a um pedido de senha de modo privilegiado (ex.: após "enable"). */
  async execWithSecret(command: string, secret: string): Promise<string> {
    return this.run(command, secret);
  }

  exec(command: string): Promise<string> {
    return this.run(command, null);
  }

  private async run(command: string, secret: string | null): Promise<string> {
    assertSafeCommand(command);
    if (this.closed) throw new TransportError(this.closed.message, "closed", false);
    const { promptPattern, pagerPattern, passwordPattern, errorPattern, timeoutMs } = this.opts;
    this.buf = "";
    this.socket.write(`${command}\r\n`);
    const deadline = Date.now() + timeoutMs;
    let out = "";
    for (;;) {
      const r = await this.waitFor([pagerPattern, promptPattern, ...(secret !== null ? [passwordPattern] : [])], deadline, true);
      if (r.index === 0) {
        out += r.text.replace(pagerPattern, "");
        this.socket.write(" ");
        continue;
      }
      if (r.index === 2) {
        this.socket.write(`${secret}\r\n`);
        secret = null;
        continue;
      }
      out += r.text;
      break;
    }
    const lines = out.split("\n");
    // Remove o eco do comando e a linha final do prompt.
    if (lines[0] !== undefined && lines[0].trim().endsWith(command.trim())) lines.shift();
    this.lastPrompt = (lines.pop() ?? "").trim().slice(0, 64);
    const body = lines.join("\n").replace(/^\n+|\s+$/g, "");
    if (errorPattern.test(body)) throw new DeviceError(`A OLT recusou o comando "${command}": ${body.split("\n").find((l) => l.trim()) ?? ""}`.trim());
    return body;
  }

  close() {
    this.closed ??= new Error("Sessão encerrada.");
    this.socket.destroy();
  }
}
