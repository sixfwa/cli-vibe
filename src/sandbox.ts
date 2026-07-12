import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sandbox } from "@vercel/sandbox";
import type { VibeConfig } from "./config.js";

export const SANDBOX_APP_DIR = "/vercel/sandbox/app";

const SANDBOX_TIMEOUT_MS = 40 * 60 * 1000;
const TAR_EXCLUDES = ["node_modules", "dist", ".wrangler", ".git"];

type SandboxInstance = Awaited<ReturnType<typeof Sandbox.create>>;
export type { SandboxInstance };

export async function createAppSandbox(
  config: VibeConfig & { aiGatewayApiKey: string },
): Promise<SandboxInstance> {
  // Two auth paths: an explicit token/team/project trio, or a VERCEL_OIDC_TOKEN
  // (from `vercel env pull`), which the SDK reads from process.env and which
  // already encodes the team and project.
  const credentials =
    config.vercelToken && config.vercelTeamId && config.vercelProjectId
      ? {
          token: config.vercelToken,
          teamId: config.vercelTeamId,
          projectId: config.vercelProjectId,
        }
      : {};
  if (Object.keys(credentials).length === 0) {
    if (!config.vercelOidcToken) {
      throw new Error("No Vercel credentials: set VERCEL_OIDC_TOKEN or the VERCEL_TOKEN/TEAM_ID/PROJECT_ID trio");
    }
    process.env.VERCEL_OIDC_TOKEN = config.vercelOidcToken;
  }
  return Sandbox.create({
    ...credentials,
    runtime: "node24",
    timeout: SANDBOX_TIMEOUT_MS,
    ports: [3000],
    resources: { vcpus: 4 },
    env: {
      // Route Claude Code through the Vercel AI Gateway.
      ANTHROPIC_BASE_URL: "https://ai-gateway.vercel.sh",
      ANTHROPIC_AUTH_TOKEN: config.aiGatewayApiKey,
      ANTHROPIC_API_KEY: "",
    },
  });
}

async function runOrThrow(
  sandbox: SandboxInstance,
  params: { cmd: string; args?: string[]; cwd?: string; env?: Record<string, string> },
  label: string,
): Promise<void> {
  const result = await sandbox.runCommand(params);
  if (result.exitCode !== 0) {
    const output = await result.output("both").catch(() => "");
    throw new Error(`${label} failed (exit ${result.exitCode}):\n${tail(output, 30)}`);
  }
}

export function tail(text: string, lines: number): string {
  return text.split("\n").slice(-lines).join("\n").trim();
}

/** Tar up a local app directory and unpack it at /vercel/sandbox/app. */
export async function pushApp(sandbox: SandboxInstance, localDir: string): Promise<void> {
  const tarball = join(tmpdir(), `vibe-push-${process.pid}-${Date.now()}.tgz`);
  try {
    execFileSync("tar", [
      "-czf", tarball,
      ...TAR_EXCLUDES.flatMap((dir) => ["--exclude", dir]),
      "-C", localDir, ".",
    ]);
    await sandbox.writeFiles([{ path: "/tmp/vibe-app.tgz", content: readFileSync(tarball) }]);
  } finally {
    rmSync(tarball, { force: true });
  }
  await runOrThrow(sandbox, { cmd: "mkdir", args: ["-p", SANDBOX_APP_DIR] }, "mkdir");
  await runOrThrow(
    sandbox,
    { cmd: "tar", args: ["-xzf", "/tmp/vibe-app.tgz", "-C", SANDBOX_APP_DIR] },
    "unpack app",
  );
}

/** Pull the app source back from the sandbox into the local app directory. */
export async function syncBack(sandbox: SandboxInstance, localDir: string): Promise<void> {
  await runOrThrow(
    sandbox,
    {
      cmd: "tar",
      args: [
        "-czf", "/tmp/vibe-sync.tgz",
        ...TAR_EXCLUDES.flatMap((dir) => ["--exclude", dir]),
        "-C", SANDBOX_APP_DIR, ".",
      ],
    },
    "pack app",
  );
  const buffer = await sandbox.readFileToBuffer({ path: "/tmp/vibe-sync.tgz" });
  if (!buffer) throw new Error("sync-back tarball not found in sandbox");
  const tarball = join(tmpdir(), `vibe-pull-${process.pid}-${Date.now()}.tgz`);
  try {
    writeFileSync(tarball, buffer);
    mkdirSync(localDir, { recursive: true });
    execFileSync("tar", ["-xzf", tarball, "-C", localDir]);
  } finally {
    rmSync(tarball, { force: true });
  }
}

export async function installDeps(sandbox: SandboxInstance): Promise<void> {
  await runOrThrow(
    sandbox,
    { cmd: "npm", args: ["install", "--no-fund", "--no-audit"], cwd: SANDBOX_APP_DIR },
    "npm install",
  );
}

export async function installAgent(sandbox: SandboxInstance): Promise<void> {
  // The Vercel CLI is installed here (session bootstrap) rather than at
  // deploy time so its download never counts against deploy timings.
  await runOrThrow(
    sandbox,
    {
      cmd: "npm",
      args: ["install", "-g", "--no-fund", "--no-audit", "@anthropic-ai/claude-code", "vercel"],
    },
    "install Claude Code + Vercel CLI",
  );
}

/** Start the Vite dev server (detached) and wait until the preview URL responds. */
export async function startDevServer(sandbox: SandboxInstance): Promise<string> {
  await sandbox.runCommand({
    cmd: "npm",
    args: ["run", "dev"],
    cwd: SANDBOX_APP_DIR,
    detached: true,
  });
  const url = sandbox.domain(3000);
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (res.status < 500) return url;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`Dev server did not become ready at ${url} within 90s`);
}
