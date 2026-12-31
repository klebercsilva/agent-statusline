import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  REFRESH_COOLDOWN_MS,
  RETRY_COOLDOWN_MS,
  calculateUsageCost,
  getPricingCachePath,
  modelRates,
  shouldRefreshPricingCache,
  stripLiteLLMData,
} from "../src/pricing.mjs";
import {
  ANSI,
  DEFAULT_CACHE_TTL_SECONDS,
  ONE_HOUR_CACHE_TTL_SECONDS,
  formatCacheDuration,
  formatDuration,
  formatTokens,
  isSubscriptionSession,
  parseTtlSeconds,
  renderStatusline,
  resolveCacheTtlStatus,
} from "../src/statusline.mjs";
import {
  getAntigravitySessionCost,
  getLocalDayBounds,
  getTodayTotalCost,
  parseAntigravityDb,
  parseAntigravityDbCost,
  parseClaudeJsonlCacheState,
  parseClaudeJsonlCost,
  parseCodexJsonlCacheState,
  parseCodexJsonlCost,
  resolveLocalSessionData,
  resolveSharedSessionData,
  resolveSessionCacheState,
} from "../src/usage.mjs";

// Match the CLI's optional SQLite support without hiding unrelated import errors.
let DatabaseSync;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch (error) {
  if (error.code !== "ERR_UNKNOWN_BUILTIN_MODULE") throw error;
}

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/agent-statusline.mjs");

// Representative stripped LiteLLM pricing map ([in, out, cacheWrite, cacheRead] USD / 1M tokens).
const SAMPLE_PRICING_MAP = Object.freeze({
  "gemini-4-neon": [3, 15, null, 0.15],
  "gemini-4-carbon": [4, 20, null, 0.2],
  "gemini-4-hydrogen": [1.5, 7.5, null, 0.075],
  "claude-opus-4-6": [5, 25, 6.25, 0.5],
  "claude-opus-5-5": [4, 20, 5, 0.2],
  "claude-sonnet-4-6": [3, 15, 3.75, 0.3],
  "claude-sonnet-5-5": [2, 10, 2.5, 0.1],
  "gpt-5.3-codex": [1.75, 14, null, 0.175],
  "gpt-5.4": [2.5, 15, null, 0.25],
  "deepseek-v3.2": [0.28, 0.42, null, 0.028],
});

function tempDir(t) {
  const root = mkdtempSync(join(tmpdir(), "statusline-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeJsonl(path, entries) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n"));
}

function claudeTurn(timestamp, id, usage, model = "claude-sonnet-4-6") {
  return { type: "assistant", timestamp, message: { id, model, usage } };
}

function codexCount(timestamp, usage, totalTokens) {
  const info = { last_token_usage: usage };
  if (totalTokens !== undefined) info.total_token_usage = { ...usage, total_tokens: totalTokens };
  return { type: "event_msg", timestamp, payload: { type: "token_count", info } };
}

function writeSampleCache(homeDir) {
  const cachePath = join(homeDir, ".cache", "agent-statusline", "litellm-pricing.json");
  mkdirSync(dirname(cachePath), { recursive: true });
  writeFileSync(cachePath, JSON.stringify({ etag: '"v1"', checkedAt: Date.now(), updatedAt: Date.now(), models: SAMPLE_PRICING_MAP }));
  return cachePath;
}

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

