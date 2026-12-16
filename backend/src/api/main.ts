import { loadApiConfig } from "../config.js";
import { createPool } from "../db.js";
import { ensureOlt } from "../olt.js";
import { buildApp } from "./app.js";

const cfg = loadApiConfig();
const db = createPool(cfg.DATABASE_URL);
const oltId = await ensureOlt(db, cfg.OLT_NAME);
const app = await buildApp({ db, cfg, oltId, logger: true });

for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    void app.close().then(() => db.end()).then(() => process.exit(0));
  });

await app.listen({ host: cfg.API_HOST, port: cfg.API_PORT });
