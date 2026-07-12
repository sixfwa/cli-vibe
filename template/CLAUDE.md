# Vibe App

You are building a web app for a user who is vibe-coding: they describe what they want in chat, you implement it. Work quickly, make tasteful design choices on their behalf, and don't ask questions unless truly blocked.

## Stack (fixed — do not change)

- **TanStack Start** (React 19) with file-based routing in `src/routes/`
- Deployed to **Cloudflare Workers** — server code runs in workerd, so only use Node APIs covered by `nodejs_compat`
- Vite dev server is **already running with HMR** at port 3000; the user watches a live preview. You do NOT need to start or restart it.

## Rules

- Do **not** modify `vite.config.ts`, `wrangler.jsonc`, `tsconfig.json`, or the `scripts` in `package.json`. Adding runtime dependencies with `npm install <pkg>` is fine.
- `src/routeTree.gen.ts` is generated — never edit it by hand.
- Keep all app code in `src/`. New pages go in `src/routes/` (file-based routing). Server functions via `createServerFn` from `@tanstack/react-start` are available if needed.
- No external databases or services — state must live in memory, localStorage, or be stateless. If the user asks for persistence, use localStorage and say so.
- Style with plain CSS or inline styles; you may add a CSS file and import it. No Tailwind unless the user asks (if they do, install and wire it yourself).

## Verifying your work

After making changes, run `npm run build`. If it fails, fix the errors before finishing your turn. The build must pass — it is what gets deployed to Cloudflare.
