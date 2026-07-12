import * as p from "@clack/prompts";
import pc from "picocolors";
import { runAgentTurn } from "./agent.js";
import { loadConfig, requireConfig } from "./config.js";
import { deployCloudflare, deployVercel, probeUrl, type DeployResult, type VercelDeployMode } from "./deploy.js";
import { appDir, createApp, isValidAppName, listApps, readMeta, writeMeta } from "./registry.js";
import { formatMs, recordDeploy } from "./stats.js";
import {
  createAppSandbox,
  installAgent,
  installDeps,
  pushApp,
  startDevServer,
  syncBack,
  type SandboxInstance,
} from "./sandbox.js";

const HELP = [
  `${pc.cyan("/deploy")}           deploy — asks whether to ship to Cloudflare, Vercel, or race both`,
  `${pc.cyan("/deploy prebuilt")}  same, but Vercel builds in the sandbox instead of remotely`,
  `${pc.cyan("/preview")}          show the live preview URL`,
  `${pc.cyan("/help")}             show commands`,
  `${pc.cyan("/quit")}             sync source locally and end the session`,
].join("\n");

export async function runSession(): Promise<void> {
  const config = loadConfig();
  requireConfig(config, ["aiGatewayApiKey"], "a vibe session");
  const hasTrio = config.vercelToken && config.vercelTeamId && config.vercelProjectId;
  if (!hasTrio && !config.vercelOidcToken) {
    console.error(pc.red("Missing Vercel credentials for the sandbox. Either:"));
    console.error(`  run ${pc.cyan("vercel link && vercel env pull")} (uses VERCEL_OIDC_TOKEN), or`);
    console.error(`  set ${pc.bold("VERCEL_TOKEN")}, ${pc.bold("VERCEL_TEAM_ID")} and ${pc.bold("VERCEL_PROJECT_ID")}`);
    process.exit(1);
  }

  p.intro(pc.bgMagenta(pc.black(" vibe ")));

  const appName = await pickApp();
  const dir = appDir(appName);

  const spin = p.spinner();
  spin.start("Creating sandbox");
  let sandbox: SandboxInstance;
  try {
    sandbox = await createAppSandbox(config);
  } catch (err) {
    spin.stop("Could not create sandbox", 1);
    p.log.error(err instanceof Error ? err.message : String(err));
    if (!hasTrio) {
      p.log.info(
        `OIDC tokens expire after ~12h — try ${pc.cyan("vercel env pull")} to refresh it.`,
      );
    }
    process.exit(1);
  }

  let previewUrl: string;
  try {
    spin.message("Pushing app source");
    await pushApp(sandbox, dir);
    spin.message("Installing dependencies (~1 min)");
    await installDeps(sandbox);
    spin.message("Installing coding agent");
    await installAgent(sandbox);
    spin.message("Starting dev server");
    previewUrl = await startDevServer(sandbox);
  } catch (err) {
    spin.stop("Sandbox setup failed", 1);
    p.log.error(err instanceof Error ? err.message : String(err));
    await sandbox.stop().catch(() => {});
    process.exit(1);
  }
  spin.stop(`Sandbox ready in ${pc.dim(sandbox.sandboxId)}`);

  p.note(
    `${pc.bold("Preview:")} ${pc.cyan(previewUrl)}\n\nDescribe what to build, or use:\n${HELP}`,
    appName,
  );

  installSigintHandler(sandbox);

  try {
    await chatLoop(sandbox, config, appName, dir, previewUrl);
  } finally {
    const closing = p.spinner();
    closing.start("Syncing source and stopping sandbox");
    await syncBack(sandbox, dir).catch(() => {});
    await sandbox.stop().catch(() => {});
    closing.stop("Sandbox stopped");
    p.outro(`Source saved to ${pc.cyan(dir)}`);
  }
}

