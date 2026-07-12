import type { VibeConfig } from "./config.js";
import { SANDBOX_APP_DIR, tail, type SandboxInstance } from "./sandbox.js";

export type DeployTarget = "cloudflare" | "vercel";

export interface DeployTimings {
  /** Phase splits are only known for Cloudflare (built in the sandbox). */
  buildMs: number | null;
  uploadMs: number | null;
  totalMs: number;
}

export type DeployResult = ({ ok: true; url: string } | { ok: false; output: string }) & {
  target: DeployTarget;
  timings: DeployTimings;
};

/**
 * Build the app inside the sandbox and upload it as a user Worker into the
 * Workers for Platforms dispatch namespace.
 */
export async function deployCloudflare(
  sandbox: SandboxInstance,
  config: VibeConfig & { cloudflareApiToken: string; cloudflareAccountId: string; vibeDomain: string },
  appName: string,
): Promise<DeployResult> {
  const target = "cloudflare" as const;
  // Timing is passive: one clock read per phase boundary, captured before any
  // error-log fetching so failure diagnostics never inflate the numbers.
  // Persisting to SQLite happens after the fact in the caller, so measurement
  // never adds latency to the deploy itself.
  const startedAt = performance.now();

  const build = await sandbox.runCommand({
    cmd: "npm",
    args: ["run", "build"],
    cwd: SANDBOX_APP_DIR,
  });
  const buildMs = performance.now() - startedAt;
  if (build.exitCode !== 0) {
    const timings = { buildMs, uploadMs: 0, totalMs: buildMs };
    return {
      ok: false,
      output: tail(await build.output("both").catch(() => ""), 40),
      target,
      timings,
    };
  }

  const deploy = await sandbox.runCommand({
    cmd: "npx",
    args: [
      "wrangler", "deploy",
      "--dispatch-namespace", config.dispatchNamespace,
      "--name", appName,
    ],
    cwd: SANDBOX_APP_DIR,
    env: {
      CLOUDFLARE_API_TOKEN: config.cloudflareApiToken,
      CLOUDFLARE_ACCOUNT_ID: config.cloudflareAccountId,
      WRANGLER_SEND_METRICS: "false",
    },
  });
  const uploadMs = performance.now() - startedAt - buildMs;
  const timings = { buildMs, uploadMs, totalMs: buildMs + uploadMs };
  if (deploy.exitCode !== 0) {
    return {
      ok: false,
      output: tail(await deploy.output("both").catch(() => ""), 40),
      target,
      timings,
    };
  }

  return {
    ok: true,
    url: `https://${appName}.${config.vibeDomain}`,
    target,
    timings,
  };
}

export type VercelDeployMode = "remote" | "prebuilt";

/** GET a deployed URL; retries once after 3s for edge propagation. Returns 0 on no response. */
export async function probeUrl(url: string): Promise<number> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (res.status < 400) return res.status;
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 3000));
      else return res.status;
    } catch {
      if (attempt === 1) return 0;
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
  return 0;
}

/** Pin a project's function region (project-level, inherited by all deployments). */
async function setVercelFunctionRegion(
  token: string,
  teamId: string,
  projectName: string,
  region: string,
): Promise<void> {
  const res = await fetch(
    `https://api.vercel.com/v9/projects/${projectName}?teamId=${encodeURIComponent(teamId)}`,
    {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ serverlessFunctionRegion: region }),
    },
  );
  if (!res.ok) {
    const body: any = await res.json().catch(() => ({}));
    throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
  }
}

/**
 * Ask Vercel for the project's real production domain instead of guessing
 * `{project}.vercel.app` — that name is claimed globally, so new projects can
 * end up on e.g. `{project}-{team}.vercel.app`. Runs after the deploy clock
 * has stopped. Falls back through the production alias list to the guess.
 */
async function fetchVercelProductionUrl(
  token: string,
  teamId: string,
  projectName: string,
): Promise<string> {
  const fallback = `https://${projectName}.vercel.app`;
  try {
    const res = await fetch(
      `https://api.vercel.com/v9/projects/${projectName}/domains?teamId=${encodeURIComponent(teamId)}&limit=10`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    if (res.ok) {
      const body: any = await res.json();
      const domains = (body.domains ?? []).filter((d: any) => d.verified !== false);
      if (domains.length > 0) {
        // Prefer the shortest domain — custom/primary names sort ahead of
        // team-suffixed and user-suffixed generated aliases.
        domains.sort((a: any, b: any) => a.name.length - b.name.length);
        return `https://${domains[0].name}`;
      }
    }
    const project = await fetch(
      `https://api.vercel.com/v9/projects/${projectName}?teamId=${encodeURIComponent(teamId)}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    if (project.ok) {
      const body: any = await project.json();
      const aliases: string[] = body?.targets?.production?.alias ?? [];
      if (aliases.length > 0) {
        return `https://${[...aliases].sort((a, b) => a.length - b.length)[0]}`;
      }
    }
  } catch {
    // fall through to the guess
  }
  return fallback;
}

