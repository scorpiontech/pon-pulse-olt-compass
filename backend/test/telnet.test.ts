import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { DeviceError, TransportError, ValidationError } from "../src/driver/errors.js";
import { TelnetSession } from "../src/driver/telnet.js";

/** OLT sintética: negociação Telnet, login, eco, paginação, erro e comando que nunca responde. */
function fakeOlt(replies: Record<string, string>) {
  const received: Buffer[] = [];
  const server = net.createServer((sock) => {
    let stage: "user" | "pass" | "cli" = "user";
    let line = "";
    let paging: string[] = [];
    sock.write(Buffer.from([255, 251, 1, 255, 251, 3, 255, 253, 24, 255, 253, 31])); // WILL ECHO, WILL SGA, DO TTYPE, DO NAWS
    sock.write("\r\nUsername: ");
    sock.on("data", (d: Buffer) => {
      received.push(d);
      for (let i = 0; i < d.length; i++) {
        const b = d[i] as number;
        if (b === 255) {
          i += 2; // respostas de negociação (IAC cmd opt): ignoradas
          continue;
        }
        const ch = String.fromCharCode(b);
        if (paging.length && ch === " ") {
          sock.write(`\b\b\b\b\b\b\b\b\b\b${paging.shift()}`);
          sock.write(paging.length ? "--More--" : "\r\nOLT# ");
          continue;
        }
        if (ch === "\n") continue;
        if (ch !== "\r") {
          line += ch;
          if (stage === "user" || stage === "cli") sock.write(ch); // eco
          continue;
        }
        const input = line;
        line = "";
        if (stage === "user") {
          stage = "pass";
          sock.write("\r\nPassword: ");
        } else if (stage === "pass") {
          if (input === "segredo") {
            stage = "cli";
            sock.write("\r\n\r\nOLT# ");
          } else {
            stage = "user";
            sock.write("\r\nLogin failed\r\nUsername: ");
          }
        } else if (input === "show silence") {
          sock.write("\r\n");
        } else if (input === "show paged") {
          paging = ["linha 2\r\nlinha 3\r\n", "linha 4"];
          sock.write("\r\nlinha 1\r\n--More--");
        } else sock.write(`\r\n${replies[input] ?? "% Unknown command."}\r\nOLT# `);
      }
    });
  });
  return new Promise<{ port: number; received: Buffer[]; close: () => void }>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ port: (server.address() as net.AddressInfo).port, received, close: () => server.close() })),
  );
}

describe("sessão Telnet", () => {
  let olt: Awaited<ReturnType<typeof fakeOlt>>;
  let session: TelnetSession | undefined;
  const connect = (password = "segredo", timeoutMs = 1500) => TelnetSession.connect({ host: "127.0.0.1", port: olt.port, username: "admin", password, timeoutMs });
  afterEach(() => {
    session?.close();
    session = undefined;
    olt.close();
  });

  it("negocia opções, faz login e devolve a saída sem eco nem prompt", async () => {
    olt = await fakeOlt({ "show version": "Software Version : RP1300-IB\r\nHardware Version : X1" });
    session = await connect();
    expect(await session.exec("show version")).toBe("Software Version : RP1300-IB\nHardware Version : X1");
    // Recusou TTYPE e NAWS (IAC WONT) e aceitou ECHO (IAC DO).
    const sent = Buffer.concat(olt.received);
    expect(sent.includes(Buffer.from([255, 252, 24]))).toBe(true);
    expect(sent.includes(Buffer.from([255, 252, 31]))).toBe(true);
    expect(sent.includes(Buffer.from([255, 253, 1]))).toBe(true);
  });

  it("junta as páginas de uma resposta paginada", async () => {
    olt = await fakeOlt({});
    session = await connect();
    expect(await session.exec("show paged")).toBe("linha 1\nlinha 2\nlinha 3\nlinha 4");
  });

  it("trata erro do equipamento como erro, não como resposta vazia", async () => {
    olt = await fakeOlt({});
    session = await connect();
    await expect(session.exec("show nada")).rejects.toBeInstanceOf(DeviceError);
  });

  it("\"Command executes failed.\" do RP1300-IB é erro do equipamento", async () => {
    olt = await fakeOlt({ "show onu running-config 1/1/1 1": "onu(1 1 1) not authed.\r\n\r\nCommand executes failed.", "show discovery 1/1": "Command executes success." });
    session = await connect();
    const err = await session.exec("show onu running-config 1/1/1 1").catch((e) => e);
    expect(err).toBeInstanceOf(DeviceError);
    expect((err as Error).message).toContain("not authed");
    expect(await session.exec("show discovery 1/1")).toBe("Command executes success.");
  });

  it("sinaliza timeout depois do envio do comando", async () => {
    olt = await fakeOlt({});
    session = await connect("segredo", 400);
    const err = await session.exec("show silence").catch((e) => e);
    expect(err).toBeInstanceOf(TransportError);
    expect(err).toMatchObject({ kind: "timeout", sent: true });
  });

  it("recusa login inválido", async () => {
    olt = await fakeOlt({});
    await expect(connect("errada")).rejects.toMatchObject({ kind: "auth" });
  });

  it("rejeita comando com quebra de linha ou caractere de controle", async () => {
    olt = await fakeOlt({});
    session = await connect();
    await expect(session.exec("show version\r\nreboot")).rejects.toBeInstanceOf(ValidationError);
    await expect(session.exec("show \x1b version")).rejects.toBeInstanceOf(ValidationError);
  });
});
