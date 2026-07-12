import type { VibeConfig } from "./config.js";

const API = "https://api.cloudflare.com/client/v4";

type CfConfig = VibeConfig & { cloudflareApiToken: string; cloudflareAccountId: string };

async function cf(
  config: CfConfig,
  method: string,
  path: string,
  body?: unknown,
): Promise<any> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${config.cloudflareApiToken}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    const errors = (json.errors ?? [])
      .map((e: any) => `${e.code}: ${e.message}`)
      .join("; ");
    throw new CfError(res.status, errors || `HTTP ${res.status} for ${method} ${path}`);
  }
  return json.result;
}

export class CfError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function ensureDispatchNamespace(config: CfConfig): Promise<void> {
  const base = `/accounts/${config.cloudflareAccountId}/workers/dispatch/namespaces`;
  try {
    await cf(config, "GET", `${base}/${config.dispatchNamespace}`);
    return; // already exists
  } catch (err) {
    if (!(err instanceof CfError) || err.status !== 404) throw err;
  }
  await cf(config, "POST", base, { name: config.dispatchNamespace });
}

/** Delete an app's user Worker from the dispatch namespace. Missing scripts are fine. */
export async function deleteNamespaceScript(config: CfConfig, appName: string): Promise<boolean> {
  try {
    await cf(
      config,
      "DELETE",
      `/accounts/${config.cloudflareAccountId}/workers/dispatch/namespaces/${config.dispatchNamespace}/scripts/${appName}`,
    );
    return true;
  } catch (err) {
    if (err instanceof CfError && err.status === 404) return false;
    throw err;
  }
}

export async function listNamespaceScripts(config: CfConfig): Promise<string[]> {
  const scripts = await cf(
    config,
    "GET",
    `/accounts/${config.cloudflareAccountId}/workers/dispatch/namespaces/${config.dispatchNamespace}/scripts`,
  );
  return (scripts ?? []).map((script: any) => script.id as string);
}

/** Find the Cloudflare zone that VIBE_DOMAIN belongs to (walking up labels). */
export async function findZone(
  config: CfConfig,
  domain: string,
): Promise<{ id: string; name: string } | null> {
  const labels = domain.split(".");
  for (let i = 0; i <= labels.length - 2; i++) {
    const candidate = labels.slice(i).join(".");
    const zones = await cf(config, "GET", `/zones?name=${encodeURIComponent(candidate)}`);
    const zone = zones?.[0];
    if (zone) return { id: zone.id, name: zone.name };
  }
  return null;
}

/** Ensure a worker route `*.{domain}/*` pointing at the dispatcher script. */
export async function ensureWorkerRoute(
  config: CfConfig,
  zoneId: string,
  domain: string,
  script: string,
): Promise<string> {
  const pattern = `*.${domain}/*`;
  const routes = await cf(config, "GET", `/zones/${zoneId}/workers/routes`);
  const existing = (routes ?? []).find((route: any) => route.pattern === pattern);
  if (existing) {
    if (existing.script !== script) {
      await cf(config, "PUT", `/zones/${zoneId}/workers/routes/${existing.id}`, {
        pattern,
        script,
      });
    }
    return pattern;
  }
  await cf(config, "POST", `/zones/${zoneId}/workers/routes`, { pattern, script });
  return pattern;
}

/** Ensure a proxied wildcard DNS record `*.{domain}` exists so the route is reachable. */
export async function ensureWildcardDns(
  config: CfConfig,
  zoneId: string,
  domain: string,
): Promise<void> {
  const name = `*.${domain}`;
  const records = await cf(
    config,
    "GET",
    `/zones/${zoneId}/dns_records?name=${encodeURIComponent(name)}`,
  );
  if ((records ?? []).length > 0) return;
  await cf(config, "POST", `/zones/${zoneId}/dns_records`, {
    type: "AAAA",
    name,
    content: "100::",
    proxied: true,
    comment: "vibe: wildcard for dispatch worker route",
  });
}