/**
 * Deploy to Vercel from the sandbox.
 *
 * - "remote" (default): source is uploaded and built on Vercel's
 *   infrastructure. Timed window = upload + remote build + ready. No
 *   build/upload split is observable.
 * - "prebuilt": `vercel build` runs in the sandbox (same machine as the
 *   Cloudflare build, apples-to-apples) and `vercel deploy --prebuilt`
 *   uploads the artifacts. Timed window = build + upload, with the split.
 *
 * Project linking (and settings pull for prebuilt) is setup, not deploying,
 * so it runs before the clock starts.
 */
export async function deployVercel(
  sandbox: SandboxInstance,
  config: VibeConfig & { vercelToken: string; vercelTeamId: string },
  appName: string,
  mode: VercelDeployMode = "remote",
): Promise<DeployResult> {
  const target = "vercel" as const;
  const projectName = `vibe-${appName}`;
  const fail = async (
    cmd: { output: (s: "both") => Promise<string> },
    timings: DeployTimings,
  ): Promise<DeployResult> => ({
    ok: false,
    output: tail(await cmd.output("both").catch(() => ""), 40),
    target,
    timings,
  });
  const noTime = { buildMs: null, uploadMs: null, totalMs: 0 };

  const link = await sandbox.runCommand({
    cmd: "vercel",
    args: [
      "link", "--yes",
      "--project", projectName,
      "--scope", config.vercelTeamId,
      "--token", config.vercelToken,
    ],
    cwd: SANDBOX_APP_DIR,
  });
  if (link.exitCode !== 0) return fail(link, noTime);

  // Untimed setup: pin the project's function region if configured. Both
  // remote and prebuilt deployments inherit the project-level setting.
  // Non-fatal — a failed PATCH means deploying in Vercel's default region.
  if (config.vercelRegion) {
    await setVercelFunctionRegion(
      config.vercelToken,
      config.vercelTeamId,
      projectName,
      config.vercelRegion,
    ).catch((err) => {
      console.warn(`could not set Vercel region ${config.vercelRegion}: ${err.message}`);
    });
  }

  if (mode === "prebuilt") {
    // Setup: vercel build requires pulled project settings.
    const pull = await sandbox.runCommand({
      cmd: "vercel",
      args: ["pull", "--yes", "--environment=production", "--token", config.vercelToken],
      cwd: SANDBOX_APP_DIR,
    });
    if (pull.exitCode !== 0) return fail(pull, noTime);

    const startedAt = performance.now();
    const build = await sandbox.runCommand({
      cmd: "vercel",
      args: ["build", "--prod", "--token", config.vercelToken],
      cwd: SANDBOX_APP_DIR,
      // VERCEL=1 makes Nitro pick the vercel preset, exactly as on remote builds.
      env: { VIBE_TARGET: "vercel", VERCEL: "1" },
    });
    const buildMs = performance.now() - startedAt;
    if (build.exitCode !== 0) {
      return fail(build, { buildMs, uploadMs: 0, totalMs: buildMs });
    }

    const deploy = await sandbox.runCommand({
      cmd: "vercel",
      args: ["deploy", "--prebuilt", "--prod", "--yes", "--token", config.vercelToken],
      cwd: SANDBOX_APP_DIR,
    });
    const uploadMs = performance.now() - startedAt - buildMs;
    const timings = { buildMs, uploadMs, totalMs: buildMs + uploadMs };
    if (deploy.exitCode !== 0) return fail(deploy, timings);
    return {
      ok: true,
      url: await fetchVercelProductionUrl(config.vercelToken, config.vercelTeamId, projectName),
      target,
      timings,
    };
  }

  const startedAt = performance.now();
  const deploy = await sandbox.runCommand({
    cmd: "vercel",
    args: [
      "deploy", "--prod", "--yes",
      "--token", config.vercelToken,
      "--build-env", "VIBE_TARGET=vercel",
    ],
    cwd: SANDBOX_APP_DIR,
  });
  const totalMs = performance.now() - startedAt;
  const timings = { buildMs: null, uploadMs: null, totalMs };
  if (deploy.exitCode !== 0) return fail(deploy, timings);
  return {
    ok: true,
    url: await fetchVercelProductionUrl(config.vercelToken, config.vercelTeamId, projectName),
    target,
    timings,
  };
}