async function chatLoop(
  sandbox: SandboxInstance,
  config: ReturnType<typeof loadConfig>,
  appName: string,
  dir: string,
  previewUrl: string,
): Promise<void> {
  const meta = readMeta(appName);

  while (true) {
    const input = await p.text({
      message: pc.magenta("›"),
      placeholder: "Describe a change… (/help for commands)",
    });
    if (p.isCancel(input)) return;
    const message = String(input).trim();
    if (!message) continue;

    if (message === "/quit" || message === "/exit") return;
    if (message === "/help") {
      p.log.info(HELP);
      continue;
    }
    if (message === "/preview") {
      p.log.info(`Preview: ${pc.cyan(previewUrl)}`);
      continue;
    }
    if (message === "/deploy" || message.startsWith("/deploy ")) {
      const arg = message.slice("/deploy".length).trim();
      if (arg && arg !== "prebuilt") {
        p.log.warn(`Unknown /deploy option "${arg}". Use /deploy or /deploy prebuilt.`);
        continue;
      }
      await handleDeploy(sandbox, config, appName, arg === "prebuilt" ? "prebuilt" : "remote");
      continue;
    }
    if (message.startsWith("/")) {
      p.log.warn(`Unknown command ${message}. ${pc.dim("Try /help")}`);
      continue;
    }

    const turn = await runAgentTurn(sandbox, {
      prompt: message,
      sessionId: meta.claudeSessionId,
      model: config.model,
    });
    if (turn.sessionId && turn.sessionId !== meta.claudeSessionId) {
      meta.claudeSessionId = turn.sessionId;
      writeMeta(appName, meta);
    }
    if (turn.costUsd !== undefined) {
      console.log(pc.dim(`\n  turn cost ~$${turn.costUsd.toFixed(4)}`));
    }

    await syncBack(sandbox, dir).catch((err) => {
      p.log.warn(`Could not sync source locally: ${err.message}`);
    });
    // Keep the sandbox alive while the user is iterating.
    await sandbox.extendTimeout(10 * 60 * 1000).catch(() => {});
  }
}

async function handleDeploy(
  sandbox: SandboxInstance,
  config: ReturnType<typeof loadConfig>,
  appName: string,
  vercelMode: VercelDeployMode = "remote",
): Promise<void> {
  const { cloudflareApiToken, cloudflareAccountId, vibeDomain, vercelToken, vercelTeamId } = config;
  const canCloudflare = Boolean(cloudflareApiToken && cloudflareAccountId && vibeDomain);
  const canVercel = Boolean(vercelToken && vercelTeamId);
  if (!canCloudflare && !canVercel) {
    p.log.error(
      "Deploying needs credentials: CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID + VIBE_DOMAIN (run `vibe setup`) and/or VERCEL_TOKEN + VERCEL_TEAM_ID.",
    );
    return;
  }

  const vercelLabel = [
    vercelMode === "prebuilt" ? "prebuilt" : null,
    config.vercelRegion ?? null,
  ]
    .filter(Boolean)
    .join(", ");

  // Ask where to deploy when both platforms are configured; otherwise use
  // whichever one is, with a note about the other.
  let choice: "both" | "cloudflare" | "vercel";
  if (canCloudflare && canVercel) {
    const selected = await p.select({
      message: "Where do you want to deploy?",
      options: [
        { value: "both" as const, label: "Both — race Cloudflare vs Vercel", hint: "timed head-to-head" },
        { value: "cloudflare" as const, label: `Cloudflare only`, hint: `${appName}.${vibeDomain}` },
        {
          value: "vercel" as const,
          label: `Vercel only${vercelLabel ? ` (${vercelLabel})` : ""}`,
          hint: `vibe-${appName}`,
        },
      ],
    });
    if (p.isCancel(selected)) return;
    choice = selected;
  } else {
    choice = canCloudflare ? "cloudflare" : "vercel";
    p.log.warn(
      canCloudflare
        ? "VERCEL_TOKEN / VERCEL_TEAM_ID not set — deploying to Cloudflare only (Vercel deploys need a real token; the OIDC token can't drive `vercel deploy`)."
        : "Cloudflare credentials not set — deploying to Vercel only (run `vibe setup` for the Cloudflare side).",
    );
  }

  const meta = readMeta(appName);
  const deploys: Promise<DeployResult>[] = [];
  if (choice !== "vercel") {
    deploys.push(
      deployCloudflare(
        sandbox,
        { ...config, cloudflareApiToken: cloudflareApiToken!, cloudflareAccountId: cloudflareAccountId!, vibeDomain: vibeDomain! },
        appName,
      ),
    );
  }
  if (choice !== "cloudflare") {
    deploys.push(
      deployVercel(sandbox, { ...config, vercelToken: vercelToken!, vercelTeamId: vercelTeamId! }, appName, vercelMode),
    );
  }

  const spin = p.spinner();
  spin.start(
    choice === "both"
      ? `Racing deploys to Cloudflare and Vercel${vercelLabel ? ` (${vercelLabel})` : ""}`
      : choice === "cloudflare"
        ? "Building and deploying to Cloudflare"
        : `Building and deploying to Vercel${vercelLabel ? ` (${vercelLabel})` : ""}`,
  );
  const settled = await Promise.allSettled(deploys);
  spin.stop(choice === "both" ? "Race finished" : "Deploy finished");

  const results: DeployResult[] = [];
  for (const outcome of settled) {
    if (outcome.status === "fulfilled") {
      results.push(outcome.value);
    } else {
      p.log.error(`Deploy crashed: ${outcome.reason?.message ?? outcome.reason}`);
    }
  }

  // Untimed health probe, after every clock has stopped: a deployment can
  // report READY yet serve nothing (e.g. a build that produced no SSR
  // function) — surface that instead of calling it a win.
  const health = new Map<string, number>();
  await Promise.all(
    results.map(async (result) => {
      if (result.ok) health.set(result.target, await probeUrl(result.url));
    }),
  );

  // Record + report each target. SQLite writes happen only now, after both
  // deploys have completed — zero impact on either clock.
  const now = new Date().toISOString();
  const lines: string[] = [];
  for (const result of results) {
    const kind =
      result.target === "cloudflare"
        ? meta.lastDeployedAt ? "update" : "initial"
        : meta.lastVercelDeployedAt ? "update" : "initial";
    recordDeploy({
      app: appName,
      target: result.target,
      kind,
      ok: result.ok,
      url: result.ok ? result.url : undefined,
      httpStatus: result.ok ? health.get(result.target) : undefined,
      ...result.timings,
    });

    const label =
      result.target === "vercel" && config.vercelRegion
        ? `vercel (${config.vercelRegion})`
        : result.target;
    const split =
      result.timings.buildMs !== null && result.timings.uploadMs !== null
        ? pc.dim(` (build ${formatMs(result.timings.buildMs)}, upload ${formatMs(result.timings.uploadMs)})`)
        : "";
    if (result.ok) {
      const status = health.get(result.target) ?? 0;
      const warn =
        status >= 400 || status === 0
          ? pc.yellow(`  ⚠ serving ${status === 0 ? "no response" : `HTTP ${status}`} — deploy may be broken`)
          : "";
      lines.push(
        `${label.padEnd(14)} ${formatMs(result.timings.totalMs).padEnd(8)}${split}  ${pc.cyan(result.url)}${warn}`,
      );
      if (result.target === "cloudflare") {
        meta.deployedUrl = result.url;
        meta.lastDeployedAt = now;
      } else {
        meta.vercelDeployedUrl = result.url;
        meta.lastVercelDeployedAt = now;
      }
    } else {
      lines.push(`${label.padEnd(14)} ${pc.red("failed")} after ${formatMs(result.timings.totalMs)}`);
      p.log.error(`${result.target}: ${result.output}`);
    }
  }
  writeMeta(appName, meta);

  const winners = results.filter((r) => r.ok).sort((a, b) => a.timings.totalMs - b.timings.totalMs);
  if (winners.length === 2) {
    const [fast, slow] = winners as [DeployResult, DeployResult];
    const ratio = slow.timings.totalMs / Math.max(fast.timings.totalMs, 1);
    lines.push(pc.bold(`→ ${fast.target} was ${ratio.toFixed(1)}× faster`));
  }
  if (lines.length > 0) p.note(lines.join("\n"), "Deploy results");
  if (results.some((r) => !r.ok)) {
    p.log.info(pc.dim("Tip: paste the error into chat and ask the agent to fix it."));
  }
}

