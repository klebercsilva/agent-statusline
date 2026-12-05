import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { calculateUsageCost, modelRates } from "../src/pricing.mjs";
import { ANSI, formatDuration, formatTokens, isSubscriptionSession, renderStatusline } from "../src/statusline.mjs";
import {
  getAntigravitySessionCost,
  getTodayTotalCost,
  parseAntigravityDbCost,
  parseClaudeJsonlCost,
  parseCodexJsonlCost,
} from "../src/usage.mjs";

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/agent-statusline.mjs");

// Minimal protobuf encoders for constructing authentic Antigravity SQLite test fixtures.
function encodeVarint(value) {
  let n = BigInt(value);
  const bytes = [];
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

const pbVarintField = (num, val) => Buffer.concat([encodeVarint((num << 3) | 0), encodeVarint(val)]);
const pbBytesField = (num, buf) => Buffer.concat([encodeVarint((num << 3) | 2), encodeVarint(buf.length), buf]);
const pbStringField = (num, str) => pbBytesField(num, Buffer.from(str, "utf8"));

function buildGenMetadataBlob({ model, inputTokens, outputTokens, cacheWriteTokens = 0, cacheReadTokens = 0, responseId, createdAt }) {
  const usageParts = [
    pbVarintField(2, inputTokens),
    pbVarintField(3, outputTokens),
  ];
  if (cacheWriteTokens > 0) usageParts.push(pbVarintField(4, cacheWriteTokens));
  if (cacheReadTokens > 0) usageParts.push(pbVarintField(5, cacheReadTokens));
  if (responseId) usageParts.push(pbStringField(11, responseId));

  const chatParts = [
    pbBytesField(4, Buffer.concat(usageParts)),
    pbStringField(19, model),
  ];
  if (createdAt) {
    chatParts.push(pbBytesField(9, pbStringField(4, createdAt)));
  }

  return pbBytesField(1, Buffer.concat(chatParts));
}

function createAntigravityDb(dbPath, rows) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB)");
  const insert = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
  rows.forEach((row, i) => insert.run(i, buildGenMetadataBlob(row)));
  db.close();
}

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

test("modelRates resolves Gemini 4, Claude 5.5/4.x, and Codex rates accurately", () => {
  assert.deepEqual(modelRates("Gemini 4 Neon (High)"), { in: 3.0, out: 15.0, cacheWrite: 3.0, cacheRead: 0.15 });
  assert.deepEqual(modelRates("gemini-4-carbon"), { in: 4.0, out: 20.0, cacheWrite: 4.0, cacheRead: 0.2 });
  assert.deepEqual(modelRates("gemini-4-hydrogen-tiered-high"), { in: 1.5, out: 7.5, cacheWrite: 1.5, cacheRead: 0.075 });
  assert.deepEqual(modelRates("claude-opus-5-5"), { in: 4.0, out: 20.0, cacheWrite: 5.0, cacheRead: 0.2 });
  assert.deepEqual(modelRates("claude-sonnet-5-5"), { in: 2.0, out: 10.0, cacheWrite: 2.5, cacheRead: 0.1 });
  assert.deepEqual(modelRates("claude-opus-4-6"), { in: 5.0, out: 25.0, cacheWrite: 6.25, cacheRead: 0.5 });
  assert.deepEqual(modelRates("gpt-5.3-codex"), { in: 1.75, out: 14.0, cacheWrite: 1.75, cacheRead: 0.175 });

  // Verify cache read calculation matches CodeBurn on real gemini-4-neon numbers
  const cost = calculateUsageCost("gemini-4-neon", {
    inputTokens: 511_379,
    outputTokens: 73_664,
    cacheWriteTokens: 0,
    cacheReadTokens: 10_182_333,
  });
  assert.equal(cost.toFixed(2), "4.17");
});

