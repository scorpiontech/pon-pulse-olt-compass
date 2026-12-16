import readline from "node:readline";
import { hashPassword } from "../api/auth.js";
import { createPool } from "../db.js";

const USAGE = `Uso (procedimento administrativo local):
  npm run user -- create <usuario> <viewer|operator|admin>
  npm run user -- password <usuario>
  npm run user -- role <usuario> <viewer|operator|admin>
  npm run user -- disable <usuario>     (revoga as sessões)
  npm run user -- enable <usuario>
  npm run user -- list
A senha é lida do terminal (ou da entrada padrão, sem eco).`;

async function readPassword(): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8").split("\n")[0]?.trim() ?? "";
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const ask = (q: string) =>
    new Promise<string>((resolve) => {
      process.stdout.write(q);
      const out = rl as unknown as { _writeToOutput: (s: string) => void };
      out._writeToOutput = () => undefined;
      rl.question("", (a) => {
        process.stdout.write("\n");
        resolve(a);
      });
    });
  const a = await ask("Senha: ");
  const b = await ask("Repita a senha: ");
  rl.close();
  if (a !== b) throw new Error("As senhas não conferem.");
  return a;
}

const [cmd, username, role] = process.argv.slice(2);
const url = process.env["DATABASE_URL"];
if (!url || !cmd) {
  console.error(url ? USAGE : "DATABASE_URL não definido.");
  process.exit(1);
}
const db = createPool(url);
const name = username?.trim().toLowerCase();
const ROLES = ["viewer", "operator", "admin"];
try {
  if (cmd === "list") {
    const r = await db.query("select username, role, disabled_at is not null as disabled, created_at from users order by username");
    console.table(r.rows);
  } else if (!name) throw new Error(USAGE);
  else if (cmd === "create" || cmd === "password") {
    if (cmd === "create" && !ROLES.includes(role ?? "")) throw new Error(USAGE);
    const password = await readPassword();
    if (password.length < 12) throw new Error("A senha precisa ter ao menos 12 caracteres.");
    const hash = await hashPassword(password);
    if (cmd === "create") await db.query("insert into users (username, password_hash, role) values ($1, $2, $3)", [name, hash, role]);
    else {
      const r = await db.query("update users set password_hash = $2 where username = $1", [name, hash]);
      if (!r.rowCount) throw new Error("Usuário não encontrado.");
      await db.query("update sessions set revoked_at = now() where revoked_at is null and user_id = (select id from users where username = $1)", [name]);
    }
    console.log(cmd === "create" ? `Usuário ${name} criado (${role}).` : `Senha de ${name} alterada; sessões revogadas.`);
  } else if (cmd === "role") {
    if (!ROLES.includes(role ?? "")) throw new Error(USAGE);
    const r = await db.query("update users set role = $2 where username = $1", [name, role]);
    if (!r.rowCount) throw new Error("Usuário não encontrado.");
    console.log(`Papel de ${name}: ${role}.`);
  } else if (cmd === "disable" || cmd === "enable") {
    const r = await db.query(`update users set disabled_at = ${cmd === "disable" ? "now()" : "null"} where username = $1`, [name]);
    if (!r.rowCount) throw new Error("Usuário não encontrado.");
    if (cmd === "disable") await db.query("update sessions set revoked_at = now() where revoked_at is null and user_id = (select id from users where username = $1)", [name]);
    console.log(`Usuário ${name} ${cmd === "disable" ? "desativado" : "reativado"}.`);
  } else throw new Error(USAGE);
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await db.end();
}
