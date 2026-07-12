import pc from "picocolors";
import { listNamespaceScripts } from "./cloudflare.js";
import { loadConfig } from "./config.js";
import { runCosts } from "./costs.js";
import { runDelete } from "./delete.js";
import { listApps, readMeta } from "./registry.js";
import { runSession } from "./session.js";
import { runSetup } from "./setup.js";
import { runSwarm } from "./swarm.js";
import { formatMs, listDeploys } from "./stats.js";

const USAGE = `${pc.bold("vibe")} — chat an app into existence, deploy it to Cloudflare

Usage:
  vibe            Start an interactive session (create or continue an app)
  vibe setup      One-time Cloudflare setup (dispatch namespace, dispatcher, routing)
  vibe list       List apps and their deploy status
  vibe deploys    Show deploy timing history (optionally: vibe deploys <app>)
  vibe costs      Estimate platform + harness costs from recorded deploys
  vibe delete     Delete an app everywhere: Cloudflare, Vercel, local source
  vibe swarm [n]  Generate + deploy n agent-built apps 3 ways each (benchmark fleet)
                  Flags: --concurrency N (default 4), --yes
  vibe help       Show this help
`;

function runDeploys(app?: string): void {
  const rows = listDeploys({ app, limit: 20 });
  if (rows.length === 0) {
    console.log(pc.dim(app ? `No deploys recorded for "${app}".` : "No deploys recorded yet."));
    return;
  }
  const phase = (ms: number | null) => (ms === null ? "—" : formatMs(ms));
  console.log(
    pc.dim("when                 app                target      kind     result  total     build     upload"),
  );
  for (const row of rows) {
    console.log(
      [
        row.createdAt.replace("T", " ").replace("Z", "").padEnd(21),
        row.app.padEnd(19),
        row.target.padEnd(12),
        row.kind.padEnd(9),
        row.ok ? pc.green("ok".padEnd(8)) : pc.red("failed".padEnd(8)),
        formatMs(row.totalMs).padEnd(10),
        phase(row.buildMs).padEnd(10),
        phase(row.uploadMs),
      ].join(""),
    );
  }
}

async function runList(): Promise<void> {
  const config = loadConfig();
  const apps = listApps();
  if (apps.length === 0) {
    console.log(pc.dim("No apps yet. Run `vibe` to create one."));
    return;
  }

  let remote = new Set<string>();
  if (config.cloudflareApiToken && config.cloudflareAccountId) {
    try {
      remote = new Set(
        await listNamespaceScripts({
          ...config,
          cloudflareApiToken: config.cloudflareApiToken,
          cloudflareAccountId: config.cloudflareAccountId,
        }),
      );
    } catch {
      // listing still works without Cloudflare access
    }
  }

  for (const name of apps) {
    const meta = readMeta(name);
    const status = meta.deployedUrl
      ? pc.cyan(meta.deployedUrl)
      : remote.has(name)
        ? pc.cyan("deployed")
        : pc.dim("not deployed");
    console.log(`${pc.bold(name.padEnd(24))} ${status}`);
  }
}

const command = process.argv[2];
try {
  switch (command) {
    case undefined:
    case "chat":
      await runSession();
      break;
    case "setup":
      await runSetup();
      break;
    case "list":
    case "ls":
      await runList();
      break;
    case "deploys":
      runDeploys(process.argv[3]);
      break;
    case "costs":
      runCosts();
      break;
    case "delete":
      await runDelete(process.argv[3]);
      break;
    case "swarm":
      await runSwarm(process.argv.slice(3));
      break;
    case "help":
    case "--help":
    case "-h":
      console.log(USAGE);
      break;
    default:
      console.error(pc.red(`Unknown command: ${command}\n`));
      console.log(USAGE);
      process.exit(1);
  }
} catch (err) {
  console.error(pc.red(err instanceof Error ? err.message : String(err)));
  process.exit(1);
}
