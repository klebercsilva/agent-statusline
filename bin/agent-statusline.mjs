#!/usr/bin/env node
// Model (cyan) | Ctx (brightBlack) | Total (magenta) | Cost (green) | 5h left (yellow/red) | Weekly left (brightBlue)

import { readFileSync } from "node:fs";
import { renderStatusline } from "../src/statusline.mjs";
import { resolveLocalCosts } from "../src/usage.mjs";

try {
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) process.exit(0);
  const data = JSON.parse(raw);
  const localCosts = process.env.AGENT_STATUSLINE_NO_LOCAL_COSTS
    ? { sessionCostUsd: null, todayCostUsd: null }
    : resolveLocalCosts(data);
  const line = renderStatusline(data, {
    noColor: Boolean(process.env.NO_COLOR),
    env: process.env,
    ...localCosts,
  });
  if (line) process.stdout.write(`${line}\n`);
} catch {
  // Never exit non-zero so host CLIs do not disable the statusline on transient input issues.
  process.exit(0);
}
