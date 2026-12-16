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
- UI text is Brazilian Portuguese; timestamps are UTC in data and America/Sao_Paulo on screen (`src/lib/olt/format.ts`).
