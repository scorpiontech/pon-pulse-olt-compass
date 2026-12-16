import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPool, migrate } from "./db.js";

const url = process.env["DATABASE_URL"];
if (!url) {
  console.error("DATABASE_URL não definido.");
  process.exit(1);
}
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");
const db = createPool(url);
try {
  const applied = await migrate(db, dir);
  console.log(applied.length ? `Migrações aplicadas: ${applied.join(", ")}` : "Nenhuma migração pendente.");
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await db.end();
}
