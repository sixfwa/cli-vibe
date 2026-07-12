import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pc from "picocolors";

export const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
export const TEMPLATE_DIR = join(ROOT_DIR, "template");
export const DISPATCHER_DIR = join(ROOT_DIR, "dispatcher");
export const APPS_DIR = join(ROOT_DIR, "apps");

export interface VibeConfig {
  vercelToken?: string;
  vercelTeamId?: string;
  vercelProjectId?: string;
  vercelOidcToken?: string;
  aiGatewayApiKey?: string;
  cloudflareApiToken?: string;
  cloudflareAccountId?: string;
  vibeDomain?: string;
  dispatchNamespace: string;
  model?: string;
  /** Vercel function region id (e.g. lhr1, fra1, sfo1) — see vercel.com/docs/regions. */
  vercelRegion?: string;
}

const ENV_NAMES: Record<Exclude<keyof VibeConfig, "dispatchNamespace" | "model" | "vercelRegion">, string> = {
  vercelToken: "VERCEL_TOKEN",
  vercelTeamId: "VERCEL_TEAM_ID",
  vercelProjectId: "VERCEL_PROJECT_ID",
  vercelOidcToken: "VERCEL_OIDC_TOKEN",
  aiGatewayApiKey: "AI_GATEWAY_API_KEY",
  cloudflareApiToken: "CLOUDFLARE_API_TOKEN",
  cloudflareAccountId: "CLOUDFLARE_ACCOUNT_ID",
  vibeDomain: "VIBE_DOMAIN",
};

function parseDotenv(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match || line.trim().startsWith("#")) continue;
    let value = match[2] ?? "";
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[match[1]!] = value;
  }
  return out;
}

function readUserConfig(): Record<string, string> {
  const path = join(homedir(), ".vibe", "config.json");
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    console.error(pc.yellow(`Warning: could not parse ${path}, ignoring it.`));
    return {};
  }
}

export function loadConfig(): VibeConfig {
  // Precedence: process env > .env > .env.local (vercel env pull) > ~/.vibe/config.json
  const merged: Record<string, string | undefined> = {
    ...readUserConfig(),
    ...parseDotenv(join(ROOT_DIR, ".env.local")),
    ...parseDotenv(join(ROOT_DIR, ".env")),
  };
  for (const key of Object.keys(process.env)) {
    if (process.env[key]) merged[key] = process.env[key];
  }

  const get = (name: string) => {
    const value = merged[name];
    return value && value.length > 0 ? value : undefined;
  };

  return {
    vercelToken: get("VERCEL_TOKEN"),
    vercelTeamId: get("VERCEL_TEAM_ID"),
    vercelProjectId: get("VERCEL_PROJECT_ID"),
    vercelOidcToken: get("VERCEL_OIDC_TOKEN"),
    aiGatewayApiKey: get("AI_GATEWAY_API_KEY"),
    cloudflareApiToken: get("CLOUDFLARE_API_TOKEN"),
    cloudflareAccountId: get("CLOUDFLARE_ACCOUNT_ID"),
    vibeDomain: get("VIBE_DOMAIN"),
    dispatchNamespace: get("VIBE_DISPATCH_NAMESPACE") ?? "vibe-apps",
    model: get("VIBE_MODEL"),
    vercelRegion: get("VIBE_VERCEL_REGION"),
  };
}

/**
 * Assert that the given config keys are present; print what's missing
 * (with env var names) and exit otherwise.
 */
export function requireConfig<K extends keyof typeof ENV_NAMES>(
  config: VibeConfig,
  keys: K[],
  context: string,
): asserts config is VibeConfig & { [P in K]-?: string } {
  const missing = keys.filter((key) => !config[key]);
  if (missing.length === 0) return;
  console.error(pc.red(`Missing configuration for ${context}:`));
  for (const key of missing) {
    console.error(`  ${pc.bold(ENV_NAMES[key])}`);
  }
  console.error(
    `\nSet these as environment variables, in ${pc.cyan(join(ROOT_DIR, ".env"))}, or in ${pc.cyan("~/.vibe/config.json")}.`,
  );
  process.exit(1);
}
