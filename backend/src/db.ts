import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";

// bigint (ids, uptime) cabe em number; numeric (contadores de 64 bits) continua string.
pg.types.setTypeParser(20, (v) => Number(v));

export type Db = pg.Pool;

export function createPool(url: string, schema?: string): Db {
  return new pg.Pool({
    connectionString: url,
    max: 10,
    ...(schema ? { options: `-c search_path=${schema}` } : {}),
  });
}

export async function tx<T>(db: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query("begin");
    const out = await fn(c);
    await c.query("commit");
    return out;
  } catch (e) {
    await c.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

/** Aplica, em ordem e uma única vez, os arquivos NNN_nome.sql do diretório. */
export async function migrate(db: Db, dir: string): Promise<string[]> {
  const c = await db.connect();
  const applied: string[] = [];
  try {
    await c.query("select pg_advisory_lock(727000)");
    await c.query(
      "create table if not exists schema_migrations (version text primary key, applied_at timestamptz not null default now())",
    );
    const done = new Set((await c.query("select version from schema_migrations")).rows.map((r) => r.version as string));
    const files = (await readdir(dir)).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = await readFile(path.join(dir, f), "utf8");
      await c.query("begin");
      try {
        await c.query(sql);
        await c.query("insert into schema_migrations (version) values ($1)", [f]);
        await c.query("commit");
      } catch (e) {
        await c.query("rollback");
        throw new Error(`Migração ${f} falhou: ${(e as Error).message}`);
      }
      applied.push(f);
    }
  } finally {
    await c.query("select pg_advisory_unlock(727000)").catch(() => undefined);
    c.release();
  }
  return applied;
}

export const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);
