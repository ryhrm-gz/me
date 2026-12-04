# me

A personal MCP server on Cloudflare Workers that only its owner can sign in to (via GitHub).

## Run locally

1. Create a GitHub OAuth App with these redirect URIs (wildcard matching off):
   - `http://localhost:5173/auth/github/mcp`
   - `http://localhost:5173/auth/github/admin`
2. `cp .dev.vars.example .dev.vars` and fill in the values
3. `pnpm install && pnpm wrangler types`
4. `pnpm dev`, then connect an MCP client to `http://localhost:5173/mcp`

## Deploy

1. `pnpm run deploy` (the KV namespace is provisioned automatically)
2. Create a second GitHub OAuth App with `https://<your-worker>/auth/github/mcp` and `https://<your-worker>/auth/github/admin`
3. Set each key from `.dev.vars.example` with `pnpm wrangler secret put <NAME>`
