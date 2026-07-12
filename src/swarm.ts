import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { runAgentTurn } from "./agent.js";
import { ROOT_DIR, loadConfig, requireConfig, type VibeConfig } from "./config.js";
import {
  deployCloudflare,
  deployVercel,
  probeUrl,
  type DeployResult,
} from "./deploy.js";
import { appDir, createApp, listApps, readMeta, writeMeta } from "./registry.js";
import {
  createAppSandbox,
  installAgent,
  installDeps,
  pushApp,
  syncBack,
} from "./sandbox.js";
import { formatMs, recordDeploy } from "./stats.js";
import { SWARM_PROMPTS } from "./swarm-prompts.js";

const LOG_DIR = join(ROOT_DIR, ".vibe", "swarm-logs");

interface SwarmOptions {
  count: number;
  concurrency: number;
  yes: boolean;
}

function parseArgs(args: string[]): SwarmOptions {
  const opts: SwarmOptions = { count: 100, concurrency: 4, yes: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--yes" || arg === "-y") opts.yes = true;
    else if (arg === "--concurrency" || arg === "-c") {
      opts.concurrency = Math.max(1, Math.min(8, Number(args[++i]) || 4));
    } else if (/^\d+$/.test(arg)) {
      opts.count = Math.max(1, Math.min(SWARM_PROMPTS.length, Number(arg)));
    }
  }
  return opts;
}

/**
 * Deploy N distinct agent-generated apps, each three ways (Cloudflare,
 * Vercel remote build, Vercel prebuilt), recording every timing + health
 * probe in the stats database. Apps stay deployed afterwards.
 *
 * Deploys per app run SEQUENTIALLY (solo) so timings are contention-free;
 * only the app pipelines (sandbox + agent generation) run concurrently.
 */
export async function runSwarm(args: string[]): Promise<void> {
  const opts = parseArgs(args);
  const config = loadConfig();
  requireConfig(
    config,
    ["aiGatewayApiKey", "cloudflareApiToken", "cloudflareAccountId", "vibeDomain", "vercelToken", "vercelTeamId"],
    "vibe swarm",
  );
  const hasTrio = config.vercelToken && config.vercelTeamId && config.vercelProjectId;
  if (!hasTrio && !config.vercelOidcToken) {
    console.error(pc.red("Missing Vercel sandbox credentials (VERCEL_OIDC_TOKEN or token/team/project trio)."));
    process.exit(1);
  }

  p.intro(pc.bgYellow(pc.black(" vibe swarm ")));
  p.note(
    [
      `${pc.bold(String(opts.count))} agent-generated apps (swarm-001…swarm-${String(opts.count).padStart(3, "0")})`,
      `${pc.bold(String(opts.count * 3))} deploys: Cloudflare + Vercel remote + Vercel prebuilt, solo/sequential per app`,
      `${opts.concurrency} app pipelines in parallel · agent logs in ${pc.cyan(".vibe/swarm-logs/")}`,
      `Estimated: ~4-6 min per app → roughly ${Math.round((opts.count * 5) / opts.concurrency / 60 * 10) / 10}h wall time`,
      `Creates ${opts.count} Vercel projects (vibe-swarm-*) and ${opts.count} WfP scripts — apps stay deployed`,
      `Re-running skips apps already completed (resume-friendly).`,
    ].join("\n"),
    "Plan",
  );

  if (!opts.yes) {
    const go = await p.confirm({ message: `Start the swarm?`, initialValue: false });
    if (p.isCancel(go) || !go) {
      p.outro("Swarm cancelled.");
      return;
    }
  }

  mkdirSync(LOG_DIR, { recursive: true });
  const existing = new Set(listApps());
  const queue = Array.from({ length: opts.count }, (_, i) => i).filter((i) => {
    const name = swarmName(i);
    return !(existing.has(name) && readMeta(name).lastDeployedAt);
  });
  const skipped = opts.count - queue.length;
  if (skipped > 0) p.log.info(`Skipping ${skipped} already-completed apps.`);

  const stats = { done: 0, failed: 0, total: queue.length };
  const startedAt = Date.now();

  const workers = Array.from({ length: Math.min(opts.concurrency, queue.length) }, async () => {
    while (true) {
      const index = queue.shift();
      if (index === undefined) return;
      const name = swarmName(index);
      try {
        const summary = await runOneApp(config, name, SWARM_PROMPTS[index]!);
        stats.done++;
        console.log(
          `${pc.green("✓")} [${stats.done + stats.failed}/${stats.total}] ${name.padEnd(11)} ${summary}`,
        );
      } catch (err) {
        stats.failed++;
        console.log(
          `${pc.red("✗")} [${stats.done + stats.failed}/${stats.total}] ${name.padEnd(11)} ${err instanceof Error ? err.message : String(err)} ${pc.dim(`(log: .vibe/swarm-logs/${name}.log)`)}`,
        );
      }
    }
  });
  await Promise.all(workers);

  const minutes = Math.round((Date.now() - startedAt) / 60000);
  p.outro(
    `${stats.done} apps completed, ${stats.failed} failed, in ~${minutes} min. ` +
      `Analyze with ${pc.cyan("vibe deploys")} or the analyze-deploys skill.`,
  );
}

