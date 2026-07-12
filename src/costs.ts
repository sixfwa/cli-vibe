import pc from "picocolors";
import { listDeploys, type DeployRow } from "./stats.js";

/**
 * Cost estimation from recorded deploys. Rates spot-verified against vendor
 * pricing pages on 2026-07-12:
 * - WfP: $25/mo base; deploys are free API calls; 20M req + 60M CPU-ms +
 *   1,000 scripts included. (developers.cloudflare.com WfP pricing)
 * - Vercel remote builds: billed per CPU-minute on the build machine.
 *   (vercel.com/docs/builds/managing-builds)
 * - Vercel Sandbox (where the agent + all sandbox builds run): Active CPU
 *   per vCPU-hour + Provisioned Memory per GB-hour. (vercel.com/docs/sandbox/pricing)
 */
const RATES = {
  wfpBasePerMonth: 25,
  wfpIncludedScripts: 1000,
  wfpPerScriptPerMonth: 0.02,
  vercelProSeatPerMonth: 20,
  vercelBuildPerCpuMinute: 0.0035,
  buildMachineVcpus: 4,
  sandboxCpuPerVcpuHour: 0.128,
  sandboxMemPerGbHour: 0.0212,
  sandboxVcpus: 4,
  sandboxMemGb: 8,
  sandboxCreation: 0.0000006,
};

const ASSUMPTIONS = {
  /** Non-build portion of a remote deploy (upload+READY+alias) — proxied from the prebuilt path's measured upload average. */
  remoteOverheadS: 8.5,
  /** Effective busy vCPUs during a sandbox build (builds rarely saturate all 4). */
  sandboxBusyVcpusDuringBuild: 2,
  /** Sandbox lifetime per app outside deploys: create + npm install + CLI installs + one agent turn + sync. */
  pipelineFixedS: 240,
};

interface PipelineAgg {
  n: number;
  totalS: number;
  buildS: number;
}