async function pickApp(): Promise<string> {
  const apps = listApps();
  let choice: string | symbol = "__new__";
  if (apps.length > 0) {
    choice = await p.select({
      message: "Which app?",
      options: [
        { value: "__new__", label: pc.green("+ Create a new app") },
        ...apps.map((name) => {
          const meta = readMeta(name);
          return { value: name, label: name, hint: meta.deployedUrl ?? "not deployed" };
        }),
      ],
    });
    if (p.isCancel(choice)) process.exit(0);
  }

  if (choice !== "__new__") return choice as string;

  const name = await p.text({
    message: "Name the new app (becomes its subdomain)",
    placeholder: "pomodoro",
    validate: (value) => {
      if (!isValidAppName(value ?? "")) {
        return "Use lowercase letters, digits and hyphens (start with a letter), max 42 chars";
      }
      if (listApps().includes(value!)) return `"${value}" already exists`;
      return undefined;
    },
  });
  if (p.isCancel(name)) process.exit(0);
  createApp(String(name));
  p.log.success(`Created ${pc.bold(String(name))} from template`);
  return String(name);
}

function installSigintHandler(sandbox: SandboxInstance): void {
  let interrupted = false;
  process.on("SIGINT", () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    console.log(pc.yellow("\nStopping sandbox… (Ctrl+C again to force quit)"));
    void sandbox
      .stop()
      .catch(() => {})
      .finally(() => process.exit(130));
  });
}