function swarmName(index: number): string {
  return `swarm-${String(index + 1).padStart(3, "0")}`;
}

async function runOneApp(config: VibeConfig, name: string, prompt: string): Promise<string> {
  const logPath = join(LOG_DIR, `${name}.log`);
  const log = (text: string) => {
    // Strip ANSI codes for the file log.
    appendFileSync(logPath, `${text.replace(/\x1b\[[0-9;]*m/g, "")}\n`);
  };
  log(`\n===== ${new Date().toISOString()} ${name}: ${prompt}`);

  if (!existsSync(appDir(name))) createApp(name);
  const dir = appDir(name);

  const sandbox = await createAppSandbox(
    config as VibeConfig & { aiGatewayApiKey: string },
  );
  try {
    log("pushing app source");
    await pushApp(sandbox, dir);
    log("npm install");
    await installDeps(sandbox);
    log("installing claude-code + vercel CLI");
    await installAgent(sandbox);

    log(`agent turn: ${prompt}`);
    const turn = await runAgentTurn(sandbox, { prompt, model: config.model, log });
    if (turn.isError) throw new Error("agent turn failed");
    const meta = readMeta(name);
    meta.claudeSessionId = turn.sessionId;
    writeMeta(name, meta);
    await syncBack(sandbox, dir).catch(() => {});

    // Three solo deploys, sequential for contention-free timings.
    const results: DeployResult[] = [];
    log("deploy: cloudflare");
    results.push(
      await deployCloudflare(
        sandbox,
        config as VibeConfig & { cloudflareApiToken: string; cloudflareAccountId: string; vibeDomain: string },
        name,
      ),
    );
    log("deploy: vercel remote");
    results.push(
      await deployVercel(
        sandbox,
        config as VibeConfig & { vercelToken: string; vercelTeamId: string },
        name,
        "remote",
      ),
    );
    log("deploy: vercel prebuilt");
    results.push(
      await deployVercel(
        sandbox,
        config as VibeConfig & { vercelToken: string; vercelTeamId: string },
        name,
        "prebuilt",
      ),
    );

    const now = new Date().toISOString();
    const meta2 = readMeta(name);
    const parts: string[] = [];
    for (const [i, result] of results.entries()) {
      const httpStatus = result.ok ? await probeUrl(result.url) : undefined;
      // kind: the first deploy per target is "initial"; the prebuilt (second
      // vercel deploy of this run) is an "update" of the same target.
      const kind =
        result.target === "cloudflare"
          ? meta2.lastDeployedAt ? "update" : "initial"
          : i === 1 && !meta2.lastVercelDeployedAt ? "initial" : "update";
      recordDeploy({
        app: name,
        target: result.target,
        kind,
        ok: result.ok,
        url: result.ok ? result.url : undefined,
        httpStatus,
        ...result.timings,
      });
      const label = result.target === "cloudflare" ? "cf" : i === 1 ? "v-remote" : "v-prebuilt";
      if (result.ok) {
        if (result.target === "cloudflare") {
          meta2.deployedUrl = result.url;
          meta2.lastDeployedAt = now;
        } else {
          meta2.vercelDeployedUrl = result.url;
          meta2.lastVercelDeployedAt = now;
        }
        const health = httpStatus && httpStatus < 400 ? "" : pc.yellow(`(HTTP ${httpStatus})`);
        parts.push(`${label}=${formatMs(result.timings.totalMs)}${health}`);
        log(`${label}: ok ${formatMs(result.timings.totalMs)} ${result.url} http=${httpStatus}`);
      } else {
        parts.push(pc.red(`${label}=failed`));
        log(`${label}: FAILED\n${result.output}`);
      }
    }
    writeMeta(name, meta2);
    return parts.join(" ");
  } finally {
    await sandbox.stop().catch(() => {});
  }
}
