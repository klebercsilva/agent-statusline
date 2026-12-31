#!/usr/bin/env node

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readPricingCache, refreshPricingCache, shouldRefreshPricingCache } from "../src/pricing.mjs";
import { isCacheTtlDisabled, isSubscriptionSession, isTruthyEnv, renderStatusline } from "../src/statusline.mjs";
import { resolveSharedSessionData } from "../src/usage.mjs";

const SELF_BIN = fileURLToPath(import.meta.url);
const arg = process.argv[2];

function spawnBackgroundRefresh() {
  try {
    const child = spawn(process.execPath, [SELF_BIN, "--refresh-pricing-bg"], {
      detached: true,
      stdio: "ignore",
      env: process.env,
    });
    child.unref();
  } catch {
    // Non-fatal: next start can retry.
  }
}

async function main() {
  if (arg === "--help" || arg === "-h") {
    process.stdout.write(
      "Usage: agent-statusline [--refresh-pricing | --version | --help]\n" +
        "Reads agent session JSON from stdin and prints a single-line ANSI status bar.\n",
    );
    return;
  }
  if (arg === "--version" || arg === "-v") {
    const pkg = JSON.parse(readFileSync(join(dirname(SELF_BIN), "../package.json"), "utf8"));
    process.stdout.write(`${pkg.version}\n`);
    return;
  }
  if (arg === "--refresh-pricing-bg") {
    await refreshPricingCache();
    return;
  }
  if (arg === "--refresh-pricing") {
    const res = await refreshPricingCache({ timeoutMs: 10_000 });
    if (res.status === "error" || res.status === "unavailable") {
      process.stderr.write("Failed to refresh LiteLLM pricing cache.\n");
      process.exit(1);
    }
    process.stdout.write(`LiteLLM pricing cache ${res.status} (${res.count} models).\n`);
    return;
  }

  if (process.stdin.isTTY) return;
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) return;
  const data = JSON.parse(raw);

  if (!isTruthyEnv(process.env.AGENT_STATUSLINE_NO_PRICING_REFRESH)) {
    const cache = readPricingCache();
    if (!cache) {
      await refreshPricingCache({ timeoutMs: 2500 });
    } else if (shouldRefreshPricingCache(cache)) {
      spawnBackgroundRefresh();
    }
  }

  const isSubscription = isSubscriptionSession(data, { env: process.env });
  const now = Date.now();
  const localData = await resolveSharedSessionData(data, {
    now,
    env: process.env,
    includeCosts: !isTruthyEnv(process.env.AGENT_STATUSLINE_NO_LOCAL_COSTS),
    includeCacheState: !isSubscription && !isCacheTtlDisabled(process.env),
  });

  const line = renderStatusline(data, {
    now,
    noColor: Boolean(process.env.NO_COLOR),
    env: process.env,
    isSubscription,
    ...localData,
  });
  if (line) process.stdout.write(`${line}\n`);
}

main().catch(() => {
  // Never exit non-zero so host CLIs do not disable the statusline on transient input issues.
  process.exit(0);
});