test("renders full Antigravity CLI payload with Gemini 4 Neon pricing and today total", () => {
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
    "Model: Gemini 4 Neon (High) | Ctx: 157.5k | Total: 193.5k | Cost: $1.00 | 5h: 79% left (resets in 4h 34m) | Weekly: 63% left",
  );

  const withLocalCosts = renderStatusline(payload, { noColor: true, sessionCostUsd: 0.584, todayCostUsd: 9.631 });
  assert.equal(
    withLocalCosts,
    "Model: Gemini 4 Neon (High) | Ctx: 157.5k | Total: 193.5k | Cost: $0.58 ($9.63 today) | 5h: 79% left (resets in 4h 34m) | Weekly: 63% left",
  );

  const colored = renderStatusline(payload, { sessionCostUsd: 0.584, todayCostUsd: 9.631 });
  assert.ok(colored.includes(`${ANSI.cyan}Model: Gemini 4 Neon (High)`));
  assert.ok(colored.includes(`${ANSI.brightBlack}Ctx: 157.5k`));
  assert.ok(colored.includes(`${ANSI.magenta}Total: 193.5k`));
  assert.ok(colored.includes(`${ANSI.green}Cost: $0.58 ($9.63 today)`));
  assert.ok(colored.includes(`${ANSI.yellow}5h: 79% left (resets in 4h 34m)`));
  assert.ok(colored.includes(`${ANSI.brightBlue}Weekly: 63% left`));
});