function buildGenMetadataBlob({
  model,
  modelEnum,
  displayName,
  inputTokens,
  outputTokens,
  cacheWriteTokens = 0,
  cacheReadTokens = 0,
  responseId,
  createdAt,
}) {
  const usageParts = [
    pbVarintField(2, inputTokens),
    pbVarintField(3, outputTokens),
  ];
  if (cacheWriteTokens > 0) usageParts.push(pbVarintField(4, cacheWriteTokens));
  if (cacheReadTokens > 0) usageParts.push(pbVarintField(5, cacheReadTokens));
  if (responseId) usageParts.push(pbStringField(11, responseId));

  const chatParts = [pbBytesField(4, Buffer.concat(usageParts))];
  if (model) chatParts.push(pbStringField(19, model));
  if (modelEnum) {
    chatParts.push(pbBytesField(20, Buffer.concat([pbStringField(1, "model_enum"), pbStringField(2, modelEnum)])));
  }
  if (displayName) chatParts.push(pbStringField(21, displayName));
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

test("Antigravity counts cache-only and split output rows with unpacked or packed steps", { skip: !DatabaseSync }, (t) => {
  const root = tempDir(t);
  const path = join(root, "steps.db");
  createAntigravityDb(path, []);
  const db = new DatabaseSync(path);
  const first = "2025-01-01T12:00:00Z";
  const second = "2025-01-02T12:00:00Z";
  try {
    const step = db.prepare("INSERT INTO steps (idx, metadata) VALUES (?, ?)");
    step.run(0, pbStringField(1, first));
    step.run(1, pbStringField(1, second));
    const insert = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
    const add = (idx, fields, stepField) => {
      const usage = pbBytesField(4, Buffer.concat(fields));
      const chat = pbBytesField(1, Buffer.concat([usage, pbStringField(19, "claude-sonnet-4-6")]));
      insert.run(idx, Buffer.concat([chat, stepField]));
    };
    add(0, [pbVarintField(5, 100_000)], pbVarintField(2, 0));
    add(1, [pbVarintField(4, 100_000)], pbVarintField(2, 0));
    const split = [pbVarintField(9, 40_000), pbVarintField(10, 60_000)];
    add(2, [pbVarintField(3, 0), ...split], pbBytesField(2, encodeVarint(1)));
    add(3, [pbVarintField(3, 10_000), ...split], pbBytesField(2, encodeVarint(1)));
  } finally {
    db.close();
  }
  const readAt = (iso) => {
    const start = Date.parse(iso);
    return parseAntigravityDb(path, { start, end: start + 1000 }, { pricingMap: SAMPLE_PRICING_MAP });
  };
  assert.equal(readAt(first).lastActivityMs, Date.parse(first));
  assert.equal(readAt(first).costUsd.toFixed(3), "0.405");
  assert.equal(readAt(second).costUsd.toFixed(2), "1.65");
});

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

test("Codex records from yesterday don't suppress today's token counts or their cumulative baseline", (t) => {
  const bounds = getLocalDayBounds(new Date(2026, 0, 10));
  const yesterday = new Date(bounds.start - 1000).toISOString();
  const today = new Date(bounds.start).toISOString();
  const count = (timestamp, tokens) => ({
    timestamp,
    type: "event_msg",
    payload: {
      model: "gpt-5.4",
      type: "token_count",
      info: { total_token_usage: { input_tokens: tokens, total_tokens: tokens } },
    },
  });
  const entries = [
    { timestamp: yesterday, type: "token_usage_record", payload: { response_id: "r1", usage: { input_tokens: 1000 } } },
    count(yesterday, 1000),
    count(today, 101_000),
    count(today, 101_000),
  ];
  const file = join(tempDir(t), "rollout.jsonl");
  writeJsonl(file, entries);
  assert.equal(parseCodexJsonlCost(file, bounds, new Set(), { pricingMap: SAMPLE_PRICING_MAP }), 0.25);
});

test("formatCacheDuration and parseTtlSeconds handle seconds, minutes, hours, and invalid inputs", () => {
  assert.equal(formatCacheDuration(0), null);
  assert.equal(formatCacheDuration(-5), null);
  assert.equal(formatCacheDuration(0.4), "1s");
  assert.equal(formatCacheDuration(45), "45s");
  assert.equal(formatCacheDuration(59), "59s");
  assert.equal(formatCacheDuration(60), "1m 00s");
  assert.equal(formatCacheDuration(65), "1m 05s");
  assert.equal(formatCacheDuration(272), "4m 32s");
  assert.equal(formatCacheDuration(300), "5m 00s");
  assert.equal(formatCacheDuration(3599), "59m 59s");
  assert.equal(formatCacheDuration(3600), "1h 00m");
  assert.equal(formatCacheDuration(3661), "1h 01m");

  assert.equal(parseTtlSeconds(300), 300);
  assert.equal(parseTtlSeconds(0.4), 1);
  assert.equal(parseTtlSeconds("0.2s"), 1);
  assert.equal(parseTtlSeconds("300"), 300);
  assert.equal(parseTtlSeconds("5m"), 300);
  assert.equal(parseTtlSeconds("1h"), 3600);
  assert.equal(parseTtlSeconds("90s"), 90);
  assert.equal(parseTtlSeconds("1.5m"), 90);
  assert.equal(parseTtlSeconds("0"), null);
  assert.equal(parseTtlSeconds("-5m"), null);
  assert.equal(parseTtlSeconds("invalid"), null);
});

test("local day bounds and cost lookups accept epoch milliseconds, including zero", () => {
  for (const date of [new Date(0), new Date(2026, 2, 8, 12), new Date(2026, 10, 1, 12)]) {
    const now = date.getTime();
    assert.deepEqual(getLocalDayBounds(now), getLocalDayBounds(date));
    const bounds = getLocalDayBounds(now);
    assert.ok(bounds.start <= now && now < bounds.end);
    assert.equal(new Date(bounds.end).getHours(), 0);
    assert.equal(getTodayTotalCost({ now, roots: {} }), null);
    assert.equal(resolveLocalSessionData({}, { now, roots: {} }).todayCostUsd, null);
  }
});

test("getPricingCachePath isolates homeDir and ignores blank XDG_CACHE_HOME", () => {
  const fromBlankXdg = getPricingCachePath({ env: { XDG_CACHE_HOME: "   " } });
  assert.ok(isAbsolute(fromBlankXdg));
  assert.equal(
    getPricingCachePath({ homeDir: "/tmp/custom-home", env: { XDG_CACHE_HOME: "/tmp/global-xdg" } }),
    "/tmp/custom-home/.cache/agent-statusline/litellm-pricing.json",
  );
  assert.equal(
    getPricingCachePath({ env: { XDG_CACHE_HOME: "/tmp/global-xdg" } }),
    "/tmp/global-xdg/agent-statusline/litellm-pricing.json",
  );

  assert.equal(REFRESH_COOLDOWN_MS, 24 * 60 * 60 * 1000);
  assert.equal(RETRY_COOLDOWN_MS, 5 * 60 * 1000);
  assert.equal(shouldRefreshPricingCache(null, 1000), true);
  assert.equal(shouldRefreshPricingCache({ checkedAt: 1000, models: SAMPLE_PRICING_MAP }, 1000 + REFRESH_COOLDOWN_MS - 1), false);
  assert.equal(shouldRefreshPricingCache({ checkedAt: 1000, models: SAMPLE_PRICING_MAP }, 1000 + REFRESH_COOLDOWN_MS), true);
  assert.equal(shouldRefreshPricingCache({ checkedAt: 1000, models: {} }, 1000 + RETRY_COOLDOWN_MS - 1), false);
  assert.equal(shouldRefreshPricingCache({ checkedAt: 1000, models: {} }, 1000 + RETRY_COOLDOWN_MS), true);
});

test("stripLiteLLMData filters non-chat/batch/ft/zero-cost entries, prefers maker rows, and preserves cache rates", () => {
  const stripped = stripLiteLLMData({
    sample_spec: { input_cost_per_token: 1, output_cost_per_token: 1 },
    "text-embedding-3-large": { mode: "embedding", input_cost_per_token: 1.3e-7, output_cost_per_token: 0 },
    "whisper-1": { mode: "audio_transcription", input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
    "gemini-4-neon:batch": { mode: "chat", input_cost_per_token: 1.5e-6, output_cost_per_token: 7.5e-6 },
    "ft:gpt-4o-2024-08-06": { mode: "chat", input_cost_per_token: 3.75e-6, output_cost_per_token: 15e-6 },
    "free-stub": { mode: "chat", input_cost_per_token: 0, output_cost_per_token: 0 },
    // Bare row missing cacheRead inherits cacheRead from matching maker row
    "gemini-4-neon": { mode: "chat", input_cost_per_token: 3e-6, output_cost_per_token: 15e-6 },
    // Reseller row should lose to first-party maker row
    "databricks/gemini-4-neon": { mode: "chat", input_cost_per_token: 3.75e-6, output_cost_per_token: 18.75e-6 },
    "gemini/gemini-4-neon": { mode: "chat", input_cost_per_token: 3e-6, output_cost_per_token: 15e-6, cache_read_input_token_cost: 1.5e-7 },
    "anthropic/claude-sonnet-4-6": {
      mode: "chat",
      input_cost_per_token: 3e-6,
      output_cost_per_token: 15e-6,
      cache_creation_input_token_cost: 3.75e-6,
      cache_read_input_token_cost: 3e-7,
      max_tokens: 64000,
      supports_vision: true,
    },
  });

  assert.deepEqual(stripped, {
    "claude-sonnet-4-6": [3, 15, 3.75, 0.3],
    "gemini-4-neon": [3, 15, null, 0.15],
  });
});

test("modelRates prefers dated snapshots and falls back to the base model for unknown dates", () => {
  const pricingMap = {
    "gpt-4o": [2.5, 10],
    "gpt-4o-2024-05-13": [5, 15],
    "claude-sonnet-4-20250514": [3, 15],
    "claude-sonnet-4@20250515": [4, 20],
    "claude-sonnet-4": [2, 10],
  };
  assert.equal(modelRates("openai/gpt-4o-2024-05-13", { pricingMap }).in, 5);
  assert.equal(modelRates("gpt-4o-2024-08-06", { pricingMap }).in, 2.5);
  assert.equal(modelRates("vertex_ai/claude-sonnet-4@20250514", { pricingMap }).in, 3);
  assert.equal(modelRates("vertex_ai/claude-sonnet-4@20250515", { pricingMap }).in, 4);
});

test("pricing strips effort and date suffixes in either order without collapsing variants", () => {
  const opts = { pricingMap: { "custom-model": [9, 13], "gemini-2.5-flash": [7, 10] } };
  assert.equal(modelRates("custom-model-05-20-thinking", opts).in, 9);
  assert.equal(modelRates("custom-model-thinking-05-20", opts).in, 9);
  assert.equal(modelRates("gemini-2.5-flash-05-20-thinking", opts).in, 7);
  assert.equal(modelRates("custom-model-mini-05-20-thinking", opts).in, 0.5);
});

test("prefix pricing stops at the longest initial key, including malformed rates", () => {
  const pricingMap = { custom: [8, 10], "custom-base": [6, 9], "custom-bad": null };
  const price = (name) => modelRates(name, { pricingMap }).in;
  assert.equal(price("custom-base-special"), 6);
  assert.equal(price("custom-bad"), 2);
  assert.equal(price("custom-bad-special"), 2);
  pricingMap["custom-new"] = [4, 7];
  assert.equal(price("custom-new"), 4);
  assert.equal(price("custom-new-special"), 8);
});

test("modelRates resolves display names, Bedrock/Vertex/gateway prefixes, dates, and distinct tiers", () => {
  const opts = { pricingMap: SAMPLE_PRICING_MAP };
  assert.deepEqual(modelRates("Gemini 4 Neon (High)", opts), { in: 3.0, out: 15.0, cacheWrite: 3.0, cacheRead: 0.15 });
  assert.deepEqual(modelRates("gemini-4-neon-preview-05-20", opts), { in: 3.0, out: 15.0, cacheWrite: 3.0, cacheRead: 0.15 });
  assert.deepEqual(modelRates("gemini-4-carbon", opts), { in: 4.0, out: 20.0, cacheWrite: 4.0, cacheRead: 0.2 });
  assert.deepEqual(modelRates("gemini-4-hydrogen-tiered-high", opts), { in: 1.5, out: 7.5, cacheWrite: 1.5, cacheRead: 0.075 });
  assert.deepEqual(modelRates("claude-opus-5-5", opts), { in: 4.0, out: 20.0, cacheWrite: 5.0, cacheRead: 0.2 });
  assert.deepEqual(modelRates("claude-opus-4-6[1m]", opts), { in: 5.0, out: 25.0, cacheWrite: 6.25, cacheRead: 0.5 });
  assert.deepEqual(modelRates("us.anthropic.claude-sonnet-4-6-v1:0", opts), { in: 3.0, out: 15.0, cacheWrite: 3.75, cacheRead: 0.3 });
  assert.deepEqual(
    modelRates("arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.anthropic.claude-opus-4-6-v1:0", opts),
    { in: 5.0, out: 25.0, cacheWrite: 6.25, cacheRead: 0.5 },
  );
  assert.deepEqual(modelRates("litellm_proxy/claude-sonnet-4.6", opts), { in: 3.0, out: 15.0, cacheWrite: 3.75, cacheRead: 0.3 });
  assert.deepEqual(modelRates("openrouter/deepseek/deepseek-v3.2", opts), { in: 0.28, out: 0.42, cacheWrite: 0.28, cacheRead: 0.028 });
  assert.deepEqual(modelRates("together_ai/deepseek-ai/DeepSeek-V3.2", opts), { in: 0.28, out: 0.42, cacheWrite: 0.28, cacheRead: 0.028 });
  assert.deepEqual(modelRates("gpt-5.3-codex", opts), { in: 1.75, out: 14.0, cacheWrite: 1.75, cacheRead: 0.175 });
  assert.deepEqual(modelRates("gpt-5.4-2026-03-01", opts), { in: 2.5, out: 15.0, cacheWrite: 2.5, cacheRead: 0.25 });

  // Distinct variant "mini" must not collapse onto "gpt-5.4" ($2.50/$15.00) in SAMPLE_PRICING_MAP
  assert.deepEqual(modelRates("gpt-5.4-mini", opts), { in: 0.75, out: 4.5, cacheWrite: 0.75, cacheRead: 0.075 });

  // Malformed cache tuple falls back cleanly instead of producing NaN
  assert.deepEqual(modelRates("gemini-4-carbon", { pricingMap: { "gemini-4-carbon": "corrupt" } }), {
    in: 4.0,
    out: 20.0,
    cacheWrite: 4.0,
    cacheRead: 0.2,
  });

  // Verify cache read calculation matches CodeBurn on real gemini-4-neon numbers
  const cost = calculateUsageCost("gemini-4-neon", {
    inputTokens: 511_379,
    outputTokens: 73_664,
    cacheWriteTokens: 0,
    cacheReadTokens: 10_182_333,
  }, opts);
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

  const plain = renderStatusline(payload, { noColor: true, pricingMap: SAMPLE_PRICING_MAP });
  assert.equal(
    plain,
    "Model: Gemini 4 Neon (High) | Ctx: 157.5k | Total: 193.5k | Cost: $1.00 | 5h: 79% left (resets in 4h 34m) | Weekly: 63% left",
  );

  // Prefers exact model.id for pricing while displaying model.display_name
  const idVsDisplay = renderStatusline(
    {
      model: { id: "claude-opus-5-5", display_name: "Claude Opus" },
      context_window: { total_input_tokens: 1_000_000, total_output_tokens: 0, current_usage: null },
    },
    { noColor: true, pricingMap: SAMPLE_PRICING_MAP },
  );
  assert.equal(idVsDisplay, "Model: Claude Opus | Ctx: 0 | Total: 1.0M | Cost: $4.00");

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

test("reported and local session costs skip price lookup, including a reported zero", () => {
  const data = { model: "demo", context_window: { total_input_tokens: 1_000_000 } };
  const options = {
    noColor: true,
    sessionCostUsd: 1.25,
    get pricingMap() { assert.fail("unexpected pricing lookup"); },
  };
  assert.match(renderStatusline(data, options), /Cost: \$1\.25$/);
  assert.match(renderStatusline({ ...data, cost: { total_usd: 0 } }, options), /Cost: \$0\.00$/);
});

test("only sessions starting since local midnight set a minimum for the displayed daily total", () => {
  const now = new Date(2026, 2, 8, 12);
  const midnight = getLocalDayBounds(now).start;
  const render = (data, todayCostUsd = 0.19) => renderStatusline(data, { noColor: true, now, todayCostUsd });
  const cost = { total_cost_usd: 0.20 };
  const today = { cost, session_started_at: new Date(midnight).toISOString() };
  assert.equal(render(today), "Cost: $0.20 ($0.20 today)");
  assert.equal(render(today, 0), "Cost: $0.20 ($0.20 today)");
  assert.equal(render(today, 0.45), "Cost: $0.20 ($0.45 today)");
  assert.equal(render(today, null), "Cost: $0.20");
  for (const start of [midnight - 1, now.getTime() + 1000, "invalid"]) {
    assert.equal(render({ cost, session_started_at: start }), "Cost: $0.20 ($0.19 today)");
  }
  const elapsed = now.getTime() - midnight;
  assert.equal(render({ cost: { ...cost, total_duration_ms: elapsed } }), "Cost: $0.20 ($0.20 today)");
  assert.equal(render({ cost: { ...cost, total_duration_ms: elapsed + 1 } }), "Cost: $0.20 ($0.19 today)");
});

test("keeps the logged daily total when the session start is unknown", () => {
  const payload = {
    model: { display_name: "Claude Opus 5.5" },
    context_window: { total_input_tokens: 1000, total_output_tokens: 500, current_usage: null },
    cost: { total_cost_usd: 1.25 },
  };
  const out = renderStatusline(payload, { noColor: true, todayCostUsd: 0.8 });
  assert.equal(out, "Model: Claude Opus 5.5 | Ctx: 0 | Total: 1.5k | Cost: $1.25 ($0.80 today)");
  assert.match(renderStatusline(payload, { noColor: true, todayCostUsd: 0 }), /\(\$0\.00 today\)/);
});

test("Gemini model IDs select Gemini quotas even when the label omits the provider", () => {
  const line = renderStatusline({
    model: { id: "gemini-4-neon", display_name: "Neon (High)" },
    quota: {
      "3p-5h": { remaining_fraction: 0.1 },
      "3p-weekly": { remaining_fraction: 0.2 },
      "gemini-5h": { remaining_fraction: 0.8 },
      "gemini-weekly": { remaining_fraction: 0.9 },
    },
  }, { noColor: true });
  assert.equal(line, "Model: Neon (High) | 5h: 80% left | Weekly: 90% left");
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

test("cloud provider flags affect only the matching model family", () => {
  const subscription = (model, env) => isSubscriptionSession({ model }, { env });
  for (const flag of ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) {
    const env = { [flag]: "1" };
    assert.equal(subscription("claude-sonnet-4-6", env), false);
    assert.equal(subscription("gemini-4-neon", env), true);
    assert.equal(subscription("gpt-5.4", env), true);
  }
  const vertex = { GOOGLE_GENAI_USE_VERTEXAI: "true" };
  assert.equal(subscription("claude-sonnet-4-6", vertex), true);
  assert.equal(subscription("gpt-5.4", vertex), true);
  assert.equal(subscription("gemini-4-neon", vertex), false);
});

test("omits quota limits on non-subscription sessions (payload, metered routes, LiteLLM proxy, and provider-matched API keys)", () => {
  const basePayload = {
    model: { id: "claude-sonnet-4-6", display_name: "Claude Sonnet" },
    context_window: { total_input_tokens: 5000, total_output_tokens: 2000, context_window_size: 200000, used_percentage: 10, current_usage: null },
    cost: { total_cost_usd: 0.12 },
    rate_limits: {
      five_hour: { used_percentage: 25 },
      seven_day: { used_percentage: 40 },
    },
  };

  assert.equal(
    renderStatusline({ ...basePayload, billing_mode: "metered" }, { noColor: true }),
    "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12",
  );
  assert.equal(isSubscriptionSession({ ...basePayload, auth_mode: "api_key" }), false);
  assert.equal(isSubscriptionSession({ ...basePayload, is_subscription: false }), false);
  assert.equal(isSubscriptionSession({ ...basePayload, is_subscription: true }, { env: { ANTHROPIC_API_KEY: "sk-ant" } }), true);
  assert.equal(isSubscriptionSession({ ...basePayload, route: "bedrock" }), false);
  assert.equal(isSubscriptionSession({ model: { id: "us.anthropic.claude-sonnet-4-6-v1:0" } }), false);
  assert.equal(isSubscriptionSession({ model: { id: "vertex_ai/gemini-4-neon" } }), false);
  assert.equal(isSubscriptionSession({ model: { id: "openai/o3" } }, { env: { OPENAI_API_KEY: "sk-openai-test" } }), false);

  assert.equal(
    renderStatusline(basePayload, { noColor: true, env: { ANTHROPIC_API_KEY: "sk-ant-test" } }),
    "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12",
  );
  // Whitespace-only env vars do not disable subscription quotas
  assert.equal(isSubscriptionSession(basePayload, { env: { ANTHROPIC_API_KEY: "   " } }), true);
  assert.equal(
    renderStatusline(basePayload, { noColor: true, env: { OPENAI_API_KEY: "sk-openai-test" } }),
    "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12 | 5h: 75% left | Weekly: 60% left",
  );
  assert.equal(
    renderStatusline(basePayload, { noColor: true, env: { CLAUDE_CODE_USE_BEDROCK: "1" } }),
    "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12",
  );

  assert.equal(
    isSubscriptionSession(basePayload, { env: { ANTHROPIC_API_KEY: "sk-ant-test", AGENT_STATUSLINE_SUBSCRIPTION: "1" } }),
    true,
  );
  assert.equal(isSubscriptionSession(basePayload, { env: { AGENT_STATUSLINE_SUBSCRIPTION: "0" } }), false);
  assert.equal(isSubscriptionSession(basePayload, { isSubscription: false }), false);

  // LiteLLM proxy detection
  assert.equal(isSubscriptionSession({ model: { id: "litellm_proxy/claude-sonnet-4-6" } }), false);
  assert.equal(isSubscriptionSession({ ...basePayload, route: "litellm" }), false);
  assert.equal(
    renderStatusline(basePayload, { noColor: true, env: { ANTHROPIC_BASE_URL: "http://localhost:4000", ANTHROPIC_AUTH_TOKEN: "sk-litellm" } }),
    "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12",
  );
  assert.equal(isSubscriptionSession({ model: { id: "deepseek-v3" } }, { env: { ANTHROPIC_BASE_URL: "http://localhost:4000" } }), false);
  assert.equal(isSubscriptionSession({ model: { id: "gpt-5.4" } }, { env: { OPENAI_BASE_URL: "http://localhost:4000/v1" } }), false);
  assert.equal(isSubscriptionSession(basePayload, { env: { LITELLM_API_KEY: "sk-litellm" } }), false);
  assert.equal(isSubscriptionSession(basePayload, { env: { LITELLM_BASE_URL: "http://localhost:4000" } }), false);

  // Official base URLs and unrelated proxy base URLs preserve subscription quotas
  assert.equal(isSubscriptionSession(basePayload, { env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" } }), true);
  assert.equal(
    isSubscriptionSession({ model: { display_name: "Gemini 4 Neon (High)" } }, { env: { ANTHROPIC_BASE_URL: "http://localhost:4000", ANTHROPIC_AUTH_TOKEN: "sk-litellm" } }),
    true,
  );
});

test("placeholder IDs use the display name to match provider API keys", () => {
  const data = {
    model: { id: "MODEL_PLACEHOLDER_M16", display_name: "Gemini 3.1 Pro (High)" },
    quota: { "gemini-5h": { remaining_fraction: 0.5 } },
    prompt_cache: { remaining_seconds: 90 },
  };
  const render = (env) => renderStatusline(data, { noColor: true, env });
  assert.equal(render({ GEMINI_API_KEY: "test" }), "Model: Gemini 3.1 Pro (High) | Cache: 1m 30s left");
  assert.equal(render({ ANTHROPIC_API_KEY: "test" }), "Model: Gemini 3.1 Pro (High) | 5h: 50% left");
  assert.equal(render({ OPENAI_API_KEY: "test" }), "Model: Gemini 3.1 Pro (High) | 5h: 50% left");

  const now = Date.now();
  const claude = { model: { id: "MODEL_PLACEHOLDER_M35", display_name: "Claude Sonnet 4.6" } };
  const status = resolveCacheTtlStatus(claude, {
    now, env: { ENABLE_PROMPT_CACHING_1H: "1" }, cacheState: { lastActivityMs: now },
  });
  assert.equal(status.ttlSeconds, 3600);
});

const cacheNow = Date.parse("2026-12-05T16:30:00.000Z");
const cachePayload = {
  model: { id: "claude-sonnet-4-6", display_name: "Claude Sonnet" },
  context_window: { total_input_tokens: 5000, total_output_tokens: 2000, context_window_size: 200000, used_percentage: 10, current_usage: null },
  cost: { total_cost_usd: 0.12 },
  rate_limits: {
    five_hour: { used_percentage: 25 },
    seven_day: { used_percentage: 40 },
  },
};

test("API sessions replace quotas with a cache timer that turns red below 20%", () => {
  const render = (elapsed, noColor = false) => renderStatusline(cachePayload, {
    now: cacheNow,
    noColor,
    env: { ANTHROPIC_API_KEY: "sk-ant-test" },
    cacheState: { lastActivityMs: cacheNow - elapsed * 1000, ttlSeconds: null },
  });
  assert.equal(render(90, true), "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12 | Cache: 3m 30s left");
  for (const [elapsed, color, expected] of [
    [90, ANSI.yellow, "3m 30s left"],
    [240, ANSI.yellow, "1m 00s left"],
    [241, ANSI.red, "59s left"],
    [255, ANSI.red, "45s left"],
    [305, ANSI.red, "cold"],
  ]) {
    const line = render(elapsed);
    assert.ok(line.includes(`${color}Cache: ${expected}`), line);
    assert.doesNotMatch(line, /5h:|Weekly:/);
  }
  assert.deepEqual(
    resolveCacheTtlStatus(cachePayload, {
      now: cacheNow,
      env: { AGENT_STATUSLINE_CACHE_TTL: "0.2s" },
      cacheState: { lastActivityMs: cacheNow - 5_000, ttlSeconds: null },
    }),
    { ttlSeconds: 1, remainingSeconds: 0, remainingPct: 0, isCold: true },
  );
});

test("Claude one-hour cache tiers come from transcripts or explicit writes, with mixed writes using five minutes", () => {
  const oneHourStatus = resolveCacheTtlStatus(cachePayload, {
    now: cacheNow,
    cacheState: { lastActivityMs: cacheNow - 600_000, ttlSeconds: ONE_HOUR_CACHE_TTL_SECONDS },
  });
  assert.deepEqual(oneHourStatus, {
    ttlSeconds: ONE_HOUR_CACHE_TTL_SECONDS,
    remainingSeconds: 3000,
    remainingPct: 83,
    isCold: false,
  });

  const payload1h = renderStatusline(
    {
      ...cachePayload,
      billing_mode: "api_key",
      context_window: {
        ...cachePayload.context_window,
        current_usage: {
          input_tokens: 1000,
          cache_creation_input_tokens: 10000,
          cache_read_input_tokens: 0,
          cache_creation: { ephemeral_1h_input_tokens: 10000, ephemeral_5m_input_tokens: 0 },
        },
      },
    },
    { noColor: true, now: cacheNow, cacheState: { lastActivityMs: cacheNow - 720_000, ttlSeconds: null } },
  );
  assert.equal(payload1h, "Model: Claude Sonnet | Ctx: 11.0k | Total: 7.0k | Cost: $0.12 | Cache: 48m 00s left");

  // Mixed 1h + 5m cache creation uses 5m TTL even when ENABLE_PROMPT_CACHING_1H=1 is set
  const mixedStatus = resolveCacheTtlStatus(
    {
      ...cachePayload,
      context_window: {
        ...cachePayload.context_window,
        current_usage: {
          input_tokens: 1000,
          cache_creation: { ephemeral_1h_input_tokens: 10000, ephemeral_5m_input_tokens: 2000 },
        },
      },
    },
    { now: cacheNow, env: { ENABLE_PROMPT_CACHING_1H: "1" }, cacheState: { lastActivityMs: cacheNow - 60_000, ttlSeconds: null } },
  );
  assert.equal(mixedStatus.ttlSeconds, DEFAULT_CACHE_TTL_SECONDS);
  assert.equal(mixedStatus.remainingSeconds, 240);
});

test("cache TTL overrides, provider-specific settings, and disable flags", () => {
  const status = (env, payload = cachePayload) => resolveCacheTtlStatus(payload, {
    now: cacheNow, env, cacheState: { lastActivityMs: cacheNow - 60_000, ttlSeconds: null },
  });
  const override = resolveCacheTtlStatus(cachePayload, {
    now: cacheNow,
    env: { AGENT_STATUSLINE_CACHE_TTL: "10m" },
    cacheState: { lastActivityMs: cacheNow - 120_000, ttlSeconds: 3600 },
  });
  assert.equal(override.remainingSeconds, 480);
  const oneHour = { ENABLE_PROMPT_CACHING_1H: "1" };
  assert.equal(status(oneHour).ttlSeconds, 3600);
  assert.equal(status(oneHour, { model: { display_name: "Gemini 4 Neon (High)" } }).ttlSeconds, DEFAULT_CACHE_TTL_SECONDS);
  assert.equal(status(oneHour, { model: { id: "gpt-5.4" } }).ttlSeconds, DEFAULT_CACHE_TTL_SECONDS);
  assert.equal(status({ DISABLE_PROMPT_CACHING: "1" }), null);
  assert.equal(status({ AGENT_STATUSLINE_CACHE_TTL: "off" }), null);
  assert.equal(status({ AGENT_STATUSLINE_CACHE_TTL: "0" }), null);
});

test("metered payloads accept explicit prompt-cache timestamps and remaining seconds", () => {
  for (const [prompt_cache, expected] of [
    [{ expires_at: new Date(cacheNow + 125_000).toISOString() }, "2m 05s left"],
    [{ last_activity_at: new Date(cacheNow - 60_000).toISOString(), ttl_seconds: 600 }, "9m 00s left"],
    [{ remaining_seconds: -5 }, "cold"],
  ]) {
    const line = renderStatusline({ ...cachePayload, billing_mode: "metered", prompt_cache }, { noColor: true, now: cacheNow });
    assert.equal(line, `Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12 | Cache: ${expected}`);
  }
});

test("subscription sessions keep quotas even when cache state is available", () => {
  const line = renderStatusline(cachePayload, {
    noColor: true,
    now: cacheNow,
    cacheState: { lastActivityMs: cacheNow - 60_000, ttlSeconds: 300 },
  });
  assert.equal(line, "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12 | 5h: 75% left | Weekly: 60% left");
});

test("flat Claude writes preserve the one-hour transcript tier or environment setting", () => {
  const now = Date.now();
  const usage = { cache_creation_input_tokens: 1000 };
  const data = { model: "claude-sonnet-4-6", context_window: { current_usage: usage } };
  const remaining = (env, ttlSeconds) => resolveCacheTtlStatus(data, {
    now, env, cacheState: { lastActivityMs: now - 600_000, ttlSeconds },
  }).remainingSeconds;
  const oneHour = { ENABLE_PROMPT_CACHING_1H: "1" };
  assert.equal(remaining({}, 3600), 3000);
  assert.equal(remaining(oneHour), 3000);
  assert.equal(remaining({}), 0);
  assert.equal(remaining(oneHour, 300), 0);
  usage.cache_creation = { ephemeral_5m_input_tokens: 1000 };
  assert.equal(remaining(oneHour, 3600), 0);
});

test("supports Claude Code rate_limits schema (used_percentage and ISO resets_at)", () => {
  const nowMs = Date.parse("2026-12-05T16:30:00.000Z");
  const futureIso = new Date(nowMs + 3665 * 1000).toISOString();
  const payload = {
    model: { display_name: "Claude Sonnet" },
    context_window: { total_input_tokens: 5000, total_output_tokens: 2000, context_window_size: 200000, used_percentage: 10, current_usage: null },
    cost: { total_cost_usd: 0.12 },
    rate_limits: {
      five_hour: { used_percentage: 25, resets_at: futureIso },
      seven_day: { used_percentage: 40 },
    },
  };

  assert.equal(
    renderStatusline(payload, { noColor: true, now: nowMs }),
    "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12 | 5h: 75% left (resets in 1h 01m) | Weekly: 60% left",
  );
});

test("parses Antigravity SQLite DBs with cache reads, placeholder resolution, deduplication, and day bounds", { skip: !DatabaseSync }, (t) => {
  const root = tempDir(t);
  const pricingOpts = { pricingMap: SAMPLE_PRICING_MAP };
  const dbPath = join(root, "conv-1.db");
  const todayIso = new Date().toISOString();
  const yesterdayIso = new Date(Date.now() - 36 * 3600 * 1000).toISOString();

  createAntigravityDb(dbPath, [
    { model: "gemini-4-neon", inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 1_000_000, responseId: "r1", createdAt: todayIso },
    { model: "gemini-4-neon", inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 1_000_000, responseId: "r1", createdAt: todayIso },
    {
      model: "MODEL_PLACEHOLDER_M999",
      modelEnum: "MODEL_PLACEHOLDER_M999",
      displayName: "Gemini 4 Carbon (High)",
      inputTokens: 100_000,
      outputTokens: 10_000,
      cacheReadTokens: 0,
      responseId: "r-old",
      createdAt: yesterdayIso,
    },
  ]);

  assert.equal(parseAntigravityDbCost(dbPath, null, pricingOpts).toFixed(2), "1.20");
  assert.equal(getAntigravitySessionCost("conv-1", { roots: { antigravity: [root] }, ...pricingOpts }).toFixed(2), "1.20");

  const transcript_path = join(root, "transcript.jsonl");
  writeFileSync(transcript_path, "");
  const options = { roots: { antigravity: [root] }, ...pricingOpts };
  const session = resolveLocalSessionData({ transcript_path, conversation_id: "conv-1" }, options);
  assert.equal(session.sessionCostUsd.toFixed(2), "1.20");
  assert.equal(resolveLocalSessionData({ transcript_path, session_id: "conv-1" }, options).sessionCostUsd, null);

  const bounds = getLocalDayBounds(new Date());
  assert.equal(parseAntigravityDbCost(dbPath, bounds, pricingOpts).toFixed(2), "0.60");
});

test("Claude cache tiers count once in both context and cost, even without aggregate writes", (t) => {
  const root = tempDir(t);
  const opts = { pricingMap: SAMPLE_PRICING_MAP, noColor: true };
  const file = join(root, "claude.jsonl");
  const model = "claude-sonnet-4-6";
  const mixed = { ephemeral_5m_input_tokens: 100_000, ephemeral_1h_input_tokens: 100_000 };
  const cases = [
    [{ cache_creation: { ephemeral_5m_input_tokens: 100_000 } }, "100.0k", 0.375],
    [{ cache_creation: { ephemeral_1h_input_tokens: 100_000 } }, "100.0k", 0.6],
    [{ cache_creation: mixed }, "200.0k", 0.975],
    [{ cache_creation: mixed, cache_creation_input_tokens: 200_000 }, "200.0k", 0.975],
  ];
  for (const [usage, expectedCtx, expectedCost] of cases) {
    const line = renderStatusline({ model, context_window: { current_usage: usage } }, opts);
    assert.ok(line.includes("Ctx: " + expectedCtx));
    writeJsonl(file, [{ type: "assistant", message: { model, usage } }]);
    assert.equal(parseClaudeJsonlCost(file, null, new Set(), opts), expectedCost);
  }
});

test("explicit cache misses still accrue cost without restarting the cache timer", (t) => {
  const root = tempDir(t);
  const file = join(root, "claude.jsonl");
  const now = Date.now();
  const turn = (time, usage) => claudeTurn(new Date(time).toISOString(), undefined, usage);
  const write = turn(now - 7_200_000, { cache_creation: { ephemeral_1h_input_tokens: 100_000 } });
  for (const reads of [0, undefined]) {
    const miss = turn(now, { input_tokens: 100_000, cache_creation_input_tokens: 0, cache_read_input_tokens: reads });
    writeJsonl(file, [write, miss]);
    const cacheState = parseClaudeJsonlCacheState(file);
    assert.equal(resolveCacheTtlStatus({}, { now, cacheState }).isCold, true);
    assert.equal(parseClaudeJsonlCost(file, null, new Set(), { pricingMap: SAMPLE_PRICING_MAP }).toFixed(2), "0.90");
    writeJsonl(file, [miss]);
    assert.equal(parseClaudeJsonlCacheState(file), null);
  }

  // Preserve real hits and the activity estimate when neither counter is reported.
  for (const usage of [{ cache_creation_input_tokens: 0, cache_read_input_tokens: 10 }, { input_tokens: 10 }]) {
    writeJsonl(file, [turn(now, usage)]);
    assert.equal(parseClaudeJsonlCacheState(file).lastActivityMs, now);
  }
});

test("Claude streaming chunks only charge the final usage for a message", (t) => {
  const file = join(tempDir(t), "claude.jsonl");
  const now = new Date();
  const turn = (output_tokens) => claudeTurn(now.toISOString(), "msg_1", {
    input_tokens: 10_000, output_tokens, cache_read_input_tokens: 100_000,
  });
  writeJsonl(file, [turn(10), turn(10_000)]);
  const cost = parseClaudeJsonlCost(file, getLocalDayBounds(now), new Set(), { pricingMap: SAMPLE_PRICING_MAP });
  assert.equal(cost.toFixed(2), "0.21");
});

const codexUsage = { input_tokens: 200_000, cached_input_tokens: 100_000, output_tokens: 10_000 };
const codexContext = (timestamp) => ({ type: "turn_context", timestamp, payload: { model: "gpt-5.4" } });

test("Codex charges cached input separately and skips duplicate token counts", (t) => {
  const file = join(tempDir(t), "rollout.jsonl");
  const now = new Date();
  const timestamp = now.toISOString();
  const event = codexCount(timestamp, codexUsage, 210_000);
  writeJsonl(file, [codexContext(timestamp), event, event]);
  const cost = parseCodexJsonlCost(file, getLocalDayBounds(now), new Set(), { pricingMap: SAMPLE_PRICING_MAP });
  assert.equal(cost.toFixed(3), "0.425");
});

test("daily totals across providers prefer Codex usage records over earlier events", (t) => {
  const root = tempDir(t);
  const now = new Date();
  const timestamp = now.toISOString();
  if (DatabaseSync) {
    createAntigravityDb(join(root, ".gemini", "antigravity-cli", "conversations", "conv-today.db"), [
      { model: "gemini-4-neon", inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 1_000_000, responseId: "r1", createdAt: timestamp },
    ]);
  }
  writeJsonl(join(root, ".claude", "projects", "proj-a", "sess.jsonl"), [
    claudeTurn(timestamp, "msg_a", { input_tokens: 10_000, output_tokens: 10_000, cache_read_input_tokens: 100_000 }),
  ]);
  writeJsonl(join(root, ".codex", "sessions", "2026", "rollout.jsonl"), [
    codexContext(timestamp),
    codexCount(timestamp, codexUsage, 210_000),
    { type: "token_usage_record", timestamp, payload: { response_id: "resp_1", usage: codexUsage } },
  ]);
  const total = getTodayTotalCost({
    homeDir: root, now, pricingMap: SAMPLE_PRICING_MAP,
    env: { CLAUDE_CONFIG_DIR: "/nonexistent/claude", CODEX_HOME: "/nonexistent/codex" },
  });
  assert.equal(total.toFixed(3), DatabaseSync ? "1.235" : "0.635");
});

test("a duplicate Codex record still supersedes earlier token counts in the same file", (t) => {
  const root = tempDir(t);
  const file = join(root, "rollout.jsonl");
  const usage = { input_tokens: 100_000 };
  const entries = [
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: usage } } },
    { type: "token_usage_record", payload: { response_id: "known", usage } },
  ];
  writeJsonl(file, entries);
  assert.equal(parseCodexJsonlCost(file, null, new Set(["codex:known"]), { pricingMap: SAMPLE_PRICING_MAP }), 0);
  assert.deepEqual(resolveSessionCacheState({ transcript_path: file }), parseCodexJsonlCacheState(file));
});

test("blank Codex model fields preserve the last known session price", (t) => {
  const root = tempDir(t);
  const path = join(root, "rollout.jsonl");
  const entries = [
    { type: "session_meta", payload: { model: "gpt-5.4" } },
    { type: "turn_context", payload: { model: "" } },
    { type: "token_usage_record", payload: { model: "  ", usage: { input_tokens: 100_000 } } },
    { type: "token_usage_record", payload: { usage: { input_tokens: 100_000 } } },
  ];
  writeJsonl(path, entries);
  assert.equal(parseCodexJsonlCost(path, null, new Set(), { pricingMap: SAMPLE_PRICING_MAP }), 0.5);
});

test("Claude final chunks and unkeyed turns keep file order when timestamps are missing", (t) => {
  const root = tempDir(t);
  const path = join(root, "claude.jsonl");
  const five = claudeTurn(undefined, undefined, { cache_creation_input_tokens: 500 });
  const hour = claudeTurn(new Date().toISOString(), "a", { cache_creation: { ephemeral_1h_input_tokens: 200 } });
  for (const [entries, expected] of [[[five, hour], 3600], [[hour, five], 300], [[hour, five, hour], 3600]]) {
    writeJsonl(path, entries);
    assert.equal(parseClaudeJsonlCacheState(path).ttlSeconds, expected);
  }
});

const t1 = "2026-12-05T16:20:00.000Z";
const t2 = "2026-12-05T16:28:00.000Z";
const t3 = "2026-12-05T16:29:30.000Z";

test("Antigravity cache activity resolves by conversation ID or explicit path", { skip: !DatabaseSync }, (t) => {
  const root = tempDir(t);
  const dbPath = join(root, ".gemini", "antigravity-cli", "conversations", "conv-cache.db");
  const pricingOpts = { pricingMap: SAMPLE_PRICING_MAP };
  createAntigravityDb(dbPath, [
    { model: "gemini-4-neon", inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 0, responseId: "r1", createdAt: t1 },
    { model: "gemini-4-neon", inputTokens: 20_000, outputTokens: 5_000, cacheReadTokens: 100_000, responseId: "r2", createdAt: t2 },
  ]);
  const expected = { lastActivityMs: Date.parse(t2), ttlSeconds: null };
  assert.equal(parseAntigravityDb(dbPath, null, pricingOpts).lastActivityMs, expected.lastActivityMs);
  assert.deepEqual(resolveSessionCacheState({ conversation_id: "conv-cache" }, { homeDir: root, ...pricingOpts }), expected);
  assert.deepEqual(resolveSessionCacheState({ transcript_path: dbPath }, pricingOpts), expected);
});

const oneHourWrite = {
  input_tokens: 1000,
  output_tokens: 500,
  cache_creation_input_tokens: 50000,
  cache_creation: { ephemeral_1h_input_tokens: 50000, ephemeral_5m_input_tokens: 0 },
};

test("Claude reads retain the one-hour tier and ignore synthetic and empty turns", (t) => {
  const root = tempDir(t);
  const path = join(root, ".claude", "projects", "proj-b", "sess-1h.jsonl");
  writeJsonl(path, [
    claudeTurn(t1, "msg_1", oneHourWrite),
    claudeTurn(t2, "msg_2", { input_tokens: 500, output_tokens: 200, cache_read_input_tokens: 50000 }),
    claudeTurn(t3, "msg_syn", { input_tokens: 0, output_tokens: 0 }, "<synthetic>"),
    claudeTurn(t3, "msg_aborted", { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }),
  ]);
  const expected = { lastActivityMs: Date.parse(t2), ttlSeconds: ONE_HOUR_CACHE_TTL_SECONDS };
  assert.deepEqual(parseClaudeJsonlCacheState(path), expected);
  assert.deepEqual(resolveSessionCacheState({ transcript_path: path }), expected);
  assert.deepEqual(resolveSessionCacheState({ session_id: "sess-1h" }, { homeDir: root }), expected);
  const cacheOnly = resolveLocalSessionData(
    { transcript_path: path },
    { homeDir: root, includeCosts: false, includeCacheState: true },
  );
  assert.deepEqual(cacheOnly, { sessionCostUsd: null, todayCostUsd: null, cacheState: expected });
});

test("an empty Antigravity DB takes precedence over a matching Claude transcript", { skip: !DatabaseSync }, (t) => {
  const root = tempDir(t);
  writeJsonl(join(root, ".claude", "projects", "proj-b", "sess-1h.jsonl"), [claudeTurn(t1, "msg_1", oneHourWrite)]);
  createAntigravityDb(join(root, ".gemini", "antigravity-cli", "conversations", "sess-1h.db"), []);
  const result = resolveLocalSessionData({ session_id: "sess-1h" }, { homeDir: root, includeCosts: false, includeCacheState: true });
  assert.equal(result.cacheState, null);
});

test("a flat Claude cache write resets the one-hour tier to five minutes", (t) => {
  const path = join(tempDir(t), "sess-downgrade.jsonl");
  writeJsonl(path, [
    claudeTurn(t1, "msg_1h", oneHourWrite),
    claudeTurn(t3, "msg_5m_plain", { input_tokens: 500, output_tokens: 200, cache_creation_input_tokens: 20000 }),
  ]);
  assert.deepEqual(parseClaudeJsonlCacheState(path), { lastActivityMs: Date.parse(t3), ttlSeconds: DEFAULT_CACHE_TTL_SECONDS });
});

test("Codex ignores empty and duplicate counts and respects explicit transcript paths", (t) => {
  const root = tempDir(t);
  const dir = join(root, ".codex", "sessions", "2026");
  const empty = join(dir, "rollout-empty.jsonl");
  writeJsonl(empty, [codexCount(t1, { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 }, 0)]);
  assert.equal(parseCodexJsonlCacheState(empty), null);

  const path = join(dir, "rollout-2026-codex-sess-42.jsonl");
  const usage = { input_tokens: 100_000, cached_input_tokens: 80_000, output_tokens: 5_000 };
  writeJsonl(path, [codexCount(t2, usage, 105_000), codexCount(t3, usage, 105_000)]);
  const expected = { lastActivityMs: Date.parse(t2), ttlSeconds: null };
  const session = { session_id: "codex-sess-42" };
  assert.deepEqual(parseCodexJsonlCacheState(path), expected);
  assert.deepEqual(resolveSessionCacheState(session, { homeDir: root }), expected);
  assert.deepEqual(resolveSessionCacheState({ transcript_path: path }), expected);
  assert.equal(resolveSessionCacheState({ ...session, transcript_path: join(dir, "not-created-yet.jsonl") }, { homeDir: root }), null);
});

test("Codex cache activity prefers usage records over later token count timestamps", (t) => {
  const path = join(tempDir(t), "rollout-record.jsonl");
  writeJsonl(path, [
    codexCount(t3, { input_tokens: 10_000, output_tokens: 500 }),
    {
      type: "token_usage_record",
      timestamp: t2,
      payload: { response_id: "resp_1", usage: { input_tokens: 10_000, cached_input_tokens: 5_000, output_tokens: 500 } },
    },
  ]);
  assert.deepEqual(parseCodexJsonlCacheState(path), { lastActivityMs: Date.parse(t2), ttlSeconds: null });
});

test("the active Codex log uses separate time windows for cache activity and daily cost", (t) => {
  const homeDir = tempDir(t);
  const path = join(homeDir, ".codex", "sessions", "rollout-active.jsonl");
  const now = new Date();
  const yesterday = getLocalDayBounds(now).start - 1000;
  writeJsonl(path, [
    {
      type: "token_usage_record",
      timestamp: new Date(yesterday).toISOString(),
      payload: { usage: { input_tokens: 500_000 } },
    },
    codexContext(now.toISOString()),
    codexCount(now.toISOString(), codexUsage, 210_000),
  ]);
  for (const data of [{ transcript_path: path }, { session_id: "active" }]) {
    const result = resolveLocalSessionData(data, { homeDir, now, includeCacheState: true, pricingMap: SAMPLE_PRICING_MAP });
    assert.equal(result.todayCostUsd.toFixed(3), "0.425");
    assert.deepEqual(result.cacheState, { lastActivityMs: yesterday, ttlSeconds: null });
  }
});

function cliEnv(home) {
  return {
    HOME: home,
    TZ: process.env.TZ,
    XDG_CACHE_HOME: join(home, ".cache"),
    NO_COLOR: "1",
    AGENT_STATUSLINE_NO_PRICING_REFRESH: "1",
  };
}

function cliFor(home) {
  writeSampleCache(home);
  const baseEnv = cliEnv(home);
  return (payload, env = {}, args = []) => execFileSync(process.execPath, [BIN, ...args], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    env: { ...baseEnv, ...env },
    encoding: "utf8",
  });
}

test("sessions share live increases without double counting logs, retries or late reports", (t) => {
  const home = tempDir(t);
  const run = cliFor(home);
  const dir = join(home, ".claude", "projects", "demo");
  const timestamp = new Date().toISOString();
  const log = (id, tokens) => writeJsonl(join(dir, id + ".jsonl"), [claudeTurn(timestamp, id, { input_tokens: tokens })]);
  log("early", 10_000);
  log("late", 10_000);
  const early = { session_id: "early", cost: { total_cost_usd: 0.20 } };
  const late = { transcript_path: join(dir, "late.jsonl"), cost: { total_cost_usd: 0.04 } };
  assert.equal(run(early).trim(), "Cost: $0.20 ($0.23 today)");
  assert.equal(run(late).trim(), "Cost: $0.04 ($0.24 today)");
  assert.equal(run(early).trim(), "Cost: $0.20 ($0.24 today)");
  assert.equal(run({ ...early, cost: { total_cost_usd: 0.23 } }).trim(), "Cost: $0.23 ($0.27 today)");
  log("early", 70_000);
  assert.equal(run(early).trim(), "Cost: $0.20 ($0.27 today)");
  assert.equal(run({ session_id: "new" }).trim(), "Cost: $0.27 today");
  log("late", 20_000);
  assert.equal(run(late).trim(), "Cost: $0.04 ($0.29 today)");
  assert.equal(run(late, { AGENT_STATUSLINE_NO_LOCAL_COSTS: "1" }).trim(), "Cost: $0.04");
  const record = readFileSync(join(home, ".cache", "agent-statusline", "daily-spend.json"), "utf8");
  assert.doesNotMatch(record, /early|late|demo/);
});

test("concurrent CLI writers preserve every session and only count the highest report for each", async (t) => {
  const home = tempDir(t);
  const run = cliFor(home);
  const session_started_at = new Date().toISOString();
  const publish = (session_id, total_usd) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [BIN], {
      env: cliEnv(home),
    }, (err, stdout) => err ? reject(err) : resolve(stdout));
    child.stdin.end(JSON.stringify({ session_id, session_started_at, cost: { total_usd } }));
  });
  const lines = await Promise.all([publish("a", 0.2), publish("b", 0.04), publish("a", 0.23), publish("c", 0.11)]);
  for (const line of lines) assert.match(line, /today/);
  assert.equal(run({}).trim(), "Cost: $0.38 today");
  // A log appearing after a live report contributes only its excess.
  writeJsonl(join(home, ".claude", "projects", "demo", "a.jsonl"),
    [claudeTurn(session_started_at, "a", { input_tokens: 80_000 })]);
  assert.equal(run({}).trim(), "Cost: $0.39 today");
});

test("Codex and Antigravity share a total with Claude as logs arrive", { skip: !DatabaseSync }, async (t) => {
  const homeDir = tempDir(t);
  const now = new Date();
  const timestamp = now.toISOString();
  const options = { homeDir, now, pricingMap: SAMPLE_PRICING_MAP };
  const total = async (data) => (await resolveSharedSessionData(data, options)).todayCostUsd.toFixed(2);
  writeJsonl(join(homeDir, ".claude", "projects", "demo", "claude.jsonl"), [
    claudeTurn(timestamp, "first", { input_tokens: 10_000 }),
  ]);
  const codex = { session_id: "demo", session_started_at: timestamp, cost: { total_usd: 0.5 } };
  assert.equal(await total(codex), "0.53");
  writeJsonl(join(homeDir, ".codex", "sessions", "rollout-2026-01-02T09-15-30-demo.jsonl"), [
    codexContext(timestamp), codexCount(timestamp, codexUsage, 210_000),
  ]);
  createAntigravityDb(join(homeDir, ".gemini", "antigravity-cli", "conversations", "agy.db"), [
    { model: "gemini-4-neon", inputTokens: 10_000, outputTokens: 0, createdAt: timestamp },
  ]);
  assert.equal(await total({ conversation_id: "agy", cost: { total_usd: 0.1 } }), "0.63");
  assert.equal(await total(codex), "0.63");
  assert.equal(await total({ session_id: "claude" }), "0.63");
});

test("midnight resets shared spend and a late refresh cannot overwrite the next day", async (t) => {
  const homeDir = tempDir(t);
  const midnight = getLocalDayBounds().start;
  const before = midnight - 1000;
  const options = { homeDir, pricingMap: SAMPLE_PRICING_MAP };
  const daily = async (now, data) => (await resolveSharedSessionData(data, { ...options, now })).todayCostUsd;
  const old = { session_id: "old", session_started_at: before, cost: { total_usd: 12 } };
  assert.equal(await daily(before, old), 12);
  writeJsonl(join(homeDir, ".claude", "projects", "demo", "old.jsonl"), [
    claudeTurn(new Date(before).toISOString(), "old", { input_tokens: 100_000 }),
    claudeTurn(new Date(midnight).toISOString(), "new", { input_tokens: 10_000 }),
  ]);
  assert.equal(await daily(midnight, old), 0.03);
  const fresh = { session_id: "fresh", session_started_at: midnight, cost: { total_usd: 0.17 } };
  assert.equal((await daily(midnight, fresh)).toFixed(2), "0.20");
  await daily(before, old);
  assert.equal((await daily(midnight, {})).toFixed(2), "0.20");
});

test("disabled, corrupt and unwritable shared caches keep the CLI usable", (t) => {
  const home = tempDir(t);
  const run = cliFor(home);
  const path = join(home, ".cache", "agent-statusline", "daily-spend.json");
  const data = { session_id: "active", session_started_at: new Date().toISOString(), cost: { total_usd: 0.2 } };
  assert.equal(run(data, { AGENT_STATUSLINE_NO_LOCAL_COSTS: "1" }).trim(), "Cost: $0.20");
  assert.equal(existsSync(path), false);
  writeFileSync(path, "{broken");
  assert.equal(run(data).trim(), "Cost: $0.20 ($0.20 today)");
  assert.equal(run({}).trim(), "Cost: $0.20 today");
  const badDir = join(home, "file");
  writeFileSync(badDir, "");
  assert.equal(run(data, { XDG_CACHE_HOME: badDir }).trim(), "Cost: $0.20 ($0.20 today)");
});

test("CLI uses the first Claude turn, not recent activity, for the daily minimum", (t) => {
  const home = tempDir(t);
  const run = cliFor(home);
  const transcript_path = join(home, ".claude", "projects", "demo", "active.jsonl");
  const { start } = getLocalDayBounds();
  const turn = claudeTurn(new Date(start).toISOString(), "msg", { input_tokens: 63_000 });
  const payload = { transcript_path, cost: { total_cost_usd: 0.20 } };
  writeJsonl(transcript_path, [turn]);
  assert.equal(run(payload).trim(), "Cost: $0.20 ($0.20 today)");
  assert.match(run({ ...payload, is_subscription: false }), /^Cost: \$0\.20 \(\$0\.20 today\) \| Cache:/);
  assert.equal(run(payload, { AGENT_STATUSLINE_NO_LOCAL_COSTS: "1" }).trim(), "Cost: $0.20");
  writeJsonl(transcript_path, [{ type: "user", timestamp: new Date(start - 1).toISOString() }, turn]);
  assert.equal(run(payload).trim(), "Cost: $0.20 ($0.19 today)");
});

test("Codex session metadata dates the minimum even when the session cost is estimated", (t) => {
  const homeDir = tempDir(t);
  const path = join(homeDir, ".codex", "sessions", "rollout-active.jsonl");
  const now = new Date();
  const { start } = getLocalDayBounds(now);
  const data = { session_id: "active", model: "gpt-5.4", context_window: { total_input_tokens: 100_000 } };
  const options = { homeDir, now, noColor: true, pricingMap: SAMPLE_PRICING_MAP };
  for (const [timestamp, expected] of [[start, "0.25"], [start - 1, "0.00"]]) {
    writeJsonl(path, [{ type: "session_meta", timestamp: now.toISOString(), payload: { timestamp: new Date(timestamp).toISOString() } }]);
    const local = resolveLocalSessionData(data, options);
    assert.equal(local.todayCostUsd, 0);
    assert.ok(renderStatusline(data, { ...options, ...local }).endsWith(`Cost: $0.25 ($${expected} today)`));
  }
});

test("Antigravity uses recorded session timestamps and never the DB modification time for the minimum", { skip: !DatabaseSync }, (t) => {
  const homeDir = tempDir(t);
  const now = new Date();
  const { start } = getLocalDayBounds(now);
  const data = { conversation_id: "active", cost: { total_usd: 0.20 } };
  const options = { homeDir, now, noColor: true, pricingMap: SAMPLE_PRICING_MAP };
  const row = { model: "gemini-4-neon", inputTokens: 63_000, outputTokens: 0 };
  for (const [timestamp, expected] of [[start, "0.20"], [start - 1, "0.19"], [null, "0.19"]]) {
    const dir = join(homeDir, String(timestamp));
    const rows = [{ ...row, createdAt: timestamp && new Date(timestamp).toISOString() }];
    if (timestamp === start - 1) rows.push({ ...row, createdAt: now.toISOString() });
    createAntigravityDb(join(dir, "active.db"), rows);
    const local = resolveLocalSessionData(data, { ...options, roots: { antigravity: [dir] } });
    assert.equal(renderStatusline(data, { ...options, ...local }), `Cost: $0.20 ($${expected} today)`);
  }
});

test("CLI supports flags, renders stdin and ignores empty or malformed input", (t) => {
  const run = cliFor(tempDir(t));
  assert.match(run("", {}, ["--help"]), /Usage: agent-statusline/);
  assert.equal(run("", {}, ["--version"]).trim(), "0.1.0");
  const output = run({ model: { display_name: "Codex" }, context_window: { total_input_tokens: 1000, total_output_tokens: 500 } });
  assert.equal(output.trim(), "Model: Codex | Ctx: 0 | Total: 1.5k | Cost: $0.01");
  assert.equal(run(""), "");
  assert.equal(run("{not json"), "");
});

test("CLI renders Antigravity daily totals, subscription quotas and API cache states", { skip: !DatabaseSync }, (t) => {
  const home = tempDir(t);
  const run = cliFor(home);
  const dir = join(home, ".gemini", "antigravity-cli", "conversations");
  const today = new Date().toISOString();
  createAntigravityDb(join(dir, "active-conv.db"), [
    { model: "gemini-4-neon", inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 1_000_000, responseId: "r1", createdAt: today },
  ]);
  createAntigravityDb(join(dir, "subagent-conv.db"), [
    { model: "gemini-4-hydrogen-tiered-high", inputTokens: 200_000, outputTokens: 20_000, cacheReadTokens: 1_000_000, responseId: "r2", createdAt: today },
  ]);

  const fiveHour = { "gemini-5h": { remaining_fraction: 0.8, reset_in_seconds: 3600 } };
  const payload = {
    conversation_id: "active-conv",
    model: { display_name: "Gemini 4 Neon (High)" },
    context_window: { total_input_tokens: 100_000, total_output_tokens: 10_000 },
    quota: { ...fiveHour, "gemini-weekly": { remaining_fraction: 0.6, reset_in_seconds: 86400 } },
  };
  const api = { GEMINI_API_KEY: "test-key" };
  assert.equal(
    run(payload, { AGENT_STATUSLINE_NO_LOCAL_COSTS: "0" }).trim(),
    "Model: Gemini 4 Neon (High) | Ctx: 0 | Total: 110.0k | Cost: $0.60 ($1.13 today) | 5h: 80% left (resets in 1h 00m) | Weekly: 60% left",
  );
  assert.match(
    run(payload, api).trim(),
    /^Model: Gemini 4 Neon \(High\) \| Ctx: 0 \| Total: 110\.0k \| Cost: \$0\.60 \(\$1\.13 today\) \| Cache: (?:5m 00s|4m \d\ds) left$/,
  );
  assert.equal(
    run({ ...payload, quota: fiveHour }, { ...api, AGENT_STATUSLINE_CACHE_TTL: "off" }).trim(),
    "Model: Gemini 4 Neon (High) | Ctx: 0 | Total: 110.0k | Cost: $0.60 ($1.13 today)",
  );

  const coldTime = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  createAntigravityDb(join(dir, "cold-conv.db"), [
    { model: "gemini-4-neon", inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 0, responseId: "r-cold", createdAt: coldTime },
  ]);
  const cold = { ...payload, conversation_id: "cold-conv", quota: fiveHour };
  assert.equal(
    run(cold, { ...api, AGENT_STATUSLINE_NO_LOCAL_COSTS: "1" }).trim(),
    "Model: Gemini 4 Neon (High) | Ctx: 0 | Total: 110.0k | Cost: $0.45 | Cache: cold",
  );
});

test("CLI reads the Claude API cache timer from a transcript with local costs disabled", (t) => {
  const home = tempDir(t);
  const run = cliFor(home);
  const transcript_path = join(home, ".claude", "projects", "demo", "claude-api.jsonl");
  writeJsonl(transcript_path, [
    claudeTurn(new Date(Date.now() - 120_000).toISOString(), "msg_api_1", {
      input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 10000,
      cache_creation: { ephemeral_5m_input_tokens: 10000, ephemeral_1h_input_tokens: 0 },
    }),
  ]);
  const payload = {
    session_id: "claude-api",
    transcript_path,
    model: { id: "claude-sonnet-4-6", display_name: "Claude Sonnet" },
    context_window: { total_input_tokens: 11000, total_output_tokens: 200, current_usage: null },
    cost: { total_cost_usd: 0.05 },
    rate_limits: { five_hour: { used_percentage: 25 }, seven_day: { used_percentage: 40 } },
  };
  const output = run(payload, { ANTHROPIC_API_KEY: "sk-ant-test", AGENT_STATUSLINE_NO_LOCAL_COSTS: "1" });
  assert.match(
    output.trim(),
    /^Model: Claude Sonnet \| Ctx: 0 \| Total: 11\.2k \| Cost: \$0\.05 \| Cache: (?:3m 00s|2m \d\ds) left$/,
  );
});
