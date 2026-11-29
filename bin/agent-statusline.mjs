#!/usr/bin/env node
// Model (cyan) | Ctx (brightBlack) | Total (magenta) | Cost (green) | 5h left (yellow/red) | Weekly left (brightBlue)

import { readFileSync } from "node:fs";
import { renderStatusline } from "../src/statusline.mjs";

try {
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) process.exit(0);
  const line = renderStatusline(JSON.parse(raw), { noColor: Boolean(process.env.NO_COLOR) });
  if (line) process.stdout.write(`${line}\n`);
} catch {
  // Never exit non-zero so host CLIs do not disable the statusline on transient input issues.
  process.exit(0);
}
