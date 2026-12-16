import { randomBytes } from "node:crypto";
import path from "node:path";
import { hashPassword } from "../src/api/auth.js";
import { loadApiConfig, type ApiConfig } from "../src/config.js";
import { createPool, migrate, type Db } from "../src/db.js";
import { ensureOlt } from "../src/olt.js";

/** Testes de banco só rodam com TEST_DATABASE_URL (PostgreSQL descartável). */
export const TEST_DB = process.env["TEST_DATABASE_URL"];
export const ORIGIN = "https://olt.test";

export interface TestDb {
  db: Db;
  oltId: number;
  cfg: ApiConfig;
  drop(): Promise<void>;
}

/** Cada arquivo de teste recebe um schema próprio com todas as migrações aplicadas. */
export async function createTestDb(): Promise<TestDb> {
  const schema = `t_${randomBytes(6).toString("hex")}`;
  const admin = createPool(TEST_DB as string);
  await admin.query(`create schema ${schema}`);
  const db = createPool(TEST_DB as string, schema);
  await migrate(db, path.resolve(import.meta.dirname, "../migrations"));
  const oltId = await ensureOlt(db, "OLT-TESTE");
  const cfg = loadApiConfig({ DATABASE_URL: TEST_DB, PUBLIC_ORIGIN: ORIGIN, OLT_NAME: "OLT-TESTE", LOGIN_MAX_FAILURES: "3" });
  return {
    db,
    oltId,
    cfg,
    async drop() {
      await db.end();
      await admin.query(`drop schema ${schema} cascade`);
      await admin.end();
    },
  };
}

export async function createUser(db: Db, username: string, role: string, password = "senha-de-teste-123"): Promise<void> {
  await db.query("insert into users (username, password_hash, role) values ($1, $2, $3)", [username, await hashPassword(password), role]);
}
