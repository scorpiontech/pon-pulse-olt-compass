import type { Db } from "./db.js";

export const OLT_MODEL = "AN6001-G16";
export const PON_COUNT = 16;

/** Garante a linha da OLT gerenciada e suas 16 portas PON. */
export async function ensureOlt(db: Db, name: string, address?: { frame: number; slot: number }): Promise<number> {
  const { frame, slot } = address ?? { frame: 1, slot: 1 };
  const r = await db.query(
    `insert into olts (name, model) values ($1, $2)
     on conflict (name) do update set model = excluded.model returning id`,
    [name, OLT_MODEL],
  );
  const id = r.rows[0].id as number;
  for (let n = 1; n <= PON_COUNT; n++)
    await db.query(
      `insert into pon_ports (olt_id, number, label, name) values ($1, $2, $3, $4)
       on conflict (olt_id, number) do ${address ? "update set label = excluded.label" : "nothing"}`,
      [id, n, `${frame}/${slot}/${n}`, `PON ${n}`],
    );
  return id;
}
