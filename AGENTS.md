<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.

## What Lovable manages

Rules outside this block are the project's own. Change the pieces below in
Lovable, not by hand. With the [Lovable MCP](https://mcp.lovable.dev)
connected, `send_message` asks Lovable to do it; otherwise ask the user to
use the editor.

- **Database.** Do not add or edit `supabase/migrations/` or `drizzle/`.
  Ask Lovable to change the schema.
- **Generated files.** Do not edit a file whose header says it is automatically
  generated.
- **AI gateway.** Keep model calls on Lovable's gateway, and keep
  `LOVABLE_API_KEY` out of browser code.
- **Connectors.** Lovable provides native connectors. `list_connectors` shows
  which are enabled; `get_connector_setup_url` only returns the dashboard link. When a
  connector is enabled, calls go through the connector gateway and need
  `LOVABLE_API_KEY`. When Lovable does not provide one, users can bring their
  own key and store it in Secrets.
- **Secrets.** Lovable manages them. Do not put secret values in the repo.
<!-- LOVABLE:END -->

## Project rules

- All OLT data goes through the `OltApi` interface in `src/lib/olt/client.ts`; screens never call `fetch` or the demo data directly. Why: demo and real mode must share one contract (`src/lib/olt/types.ts`, documented in `docs/contrato-api.md`).
- Mode is chosen at build time by `VITE_API_MODE` (`real` → `/api/v1` HTTP adapter, anything else → demo adapter). Never fall back from real to demo data on error. Why: an API failure must show as an API failure.
- Screens load data in the browser with `useQuery` and `QueryState`, not route loaders or server functions. Why: the panel must also run as a static build behind Nginx against the local API, with no Lovable-hosted server.
- A missing reading is `Metric` with `value: null`, a `quality` and a `reason`; never 0. Stale data keeps the last valid value flagged `stale`.
- Rules that decide values or permissions (rate math, inventory partitions, role checks, idempotency) are covered in `src/test/olt-rules.test.ts`; update it with any change to them.
- `backend/` is a separate npm package (Fastify API + worker, PostgreSQL, raw SQL migrations in `backend/migrations`) deployed on the user's VM; it never uses Lovable Cloud. Why: the install must run with its own database and auth.
- The contract is authored in `src/lib/olt/types.ts` and copied by `scripts/sync-contract.sh` to `backend/src/contract/`; a backend test fails on drift.
- Only the worker process holds OLT credentials and talks to the OLT; the API reads PostgreSQL and enqueues `jobs` (reads) or `operations` rows (writes, the persistent write queue). Telnet work goes through `OltQueue` (one task at a time, operator requests first).
- Every OLT read is gated by a `CAP_*` flag, off by default until checked against real captures in `backend/fixtures/real`; an unparseable response is a `ParseError`, never empty or zero.
- OLT write commands are not in code: they are `OLT_WRITE_*`/`OLT_READ_*` templates in the worker's local config, each write kind gated by its own flag (`CAP_PROVISION`, `CAP_DEPROVISION`) plus a homologation reference. Why: only sequences proven on the real firmware may run.
- A profile's `serviceType` (`bridge`, `veip`, `router`) picks the service template set via `serviceTemplates`; a `router` profile's `wifiRadio` picks its write template and expect text (one write per radio, shared read command, per-radio expect falling back to the general one except manual mode, which requires its own expect and forbids Wi-Fi commands); a profile's `onuType` overrides the discovered type in the authorize command via `authorizeType`; a type or radio without write, read and expect templates stays blocked. Customer PPPoE/Wi-Fi values arrive only on confirm, are masked in stored step text and nulled from `operations.customer` on every terminal status. OLT read text kept for recovery goes through `redactSecrets`. Why: customer passwords must never persist or show in history.
- The service VLAN of a provisioning comes from the panel's `service_vlans` registry (one PON or wildcard), decided only by `resolveServiceVlan` in the contract and re-checked on confirm; the profile VLAN is the fallback for a PON with none. Why: one profile must serve every PON, and a VLAN of another PON must never be applied.
- A write step is never re-sent blindly: after a Telnet drop or worker restart `runOperation` (`backend/src/worker/operations.ts`) re-reads the OLT, and an unclear result ends as `needs_review`. Cases are covered in `backend/test/operations.test.ts`.
- The static panel for Nginx is built with `scripts/build-static.sh` (`STATIC_BUILD=1`, SPA shell `dist/client/_shell.html`); the Lovable build is unchanged.
- UI text is Brazilian Portuguese; timestamps are UTC in data and America/Sao_Paulo on screen (`src/lib/olt/format.ts`).