export function runCosts(): void {
  const rows = listDeploys({ limit: 100_000 });
  if (rows.length === 0) {
    console.log(pc.dim("No deploys recorded yet — nothing to estimate."));
    return;
  }

  const agg = { cloudflare: zero(), remote: zero(), prebuilt: zero() };
  const apps = new Map<string, DeployRow[]>();
  for (const row of rows) {
    if (!row.ok) continue;
    const key =
      row.target === "cloudflare" ? "cloudflare" : row.buildMs === null ? "remote" : "prebuilt";
    agg[key].n++;
    agg[key].totalS += row.totalMs / 1000;
    agg[key].buildS += (row.buildMs ?? 0) / 1000;
    apps.set(row.app, [...(apps.get(row.app) ?? []), row]);
  }

  // — Platform-side deploy costs (from recorded rows) —
  // Cloudflare: script upload API calls are unbilled.
  const cfDeployCost = 0;
  // Vercel remote: the build runs on Vercel's 4-vCPU build machine; billable
  // CPU-minutes estimated as (total − upload/ready overhead) × machine vCPUs.
  const remoteBuildCpuMin =
    Math.max(0, agg.remote.totalS - agg.remote.n * ASSUMPTIONS.remoteOverheadS) *
    (RATES.buildMachineVcpus / 60);
  const remoteBuildCost = remoteBuildCpuMin * RATES.vercelBuildPerCpuMinute;
  // Vercel prebuilt: artifact upload is unbilled (build already paid for in sandbox).
  const prebuiltDeployCost = 0;

  // — Harness (Vercel Sandbox) costs, modeled per app pipeline —
  let sandboxHours = 0;
  let sandboxBuildCpuHours = 0;
  for (const [, appRows] of apps) {
    const deploysS = appRows.reduce((s, r) => s + r.totalMs / 1000, 0);
    sandboxHours += (ASSUMPTIONS.pipelineFixedS + deploysS) / 3600;
    const sandboxBuiltS = appRows.reduce((s, r) => s + (r.buildMs ?? 0) / 1000, 0);
    sandboxBuildCpuHours += (sandboxBuiltS / 3600) * ASSUMPTIONS.sandboxBusyVcpusDuringBuild;
  }
  const sandboxMemCost = sandboxHours * RATES.sandboxMemGb * RATES.sandboxMemPerGbHour;
  const sandboxCpuCost = sandboxBuildCpuHours * RATES.sandboxCpuPerVcpuHour;
  const sandboxCreations = apps.size * RATES.sandboxCreation;
  const sandboxCost = sandboxMemCost + sandboxCpuCost + sandboxCreations;

  const cfScriptOverage =
    Math.max(0, apps.size - RATES.wfpIncludedScripts) * RATES.wfpPerScriptPerMonth;

  const money = (v: number) => (v < 0.005 && v > 0 ? "<$0.01" : `$${v.toFixed(2)}`);
  const line = (label: string, value: string, note = "") =>
    console.log(`  ${label.padEnd(46)} ${value.padEnd(9)}${pc.dim(note)}`);

  console.log(pc.bold(`\nCost estimate from ${rows.filter((r) => r.ok).length} recorded deploys across ${apps.size} apps\n`));

  console.log(pc.bold(pc.cyan("Platform-side deploy costs (marginal)")));
  line(`Cloudflare uploads (${agg.cloudflare.n} deploys)`, money(cfDeployCost), "API calls are unbilled");
  line(
    `Vercel remote builds (${agg.remote.n} deploys)`,
    money(remoteBuildCost),
    `~${Math.round(remoteBuildCpuMin)} build CPU-min @ $${RATES.vercelBuildPerCpuMinute}/min`,
  );
  line(`Vercel prebuilt uploads (${agg.prebuilt.n} deploys)`, money(prebuiltDeployCost), "artifact upload unbilled");

  console.log(pc.bold(pc.cyan("\nHarness costs — Vercel Sandbox (agent + sandbox builds)")));
  line(
    `Provisioned memory (~${sandboxHours.toFixed(1)} sandbox-hrs × ${RATES.sandboxMemGb}GB)`,
    money(sandboxMemCost),
    `@ $${RATES.sandboxMemPerGbHour}/GB-hr`,
  );
  line(
    `Active CPU during builds (~${(sandboxBuildCpuHours * 60).toFixed(0)} vCPU-min)`,
    money(sandboxCpuCost),
    `@ $${RATES.sandboxCpuPerVcpuHour}/vCPU-hr`,
  );
  line(`Sandbox creations (${apps.size})`, money(sandboxCreations), "");
  console.log(pc.dim("  (LLM/AI Gateway generation costs are not recorded in the deploy DB — check the gateway dashboard.)"));

  console.log(pc.bold(pc.cyan("\nFixed / subscriptions (monthly, not per-deploy)")));
  line("Workers for Platforms base", money(RATES.wfpBasePerMonth), `includes ${RATES.wfpIncludedScripts} scripts; fleet uses ${apps.size}`);
  if (cfScriptOverage > 0) line("WfP script overage", money(cfScriptOverage), "");
  line("Vercel Pro seat", money(RATES.vercelProSeatPerMonth), "includes $20/mo usage credit");

  const perDeploy = (cost: number, n: number) => (n > 0 ? money(cost / n) : "—");
  console.log(pc.bold(pc.cyan("\nMarginal cost per deploy (incl. sandbox share) and per 1,000 deploys")));
  const cfShare = shareOfSandbox(agg.cloudflare, agg, sandboxCost);
  const reShare = shareOfSandbox(agg.remote, agg, sandboxCost);
  const preShare = shareOfSandbox(agg.prebuilt, agg, sandboxCost);
  line("Cloudflare", perDeploy(cfShare, agg.cloudflare.n), `→ ${money((cfShare / Math.max(agg.cloudflare.n, 1)) * 1000)} per 1k deploys`);
  line("Vercel remote", perDeploy(remoteBuildCost + reShare, agg.remote.n), `→ ${money(((remoteBuildCost + reShare) / Math.max(agg.remote.n, 1)) * 1000)} per 1k deploys`);
  line("Vercel prebuilt", perDeploy(preShare, agg.prebuilt.n), `→ ${money((preShare / Math.max(agg.prebuilt.n, 1)) * 1000)} per 1k deploys`);

  console.log(pc.bold(pc.cyan("\nAssumptions")));
  console.log(pc.dim(`  · Remote-deploy non-build overhead: ${ASSUMPTIONS.remoteOverheadS}s (proxied from measured prebuilt upload avg)`));
  console.log(pc.dim(`  · Sandbox builds keep ~${ASSUMPTIONS.sandboxBusyVcpusDuringBuild} of ${RATES.sandboxVcpus} vCPUs busy; I/O waits are unbilled`));
  console.log(pc.dim(`  · Sandbox lifetime per app: ${ASSUMPTIONS.pipelineFixedS}s (boot/install/agent) + recorded deploy durations`));
  console.log(pc.dim("  · Serving-time costs (requests/CPU/memory at runtime) excluded — negligible for probe-only traffic"));
  console.log(pc.dim("  · Rates from vendor pricing pages as of 2026-07-12; treat totals as order-of-magnitude\n"));
}

function zero(): PipelineAgg {
  return { n: 0, totalS: 0, buildS: 0 };
}

/** Apportion shared sandbox cost to a pipeline by its share of recorded deploy time. */
function shareOfSandbox(
  pipeline: PipelineAgg,
  all: { cloudflare: PipelineAgg; remote: PipelineAgg; prebuilt: PipelineAgg },
  sandboxCost: number,
): number {
  const totalS = all.cloudflare.totalS + all.remote.totalS + all.prebuilt.totalS;
  return totalS > 0 ? sandboxCost * (pipeline.totalS / totalS) : 0;
}
