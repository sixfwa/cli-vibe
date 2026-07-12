import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { APPS_DIR, TEMPLATE_DIR } from "./config.js";

export interface AppMeta {
  createdAt: string;
  claudeSessionId?: string;
  deployedUrl?: string;
  lastDeployedAt?: string;
  vercelDeployedUrl?: string;
  lastVercelDeployedAt?: string;
}

const META_FILE = ".vibe.json";
const COPY_EXCLUDES = new Set(["node_modules", "dist", ".wrangler", ".git"]);

export function appDir(name: string): string {
  return join(APPS_DIR, name);
}

export function listApps(): string[] {
  if (!existsSync(APPS_DIR)) return [];
  return readdirSync(APPS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

export function isValidAppName(name: string): boolean {
  // Must be a valid Worker script name and DNS label.
  return /^[a-z][a-z0-9-]{0,40}[a-z0-9]$/.test(name);
}

export function readMeta(name: string): AppMeta {
  const path = join(appDir(name), META_FILE);
  if (!existsSync(path)) return { createdAt: new Date().toISOString() };
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { createdAt: new Date().toISOString() };
  }
}

export function writeMeta(name: string, meta: AppMeta): void {
  writeFileSync(join(appDir(name), META_FILE), `${JSON.stringify(meta, null, 2)}\n`);
}

export function createApp(name: string): void {
  const dest = appDir(name);
  if (existsSync(dest)) {
    throw new Error(`App "${name}" already exists at ${dest}`);
  }
  mkdirSync(APPS_DIR, { recursive: true });
  cpSync(TEMPLATE_DIR, dest, {
    recursive: true,
    filter: (src) => !COPY_EXCLUDES.has(basename(src)),
  });
  writeMeta(name, { createdAt: new Date().toISOString() });
}
