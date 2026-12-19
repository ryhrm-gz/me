# me

A personal memory MCP server on Cloudflare Workers. AI tools (Claude, ChatGPT, Cursor, ...) read and write what they should know about you (work, tools, hobbies, how you like answers) through MCP, so you don't have to explain yourself to every tool. Only the owner's GitHub account can sign in. See [docs/design.md](docs/design.md) for the design.

- MCP tools: `get_context`, `recall`, `list`, `remember`, `forget` (`remember`/`forget` need the `memory:write` scope), plus resource `me://profile`
- Admin UI at `/`: memory list with history, approval queue, an MCP tool runner, profile.md, MCP connections. Light and dark follow the system setting

## Cloudflare setup (once)

1. Vectorize index and metadata indexes (create the metadata indexes before inserting vectors):
   ```sh
   pnpm wrangler vectorize create me-memories --dimensions=1024 --metric=cosine
   pnpm wrangler vectorize create-metadata-index me-memories --propertyName=type --type=string
   pnpm wrangler vectorize create-metadata-index me-memories --propertyName=status --type=string
   ```
2. AI Gateway: create a gateway and put its ID in `AI_GATEWAY_ID`
   - Add your Google AI Studio API key under Provider Keys (BYOK) with the **default** alias. Keys under other aliases are ignored by the AI binding, and requests fall through to Unified Billing
   - Turn on "Require provider credentials" so requests never fall back to Unified Billing (the worker also sends `cf-aig-no-wholesale: true`)
   - Set a rate limit and log retention (the worker sends `cf-aig-collect-log-payload: false` so AI Gateway stores metadata-only logs without request/response bodies; note this header does not affect Logpush)
3. Use an API key from a Google Cloud project **with billing enabled** (free-tier input may be used to improve Google products), and set budget alerts (e.g. $8 and $10)
4. Add a WAF rate limiting rule for `/oauth/register` (open Dynamic Client Registration could otherwise fill KV)
5. If the worker shares a zone with another site, scope WAF, bot and AI crawler rules by hostname so they don't block MCP clients on `/mcp`, `/oauth/*` and `/.well-known/*`, and turn on HSTS for the zone

## Run locally

1. Create a GitHub OAuth App with these redirect URIs (wildcard matching off):
   - `http://localhost:5173/auth/github/mcp`
   - `http://localhost:5173/auth/github/admin`
2. `cp .dev.vars.example .dev.vars` and fill in the values
3. `pnpm install && pnpm wrangler types && pnpm db:migrate:local`
4. `pnpm dev`, then connect an MCP client to `http://localhost:5173/mcp`
   - Workers AI and Vectorize always run remotely, so `wrangler login` first. With several accounts, set `CLOUDFLARE_ACCOUNT_ID`

### UI preview (mock data, no Cloudflare / GitHub setup required)

Run `pnpm dev:ui` to preview the admin UI (and `/authorize` consent page) locally with in-memory mock data and Vite HMR. Use the floating **Mock** pill at the bottom-right (`Alt+M`) or query parameters (`?preset=default|empty|stress|error`, `?auth=signed-in|signed-out|loading`, `?theme=system|light|dark`, `?delay=400`, `?toolbar=0`) to inspect different states.

`pnpm test` runs the unit tests; `pnpm typecheck` checks types. `pnpm eval` compares models and search settings (see [eval/README.md](eval/README.md)).

## Deploy

1. `pnpm db:migrate` then `pnpm run deploy` (D1 and KV are provisioned automatically on first deploy)
2. Create a second GitHub OAuth App with `https://<your-worker>/auth/github/mcp` and `https://<your-worker>/auth/github/admin`
3. Set each key from `.dev.vars.example` with `pnpm wrangler secret put <NAME>`

After deploying this version, existing MCP connections must reconnect once (tokens now carry the numeric GitHub ID). Admin sessions use `__Host-` cookies over HTTPS, so sign in to the admin UI again after upgrading from a version without them.

## Using it from AI tools

- Add `https://<your-worker>/mcp` as a remote MCP server
- Add a line to each tool's custom instructions, e.g. "For questions about me, call get_context of `me` first. Call remember when you learn something new about me."
- Seed data: ask each AI "write down everything you remember about me" and paste the result into Admin → Tools → remember (response preferences in it wait in the approval queue)
- Response preferences (`instruction`) saved over MCP stay pending until you approve them in the admin UI

## Data and privacy

The repository holds no personal data. Keep evaluation sets in D1 or `eval/local/` and seed data in `seeds/local/` (both gitignored). Prompt examples use a fictional person.
