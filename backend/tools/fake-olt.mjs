#!/usr/bin/env node
// OLT sintética para ensaio local do worker (Telnet). NÃO representa o formato real da
// RP1300-IB: responde com os arquivos de fixtures/synthetic. Uso:
//   node tools/fake-olt.mjs [porta=2323]     (usuário "admin", senha "sintetica")
import { readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

const dir = path.resolve(import.meta.dirname, "../fixtures/synthetic");
const fx = (f) => readFileSync(path.join(dir, f), "utf8").trim().replace(/\n/g, "\r\n");
const port = Number(process.argv[2] ?? 2323);

net
  .createServer((sock) => {
    let stage = "user";
    let line = "";
    let ctx = null;
    const prompt = () => sock.write(`\r\n${ctx ? `OLT(pon-${ctx})# ` : "OLT# "}`);
    sock.write(Buffer.from([255, 251, 1, 255, 251, 3]));
    sock.write("\r\nUsername: ");
    sock.on("error", () => undefined);
    sock.on("data", (d) => {
      for (let i = 0; i < d.length; i++) {
        const b = d[i];
        if (b === 255) {
          i += 2;
          continue;
        }
        const ch = String.fromCharCode(b);
        if (ch === "\n") continue;
        if (ch !== "\r") {
          line += ch;
          if (stage !== "pass") sock.write(ch);
          continue;
        }
        const input = line.trim();
        line = "";
        if (stage === "user") {
          stage = "pass";
          sock.write("\r\nPassword: ");
        } else if (stage === "pass") {
          if (input === "sintetica") {
            stage = "cli";
            prompt();
          } else {
            stage = "user";
            sock.write("\r\nLogin failed\r\nUsername: ");
          }
        } else {
          let m;
          let out = "% Unknown command.";
          if (input === "show version") out = fx("show-version.txt");
          else if (input === "show card info") out = fx("show-card-info.txt");
          else if ((m = /^show whitelist phy-id 1\/1\/(\d+)$/.exec(input))) out = m[1] === "3" ? fx("show-whitelist-phy-id.txt") : fx("show-whitelist-phy-id-empty.txt");
          else if ((m = /^interface pon (1\/1\/\d+)$/.exec(input))) {
            ctx = m[1];
            out = "";
          } else if (input === "exit") {
            ctx = null;
            out = "";
          } else if (ctx && (m = /^show onu optical-info (\d+)$/.exec(input))) out = m[1] === "2" ? fx("show-onu-optical-info-offline.txt") : fx("show-onu-optical-info.txt");
          if (out) sock.write(`\r\n${out}`);
          prompt();
        }
      }
    });
  })
  .listen(port, "127.0.0.1", () => console.log(`OLT sintética em 127.0.0.1:${port}`));