test("clamps today total to at least session cost when stdin is ahead of disk flush", () => {
  const payload = {
    model: { display_name: "Claude Opus 5.5" },
    context_window: { total_input_tokens: 1000, total_output_tokens: 500, current_usage: null },
    cost: { total_cost_usd: 1.25 },
  };
  const out = renderStatusline(payload, { noColor: true, todayCostUsd: 0.8 });
  assert.equal(out, "Model: Claude Opus 5.5 | Ctx: 0 | Total: 1.5k | Cost: $1.25 ($1.25 today)");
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

test("omits quota limits on non-subscription sessions (payload, metered routes, and provider-matched API keys)", () => {
  const basePayload = {
    model: { id: "claude-sonnet-4-6", display_name: "Claude Sonnet" },
    context_window: { total_input_tokens: 5000, total_output_tokens: 2000, context_window_size: 200000, used_percentage: 10, current_usage: null },
    cost: { total_cost_usd: 0.12 },
    rate_limits: {
      five_hour: { used_percentage: 25 },
      seven_day: { used_percentage: 40 },
    },
  };

  // Explicit payload billing/auth flags omit 5h and Weekly
  assert.equal(
    renderStatusline({ ...basePayload, billing_mode: "metered" }, { noColor: true }),
    "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12",
  );
  assert.equal(isSubscriptionSession({ ...basePayload, auth_mode: "api_key" }), false);
  assert.equal(isSubscriptionSession({ ...basePayload, is_subscription: false }), false);
  assert.equal(isSubscriptionSession({ ...basePayload, route: "bedrock" }), false);
  assert.equal(isSubscriptionSession({ model: { id: "vertex_ai/gemini-4-neon" } }), false);

  // Provider-matched API key env hides quota; unrelated provider API key preserves quota
  assert.equal(
    renderStatusline(basePayload, { noColor: true, env: { ANTHROPIC_API_KEY: "sk-ant-test" } }),
    "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12",
  );
  assert.equal(
    renderStatusline(basePayload, { noColor: true, env: { OPENAI_API_KEY: "sk-openai-test" } }),
    "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12 | 5h: 75% left | Weekly: 60% left",
  );
  assert.equal(
    renderStatusline(basePayload, { noColor: true, env: { CLAUDE_CODE_USE_BEDROCK: "1" } }),
    "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12",
  );

  // Explicit env/option overrides win
  assert.equal(
    isSubscriptionSession(basePayload, { env: { ANTHROPIC_API_KEY: "sk-ant-test", AGENT_STATUSLINE_SUBSCRIPTION: "1" } }),
    true,
  );
  assert.equal(isSubscriptionSession(basePayload, { env: { AGENT_STATUSLINE_SUBSCRIPTION: "0" } }), false);
  assert.equal(isSubscriptionSession(basePayload, { isSubscription: false }), false);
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

test("parses Antigravity SQLite DBs with cache reads, deduplication, and day bounds", () => {
  const root = mkdtempSync(join(tmpdir(), "agy-statusline-ag-"));
  try {
    const dbPath = join(root, "conv-1.db");
    const todayIso = new Date().toISOString();
    const yesterdayIso = new Date(Date.now() - 36 * 3600 * 1000).toISOString();

    createAntigravityDb(dbPath, [
      { model: "gemini-4-neon", inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 1_000_000, responseId: "r1", createdAt: todayIso },
      // Duplicate responseId must be ignored
      { model: "gemini-4-neon", inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 1_000_000, responseId: "r1", createdAt: todayIso },
      // Yesterday call included in session cost, excluded from today's bounds
      { model: "gemini-4-carbon", inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 0, responseId: "r-old", createdAt: yesterdayIso },
    ]);

    // r1: 0.1M * 3 + 0.01M * 15 + 1M * 0.15 = 0.30 + 0.15 + 0.15 = $0.60
    // r-old: 0.1M * 4 + 0.01M * 20 = 0.40 + 0.20 = $0.60
    assert.equal(parseAntigravityDbCost(dbPath, null).toFixed(2), "1.20");
    assert.equal(getAntigravitySessionCost("conv-1", { roots: { antigravity: [root] } }).toFixed(2), "1.20");

    const now = new Date();
    const bounds = {
      start: new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime(),
      end: new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime(),
    };
    assert.equal(parseAntigravityDbCost(dbPath, bounds).toFixed(2), "0.60");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parses Claude Code and Codex JSONLs with streaming dedup and OpenAI cache normalization", () => {
  const root = mkdtempSync(join(tmpdir(), "agy-statusline-all-"));
  try {
    const now = new Date();
    const todayIso = now.toISOString();
    const bounds = {
      start: new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime(),
      end: new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime(),
    };

    // Claude JSONL: two streaming chunks with same message.id — only final chunk should count
    const claudeFile = join(root, "claude.jsonl");
    writeFileSync(
      claudeFile,
      [
        JSON.stringify({
          type: "assistant",
          timestamp: todayIso,
          message: { id: "msg_1", model: "claude-sonnet-4-6", usage: { input_tokens: 10_000, output_tokens: 10, cache_read_input_tokens: 100_000 } },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: todayIso,
          message: { id: "msg_1", model: "claude-sonnet-4-6", usage: { input_tokens: 10_000, output_tokens: 10_000, cache_read_input_tokens: 100_000 } },
        }),
      ].join("\n"),
    );
    // 0.01M * 3 + 0.01M * 15 + 0.1M * 0.3 = 0.03 + 0.15 + 0.03 = $0.21
    assert.equal(parseClaudeJsonlCost(claudeFile, bounds).toFixed(2), "0.21");

    // Codex JSONL: cached_input_tokens is inside input_tokens, and duplicate cumulative total_tokens must be ignored
    const codexFile = join(root, "rollout.jsonl");
    writeFileSync(
      codexFile,
      [
        JSON.stringify({ type: "turn_context", timestamp: todayIso, payload: { model: "gpt-5.4" } }),
        JSON.stringify({
          type: "event_msg",
          timestamp: todayIso,
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: 200_000, cached_input_tokens: 100_000, output_tokens: 10_000, total_tokens: 210_000 },
              last_token_usage: { input_tokens: 200_000, cached_input_tokens: 100_000, output_tokens: 10_000 },
            },
          },
        }),
        // Duplicate re-emission with identical cumulative total_tokens
        JSON.stringify({
          type: "event_msg",
          timestamp: todayIso,
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: 200_000, cached_input_tokens: 100_000, output_tokens: 10_000, total_tokens: 210_000 },
              last_token_usage: { input_tokens: 200_000, cached_input_tokens: 100_000, output_tokens: 10_000 },
            },
          },
        }),
      ].join("\n"),
    );
    // uncached = 100k * 2.5 = 0.25, cached = 100k * 0.25 = 0.025, output = 10k * 15 = 0.15 => $0.425
    assert.equal(parseCodexJsonlCost(codexFile, bounds).toFixed(3), "0.425");

    // Aggregate across all 3 providers via getTodayTotalCost
    const agDir = join(root, ".gemini", "antigravity-cli", "conversations");
    const claudeDir = join(root, ".claude", "projects", "proj-a");
    const codexDir = join(root, ".codex", "sessions", "2026");
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(codexDir, { recursive: true });

    createAntigravityDb(join(agDir, "conv-today.db"), [
      { model: "gemini-4-neon", inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 1_000_000, responseId: "r1", createdAt: todayIso },
    ]);
    writeFileSync(
      join(claudeDir, "sess.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: todayIso,
        message: { id: "msg_a", model: "claude-sonnet-4-6", usage: { input_tokens: 10_000, output_tokens: 10_000, cache_read_input_tokens: 100_000 } },
      }),
    );
    writeFileSync(
      join(codexDir, "rollout.jsonl"),
      [
        JSON.stringify({ type: "turn_context", timestamp: todayIso, payload: { model: "gpt-5.4" } }),
        JSON.stringify({
          type: "token_usage_record",
          timestamp: todayIso,
          payload: { response_id: "resp_1", usage: { input_tokens: 200_000, cached_input_tokens: 100_000, output_tokens: 10_000 } },
        }),
      ].join("\n"),
    );

    // 0.60 (Antigravity) + 0.21 (Claude) + 0.425 (Codex) = $1.235 -> $1.24
    const total = getTodayTotalCost({ homeDir: root, now });
    assert.equal(total.toFixed(3), "1.235");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI binary resolves local Antigravity session + daily totals and handles invalid stdin safely", () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "agy-statusline-home-"));
  try {
    const ok = execFileSync("node", [BIN], {
      input: JSON.stringify({ model: { display_name: "Codex" }, context_window: { total_input_tokens: 1000, total_output_tokens: 500 } }),
      env: { ...process.env, HOME: fakeHome, NO_COLOR: "1" },
      encoding: "utf8",
    });
    assert.equal(ok.trim(), "Model: Codex | Ctx: 0 | Total: 1.5k | Cost: $0.01");

    // Populate fakeHome with an Antigravity session DB + a sibling subagent DB from today
    const agDir = join(fakeHome, ".gemini", "antigravity-cli", "conversations");
    const todayIso = new Date().toISOString();
    createAntigravityDb(join(agDir, "active-conv.db"), [
      { model: "gemini-4-neon", inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 1_000_000, responseId: "r1", createdAt: todayIso },
    ]);
    createAntigravityDb(join(agDir, "subagent-conv.db"), [
      { model: "gemini-4-hydrogen-tiered-high", inputTokens: 200_000, outputTokens: 20_000, cacheReadTokens: 1_000_000, responseId: "r2", createdAt: todayIso },
    ]);

    const agyOut = execFileSync("node", [BIN], {
      input: JSON.stringify({
        conversation_id: "active-conv",
        model: { display_name: "Gemini 4 Neon (High)" },
        context_window: { total_input_tokens: 100_000, total_output_tokens: 10_000 },
        quota: {
          "gemini-5h": { remaining_fraction: 0.8, reset_in_seconds: 3600 },
          "gemini-weekly": { remaining_fraction: 0.6, reset_in_seconds: 86400 },
        },
      }),
      env: { ...process.env, HOME: fakeHome, NO_COLOR: "1", GEMINI_API_KEY: "", GOOGLE_API_KEY: "", GOOGLE_GENAI_USE_VERTEXAI: "" },
      encoding: "utf8",
    });
    // active-conv = $0.60; subagent-conv = 0.2*1.5 + 0.02*7.5 + 1.0*0.075 = 0.30 + 0.15 + 0.075 = $0.525; today = $1.125 -> $1.13
    assert.equal(
      agyOut.trim(),
      "Model: Gemini 4 Neon (High) | Ctx: 0 | Total: 110.0k | Cost: $0.60 ($1.13 today) | 5h: 80% left (resets in 1h 00m) | Weekly: 60% left",
    );

    // Same payload with GEMINI_API_KEY set omits 5h and Weekly quota segments
    const agyApiKeyOut = execFileSync("node", [BIN], {
      input: JSON.stringify({
        conversation_id: "active-conv",
        model: { display_name: "Gemini 4 Neon (High)" },
        context_window: { total_input_tokens: 100_000, total_output_tokens: 10_000 },
        quota: {
          "gemini-5h": { remaining_fraction: 0.8, reset_in_seconds: 3600 },
          "gemini-weekly": { remaining_fraction: 0.6, reset_in_seconds: 86400 },
        },
      }),
      env: { ...process.env, HOME: fakeHome, NO_COLOR: "1", GEMINI_API_KEY: "test-key" },
      encoding: "utf8",
    });
    assert.equal(agyApiKeyOut.trim(), "Model: Gemini 4 Neon (High) | Ctx: 0 | Total: 110.0k | Cost: $0.60 ($1.13 today)");

    const empty = execFileSync("node", [BIN], { input: "", env: { ...process.env, HOME: fakeHome }, encoding: "utf8" });
    assert.equal(empty, "");

    const bad = execFileSync("node", [BIN], { input: "{not json", env: { ...process.env, HOME: fakeHome }, encoding: "utf8" });
    assert.equal(bad, "");
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
