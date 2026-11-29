import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { ANSI, formatDuration, formatTokens, renderStatusline } from "../src/statusline.mjs";

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/agent-statusline.mjs");

test("formatTokens formats raw, k, and M cleanly", () => {
  assert.equal(formatTokens(0), "0");
  assert.equal(formatTokens(512), "512");
  assert.equal(formatTokens(1540), "1.5k");
  assert.equal(formatTokens(1_250_000), "1.3M");
  assert.equal(formatTokens(-10), "0");
});

test("formatDuration formats minutes, hours with space, and days", () => {
  assert.equal(formatDuration(0), null);
  assert.equal(formatDuration(45), "1m");
  assert.equal(formatDuration(15660), "4h 21m");
  assert.equal(formatDuration(14460), "4h 01m");
  assert.equal(formatDuration(500289), "5d 18h");
});

test("renders full Antigravity CLI payload with distinct colors and parity", () => {
  const payload = {
    model: { id: "Gemini 4 Neon (High)", display_name: "Gemini 4 Neon (High)" },
    context_window: {
      total_input_tokens: 158871,
      total_output_tokens: 34606,
      context_window_size: 1048576,
      used_percentage: 15.15,
      current_usage: { input_tokens: 2381, output_tokens: 309, cache_creation_input_tokens: 0, cache_read_input_tokens: 155107 },
    },
    quota: {
      "gemini-5h": { remaining_fraction: 0.786, reset_in_seconds: 16479 },
      "gemini-weekly": { remaining_fraction: 0.631, reset_in_seconds: 500289 },
      "3p-5h": { remaining_fraction: 1, reset_in_seconds: 0 },
      "3p-weekly": { remaining_fraction: 1, reset_in_seconds: 0 },
    },
  };

  const plain = renderStatusline(payload, { noColor: true });
  assert.equal(
    plain,
    "Model: Gemini 4 Neon (High) | Ctx: 157.5k | Total: 193.5k | Cost: $0.73 | 5h: 79% left (resets in 4h 34m) | Weekly: 63% left",
  );

  const colored = renderStatusline(payload);
  assert.ok(colored.includes(`${ANSI.cyan}Model: Gemini 4 Neon (High)`));
  assert.ok(colored.includes(`${ANSI.brightBlack}Ctx: 157.5k`));
  assert.ok(colored.includes(`${ANSI.magenta}Total: 193.5k`));
  assert.ok(colored.includes(`${ANSI.green}Cost: $0.73`));
  assert.ok(colored.includes(`${ANSI.yellow}5h: 79% left (resets in 4h 34m)`));
  assert.ok(colored.includes(`${ANSI.brightBlue}Weekly: 63% left`));
});

test("switches 5h color to red below 20% and selects 3p buckets for Claude models", () => {
  const payload = {
    model: { display_name: "Claude Opus" },
    context_window: { total_input_tokens: 1000, total_output_tokens: 500, current_usage: null },
    cost: { total_cost_usd: 1.25 },
    quota: {
      "gemini-5h": { remaining_fraction: 0.9, reset_in_seconds: 3600 },
      "3p-5h": { remaining_fraction: 0.15, reset_in_seconds: 1800 },
      "3p-weekly": { remaining_fraction: 0.55, reset_in_seconds: 86400 },
    },
  };

  const colored = renderStatusline(payload);
  assert.ok(colored.includes(`${ANSI.green}Cost: $1.25`));
  assert.ok(colored.includes(`${ANSI.red}5h: 15% left (resets in 30m)`));
  assert.ok(colored.includes(`${ANSI.brightBlue}Weekly: 55% left`));
});

test("supports Claude Code rate_limits schema (used_percentage)", () => {
  const payload = {
    model: { display_name: "Claude Sonnet" },
    context_window: { total_input_tokens: 5000, total_output_tokens: 2000, context_window_size: 200000, used_percentage: 10, current_usage: null },
    cost: { total_cost_usd: 0.12 },
    rate_limits: {
      five_hour: { used_percentage: 25 },
      seven_day: { used_percentage: 40 },
    },
  };

  assert.equal(
    renderStatusline(payload, { noColor: true }),
    "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12 | 5h: 75% left | Weekly: 60% left",
  );
});

test("CLI binary handles valid JSON, empty stdin, and malformed JSON safely", () => {
  const ok = execFileSync("node", [BIN], {
    input: JSON.stringify({ model: { display_name: "Codex" }, context_window: { total_input_tokens: 1000, total_output_tokens: 500 } }),
    env: { ...process.env, NO_COLOR: "1" },
    encoding: "utf8",
  });
  assert.equal(ok.trim(), "Model: Codex | Ctx: 0 | Total: 1.5k | Cost: $0.01");

  const empty = execFileSync("node", [BIN], { input: "", encoding: "utf8" });
  assert.equal(empty, "");

  const bad = execFileSync("node", [BIN], { input: "{not json", encoding: "utf8" });
  assert.equal(bad, "");
});
