# vibe

A vibe-coding CLI. You describe an app in chat, an AI agent builds it as a **TanStack Start** project inside an ephemeral **Vercel Sandbox** (with a live preview URL), and a single command deploys it to **Cloudflare Workers for Platforms**, to **Vercel**, or to both at once as a timed head-to-head race. Every deploy is benchmarked and recorded in a local SQLite database.

```
you --chat--> vibe REPL --runs agent in--> Vercel Sandbox (microVM)
                                             |- TanStack Start app + vite dev (live preview)
                                             |- claude -p ... (edits code, self-corrects)
              /deploy --------------------> Cloudflare Workers for Platforms
                                            and/or Vercel (remote or prebuilt)
```

## Prerequisites

- Node.js 20 or newer
- A Vercel account (for Sandbox and, optionally, Vercel deploys)
- A [Vercel AI Gateway](https://vercel.com/docs/ai-gateway) API key (the agent's LLM calls route through the gateway)
- A Cloudflare account with a [Workers for Platforms](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/) subscription and a domain (zone) on Cloudflare

## Setup

### 1. Install

```bash
git clone <this-repo>
cd cli-vibe
npm install
npm link        # optional: makes the `vibe` command available globally
```

Without `npm link`, replace `vibe` with `./bin/vibe.js` in every command below.

### 2. Connect Vercel (sandbox credentials)

```bash
vercel link       # pick or create a project, e.g. "cli-vibe"
vercel env pull   # writes VERCEL_OIDC_TOKEN into .env.local
```

The OIDC token expires after about 12 hours. Re-run `vercel env pull` to refresh it.

### 3. Add the remaining credentials

Create or edit `.env.local` in the repo root:

```bash
# LLM access for the agent (required)
AI_GATEWAY_API_KEY=...

# Cloudflare deploys and one-time setup (required for Cloudflare)
CLOUDFLARE_API_TOKEN=...
CLOUDFLARE_ACCOUNT_ID=...
VIBE_DOMAIN=yourdomain.com

# Vercel deploys (required for the Vercel side of the race)
VERCEL_TOKEN=...
VERCEL_TEAM_ID=...

# Optional
VIBE_VERCEL_REGION=lhr1        # pin Vercel functions to a region
VIBE_DISPATCH_NAMESPACE=vibe-apps
VIBE_MODEL=...                 # override the agent model
```

Where to get each value:

| Variable | Where it comes from |
|---|---|
| `AI_GATEWAY_API_KEY` | Vercel dashboard, AI Gateway section |
| `CLOUDFLARE_API_TOKEN` | [dash.cloudflare.com/profile/api-tokens](https://dash.cloudflare.com/profile/api-tokens). Start from the "Edit Cloudflare Workers" template and add: Workers Routes Edit, DNS Edit, Zone Read (scoped to your zone) |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare dashboard URL after login, or any zone's Overview page |
| `VIBE_DOMAIN` | A bare domain on your Cloudflare account. Apps are served at `https://{app}.{VIBE_DOMAIN}`. Use the bare domain, not a subdomain: free Universal SSL only covers one subdomain level |
| `VERCEL_TOKEN` | [vercel.com/account/settings/tokens](https://vercel.com/account/settings/tokens). The OIDC token cannot drive `vercel deploy`, so a real token is needed for Vercel deploys |
| `VERCEL_TEAM_ID` | The `orgId` field in `.vercel/project.json` after `vercel link` |
| `VIBE_VERCEL_REGION` | Any [Vercel region id](https://vercel.com/docs/regions). Unset means Vercel's default (`iad1`) |

Config is read with this precedence: process env, then `.env`, then `.env.local`, then `~/.vibe/config.json`.

### 4. One-time Cloudflare setup

```bash
vibe setup
```

This creates the dispatch namespace, deploys the dispatch worker, and adds the wildcard route and DNS record for `*.{VIBE_DOMAIN}`. It is idempotent, so re-running is always safe.

### 5. Start building

```bash
vibe
```

Pick "Create a new app", name it, and wait about 90 seconds for the sandbox to boot. You get a live preview URL, then just chat.

## Commands

### In a session

| Command | What it does |
|---|---|
| `/deploy` | Asks where to ship: Cloudflare only, Vercel only, or both raced in parallel with independent timers |
| `/deploy prebuilt` | Same, but the Vercel build runs in the sandbox (`vercel build` + `--prebuilt`) instead of on Vercel's build infra. Gives a build/upload split for both platforms |
| `/preview` | Reprint the live preview URL |
| `/help` | List commands |
| `/quit` | Sync source back to `apps/<name>/` and stop the sandbox |

### From the shell

| Command | What it does |
|---|---|
| `vibe` | Start an interactive session (create or resume an app) |
| `vibe setup` | One-time Cloudflare provisioning (see above) |
| `vibe list` | List apps and their deploy status |
| `vibe deploys [app]` | Deploy timing history from the local database |
| `vibe costs` | Estimate platform and harness costs from recorded deploys, with all assumptions printed |
| `vibe delete [app]` | Delete an app everywhere: Cloudflare worker, Vercel project, local source (with confirmation) |
| `vibe swarm [n]` | Benchmark fleet: generate n agent-built apps (distinct prompts) and deploy each three ways, recording timings and health. Flags: `--concurrency N` (default 4), `--yes` |

## How it works

- **Local source of truth.** Each app lives in `apps/<name>/`, created from `template/`. The sandbox is disposable: source is pushed in at session start and synced back after every agent turn, so a sandbox timeout never loses work. Resuming an app restores both the code and the agent's conversation (the Claude session id is stored in `apps/<name>/.vibe.json`).
- **The agent.** Each chat message runs one headless `claude -p ... --resume` turn inside the sandbox with full tool access (safe there: it is an isolated microVM). LLM traffic goes through the AI Gateway. `template/CLAUDE.md` constrains what the agent may touch.
- **Dual-target builds.** The template builds for Cloudflare Workers by default (`@cloudflare/vite-plugin`) and through Nitro when `VIBE_TARGET=vercel`, which emits Vercel's Build Output API with a proper SSR function.
- **Deploys.** Cloudflare: build in sandbox, then `wrangler deploy --dispatch-namespace`; the dispatch worker routes `{app}.{VIBE_DOMAIN}` to the right tenant worker. Vercel: `vercel deploy` into an auto-created `vibe-{app}` project, remote build by default or prebuilt on request.
- **Benchmarking.** Every deploy records pipeline, phase timings, outcome, and a post-deploy health probe of the live URL in `.vibe/vibe.db`. Timing is passive and setup steps are excluded from timed windows; database writes happen only after all clocks stop.

## Repo layout

- `src/` - the CLI: session REPL, sandbox lifecycle, agent turns, deploys, stats, swarm
- `template/` - TanStack Start app pre-wired for both deploy targets
- `dispatcher/` - the dynamic dispatch worker (its `wrangler.jsonc` is generated by `vibe setup`)
- `.claude/skills/analyze-deploys/` - teaches Claude Code how to analyze the timing database
- `apps/` - your generated apps (gitignored)
- `.vibe/` - timing database and swarm logs (gitignored)
