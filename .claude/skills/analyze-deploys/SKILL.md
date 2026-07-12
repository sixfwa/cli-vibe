---
name: analyze-deploys
description: Analyze vibe's deploy-timing database (.vibe/vibe.db) — compare Cloudflare vs Vercel deploy speed, build/upload splits, trends, and failure rates. Use when the user asks about deploy times, which platform is faster, deploy history, benchmark results, or anything about the timing data vibe records.
---

# Analyze vibe deploy timings

Every `/deploy` in the vibe CLI races two production deployments — Cloudflare Workers for Platforms and Vercel — and records one row per target in a local SQLite database. This skill explains how to query it and how to interpret the numbers honestly.

## The database

- Path: `.vibe/vibe.db` (repo root, gitignored). Created lazily by `src/stats.ts` — if it's missing, no deploys have run yet.
- Query with the system `sqlite3` CLI (`/usr/bin/sqlite3`, always available on macOS). Read-only analysis: prefer `sqlite3 -readonly`.
- Single table, no joins needed:

```sql
CREATE TABLE deploys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app TEXT NOT NULL,                 -- vibe app name (= subdomain / vibe-{app} Vercel project)
  target TEXT NOT NULL,              -- 'cloudflare' | 'vercel'
  kind TEXT NOT NULL,                -- 'initial' (first deploy of app+target) | 'update' (iteration)
  ok INTEGER NOT NULL,               -- 1 = deploy command succeeded (see caveats)
  build_ms INTEGER,                  -- NULL for Vercel remote builds (build happens on Vercel infra)
  upload_ms INTEGER,
  total_ms INTEGER NOT NULL,         -- the headline number: deploy initiated → live
  url TEXT,                          -- production URL (NULL for failures)
  http_status INTEGER,               -- post-deploy probe of the live URL (0 = no response; NULL = pre-probe rows)
  created_at TEXT NOT NULL           -- UTC ISO-8601, e.g. 2026-07-11T23:25:06Z
);
```

## Interpreting the columns (important)

- **Two Vercel modes exist, distinguishable by `build_ms`:**
  - `build_ms IS NULL` → **remote build** (`vercel deploy`): total = source upload + build on Vercel's infra + ready. No split available.
  - `build_ms IS NOT NULL` → **prebuilt** (`/deploy prebuilt`): built in the sandbox like Cloudflare, then `vercel deploy --prebuilt`. Splits are comparable to Cloudflare's.
  Never average remote and prebuilt Vercel rows together as if they measure the same pipeline — segment them.
- **Cloudflare rows always have splits**: build runs in the Vercel Sandbox (4 vCPU), upload = `wrangler deploy --dispatch-namespace` (the only part on Cloudflare's side).
- **Rows in the same race share a `created_at`** (written together after both finish). Pair them with `GROUP BY app, created_at` for head-to-head diffs.
- **Prebuilt caveat**: during `/deploy prebuilt`, both platforms build concurrently on the same 4 vCPUs — build times contend and can be inflated versus solo builds.
- **`ok` means the deploy command exited 0**, not that the site serves correctly — check `http_status` for that (recorded since 2026-07-12; `ok=1 AND http_status >= 400` is the "deployed but broken" signal, the key compat metric for AI-generated code). Historical note: Vercel rows before ~2026-07-11 22:30 UTC could be `ok=1` yet serving 404 (pre-Nitro builds).
- **Swarm rows** (`app LIKE 'swarm-%'`, from `vibe swarm`): each app has three solo sequential deploys — cloudflare, vercel remote, vercel prebuilt — run WITHOUT contention, so they're cleaner per-platform samples than interactive race rows. The two vercel rows per swarm app share the app but differ in mode (`build_ms` NULL = remote). Swarm apps are agent-generated from 100 distinct prompts (`src/swarm-prompts.ts`), so `http_status` failure clustering by prompt/app is meaningful compat data.
- Timings are milliseconds. `initial` deploys include first-time platform work (e.g. Vercel project setup effects); filter `kind='update'` for steady-state comparisons.

## Canonical queries

Head-to-head, segmented properly:

```sql
SELECT target,
       CASE WHEN target='vercel' AND build_ms IS NULL THEN 'remote' ELSE 'sandbox-built' END AS mode,
       COUNT(*) n,
       ROUND(AVG(total_ms)/1000.0, 1) avg_s,
       ROUND(MIN(total_ms)/1000.0, 1) min_s,
       ROUND(MAX(total_ms)/1000.0, 1) max_s
FROM deploys WHERE ok=1
GROUP BY target, mode;
```

Per-race winner and margin:

```sql
SELECT app, created_at,
       MAX(CASE WHEN target='cloudflare' THEN total_ms END) cf_ms,
       MAX(CASE WHEN target='vercel' THEN total_ms END) v_ms
FROM deploys WHERE ok=1
GROUP BY app, created_at
HAVING cf_ms IS NOT NULL AND v_ms IS NOT NULL
ORDER BY created_at;
```

Build vs upload split (only rows that have one):

```sql
SELECT target, ROUND(AVG(build_ms)/1000.0,1) build_s, ROUND(AVG(upload_ms)/1000.0,1) upload_s
FROM deploys WHERE ok=1 AND build_ms IS NOT NULL
GROUP BY target;
```

Failure rate: `SELECT target, COUNT(*) n, SUM(ok=0) failures FROM deploys GROUP BY target;`

Cost estimates: run `node bin/vibe.js costs` — it derives platform-side deploy costs (Vercel remote builds bill ~$0.0035/CPU-min; Cloudflare uploads and Vercel prebuilt uploads are unbilled) and Vercel Sandbox harness costs from these same rows, printing its assumptions. Rates live in `src/costs.ts`.

## Presenting results

- Report seconds with one decimal, and always state the sample size — many conclusions here rest on a handful of races.
- Note the mode (remote vs prebuilt) whenever Vercel numbers appear; comparing Cloudflare's sandbox build against Vercel's remote build is a workflow comparison, not a build-farm benchmark (see `notes/why-platform-workers.md` and `notes/cloudflare-architecture.md` for the architecture behind this).
- Medians beat means once there are enough rows (`ORDER BY total_ms LIMIT 1 OFFSET n/2`), since first deploys and cold caches skew right.
