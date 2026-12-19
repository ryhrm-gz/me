# Evaluation

Runs the worker's own `recall` and `remember` code against the real models, and compares models, the rerank threshold and the RRF weights. Results are in [docs/design.md](../docs/design.md) §13.1.

Only the AI binding is real. D1 is replaced by an in-memory SQLite copy and Vectorize by an exact in-memory search, so a run cannot change production data.

## remember

Needs `wrangler login` and `AI_GATEWAY_ID` in `.dev.vars`. With several Cloudflare accounts, set `CLOUDFLARE_ACCOUNT_ID`.

```sh
pnpm eval remember --repeat 2 --verbose
```

The texts in `cases/remember.json` are about fictional people.

## recall

Uses your own memories, so its inputs go in `eval/local/` (gitignored):

- `snapshot.json`: `{ "memories": [...], "messages": [...] }`, the rows of both tables from `wrangler d1 execute me --remote --json`
- `questions.json`:
  ```json
  {
    "reference_date": "2031-04-10",
    "questions": [
      { "id": "q01", "tag": "fact", "q": "どのエディタを使ってる？", "must": ["tools.editor"], "ok": ["tools.os"] },
      { "id": "q02", "tag": "none", "q": "血液型は？", "must": [], "ok": [] }
    ]
  }
  ```
  `must` lists the memories that answer the question, `ok` the ones that are related but do not count as noise. Each is a topic key or a memory id; inside `must`, an array means "any one of these". An empty `must` is a question the store cannot answer.

```sh
pnpm eval recall --verbose                                        # every variant
pnpm eval recall --variants baseline,analyze-none --distractors   # with 300 fictional memories added
```

## Notes

- Calls through AI Gateway are limited to 25 per minute because the gateway's rate limit is shared with production. One recall variant takes about four minutes
- Responses are cached in `eval/local/cache/`, so repeating a run is free. Delete the folder to call the models again; `--repeat n` measures how much results vary
- Times are measured from your machine. Use them to compare variants, not as production latency
