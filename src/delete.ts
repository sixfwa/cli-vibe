import { existsSync, rmSync } from "node:fs";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { deleteNamespaceScript } from "./cloudflare.js";
import { loadConfig } from "./config.js";
import { appDir, listApps, readMeta, type AppMeta } from "./registry.js";

/**
 * Delete a Vercel project (vibe-<app>) via the REST API.
 * Returns false when the project doesn't exist.
 */
async function deleteVercelProject(
  token: string,
  teamId: string,
  projectName: string,
): Promise<boolean> {
  const res = await fetch(
    `https://api.vercel.com/v9/projects/${projectName}?teamId=${encodeURIComponent(teamId)}`,
    { method: "DELETE", headers: { authorization: `Bearer ${token}` } },
  );
  if (res.status === 404) return false;
  if (!res.ok) {
    const body: any = await res.json().catch(() => ({}));
    throw new Error(body?.error?.message ?? `Vercel API returned HTTP ${res.status}`);
  }
  return true;
}

export async function runDelete(appName: string | undefined): Promise<void> {
  const config = loadConfig();

  p.intro(pc.bgRed(pc.black(" vibe delete ")));

  if (!appName) {
    const apps = listApps();
    if (apps.length === 0) {
      p.outro(pc.dim("No apps to delete."));
      return;
    }
    const choice = await p.select({
      message: "Which app should be deleted?",
      options: apps.map((name) => ({ value: name, label: name })),
    });
    if (p.isCancel(choice)) {
      p.outro("Nothing deleted.");
      return;
    }
    appName = choice as string;
  }

  const dir = appDir(appName);
  const hasLocal = existsSync(dir);
  const meta: Partial<AppMeta> = hasLocal ? readMeta(appName) : {};
  const canCf = Boolean(config.cloudflareApiToken && config.cloudflareAccountId);
  const canVercel = Boolean(config.vercelToken && config.vercelTeamId);

  const targets = [
    canCf
      ? `Cloudflare worker "${appName}" in namespace "${config.dispatchNamespace}"`
      : pc.dim("Cloudflare worker — skipped (no CLOUDFLARE_API_TOKEN/ACCOUNT_ID)"),
    canVercel
      ? `Vercel project "vibe-${appName}"`
      : pc.dim("Vercel project — skipped (no VERCEL_TOKEN/VERCEL_TEAM_ID)"),
    hasLocal ? `Local source ${dir}` : pc.dim(`Local source — none at ${dir}`),
    pc.dim("Deploy timing history in .vibe/vibe.db is kept"),
  ];
  p.note(targets.join("\n"), `Deleting "${appName}"`);

  const confirmed = await p.confirm({
    message: `Permanently delete "${appName}"? This cannot be undone.`,
    initialValue: false,
  });
  if (p.isCancel(confirmed) || !confirmed) {
    p.outro("Nothing deleted.");
    return;
  }

  const spin = p.spinner();
  let failures = 0;

  if (canCf) {
    spin.start("Removing Cloudflare worker");
    try {
      const removed = await deleteNamespaceScript(
        { ...config, cloudflareApiToken: config.cloudflareApiToken!, cloudflareAccountId: config.cloudflareAccountId! },
        appName,
      );
      spin.stop(removed ? "Cloudflare worker removed" : "Cloudflare worker was not deployed");
    } catch (err) {
      failures++;
      spin.stop("Cloudflare removal failed", 1);
      p.log.error(err instanceof Error ? err.message : String(err));
    }
  }

  if (canVercel) {
    spin.start("Removing Vercel project");
    try {
      const removed = await deleteVercelProject(config.vercelToken!, config.vercelTeamId!, `vibe-${appName}`);
      spin.stop(removed ? "Vercel project removed" : "Vercel project did not exist");
    } catch (err) {
      failures++;
      spin.stop("Vercel removal failed", 1);
      p.log.error(err instanceof Error ? err.message : String(err));
    }
  }

  if (hasLocal) {
    if (failures > 0) {
      p.log.warn(`Keeping local source at ${dir} so you can retry after fixing the errors above.`);
    } else {
      rmSync(dir, { recursive: true, force: true });
      p.log.success(`Removed ${dir}`);
    }
  }

  const urls = [meta.deployedUrl, meta.vercelDeployedUrl].filter(Boolean);
  p.outro(
    failures > 0
      ? pc.yellow(`Finished with ${failures} error(s) — rerun \`vibe delete ${appName}\` to retry.`)
      : `"${appName}" deleted.${urls.length ? pc.dim(` (${urls.join(" and ")} will 404 shortly)`) : ""}`,
  );
}
