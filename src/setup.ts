import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import * as p from "@clack/prompts";
import pc from "picocolors";
import {
  ensureDispatchNamespace,
  ensureWildcardDns,
  ensureWorkerRoute,
  findZone,
} from "./cloudflare.js";
import { DISPATCHER_DIR, loadConfig, requireConfig } from "./config.js";

const execFileAsync = promisify(execFile);
const DISPATCHER_NAME = "vibe-dispatcher";

export async function runSetup(): Promise<void> {
  const config = loadConfig();
  requireConfig(config, ["cloudflareApiToken", "cloudflareAccountId", "vibeDomain"], "vibe setup");

  p.intro(pc.bgCyan(pc.black(" vibe setup ")));
  const spin = p.spinner();

  spin.start(`Ensuring dispatch namespace "${config.dispatchNamespace}"`);
  await ensureDispatchNamespace(config);
  spin.stop(`Dispatch namespace "${config.dispatchNamespace}" ready`);

  // The dispatcher's wrangler config is generated so the namespace binding
  // always matches VIBE_DISPATCH_NAMESPACE.
  writeFileSync(
    join(DISPATCHER_DIR, "wrangler.jsonc"),
    `${JSON.stringify(
      {
        name: DISPATCHER_NAME,
        main: "src/index.js",
        compatibility_date: "2026-07-01",
        dispatch_namespaces: [{ binding: "DISPATCH", namespace: config.dispatchNamespace }],
      },
      null,
      2,
    )}\n`,
  );

  spin.start("Deploying dispatch worker");
  try {
    await execFileAsync("npx", ["wrangler", "deploy"], {
      cwd: DISPATCHER_DIR,
      env: {
        ...process.env,
        CLOUDFLARE_API_TOKEN: config.cloudflareApiToken,
        CLOUDFLARE_ACCOUNT_ID: config.cloudflareAccountId,
        WRANGLER_SEND_METRICS: "false",
      },
    });
  } catch (err: any) {
    spin.stop("Dispatch worker deploy failed", 1);
    p.log.error(String(err.stderr ?? err.message));
    process.exit(1);
  }
  spin.stop(`Dispatch worker "${DISPATCHER_NAME}" deployed`);

  spin.start(`Looking up zone for ${config.vibeDomain}`);
  const zone = await findZone(config, config.vibeDomain);
  if (!zone) {
    spin.stop("Zone not found", 1);
    p.note(
      [
        `No Cloudflare zone found for ${pc.bold(config.vibeDomain)}.`,
        "Finish routing manually in the Cloudflare dashboard:",
        `  1. Add a worker route ${pc.cyan(`*.${config.vibeDomain}/*`)} → ${DISPATCHER_NAME}`,
        `  2. Add a proxied DNS record ${pc.cyan(`*.${config.vibeDomain}`)} (AAAA 100::)`,
      ].join("\n"),
      "Manual steps",
    );
    p.outro("Setup finished with manual steps remaining.");
    return;
  }
  spin.stop(`Zone: ${zone.name}`);

  spin.start("Creating wildcard route and DNS record");
  const pattern = await ensureWorkerRoute(config, zone.id, config.vibeDomain, DISPATCHER_NAME);
  await ensureWildcardDns(config, zone.id, config.vibeDomain);
  spin.stop(`Route ${pattern} → ${DISPATCHER_NAME}`);

  p.outro(
    `Done. Deployed apps will be live at ${pc.cyan(`https://{app}.${config.vibeDomain}`)}`,
  );
}
