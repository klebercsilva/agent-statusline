import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  REFRESH_COOLDOWN_MS,
  RETRY_COOLDOWN_MS,
  calculateUsageCost,
  clearMemoizedCache,
  getPricingCachePath,
  modelRates,
  readPricingCache,
  refreshPricingCache,
  shouldRefreshPricingCache,
  stripLiteLLMData,
} from "../src/pricing.mjs";
import { ANSI, formatDuration, formatTokens, isSubscriptionSession, renderStatusline } from "../src/statusline.mjs";
import {
  getAntigravitySessionCost,
  getTodayTotalCost,
  parseAntigravityDbCost,
  parseClaudeJsonlCost,
  parseCodexJsonlCost,
} from "../src/usage.mjs";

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

test("refreshPricingCache handles offline failure cooldowns, ETag 304, and rate updates", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-statusline-cache-"));
  const cachePath = join(root, "litellm-pricing.json");
  try {
    clearMemoizedCache();
    let seenIfNoneMatch = null;
    const rawV1 = {
      "gemini/gemini-4-neon": { mode: "chat", input_cost_per_token: 3e-6, output_cost_per_token: 15e-6, cache_read_input_token_cost: 1.5e-7 },
      "text-embedding-3-small": { mode: "embedding", input_cost_per_token: 2e-8, output_cost_per_token: 0 },
    };

    // 0. Initial offline failure records checkedAt cooldown stub without breaking fallback pricing
    const r0 = await refreshPricingCache({
      cachePath,
      now: 500,
      fetch: async () => {
        throw new Error("offline");
      },
    });
    assert.deepEqual(r0, { status: "error", count: 0 });
    assert.deepEqual(readPricingCache({ cachePath }), { etag: null, checkedAt: 500, updatedAt: null, models: {} });
    assert.deepEqual(modelRates("Gemini 4 Carbon (High)", { cachePath }), { in: 4, out: 20, cacheWrite: 4, cacheRead: 0.2 });

    // 1. First successful fetch populates stripped cache
    const r1 = await refreshPricingCache({
      cachePath,
      now: 1000,
      fetch: async (_url, init) => {
        seenIfNoneMatch = init?.headers?.["If-None-Match"] ?? null;
        return { ok: true, status: 200, headers: new Headers({ etag: '"etag-1"' }), json: async () => rawV1 };
      },
    });
    assert.equal(seenIfNoneMatch, null);
    assert.deepEqual(r1, { status: "updated", count: 1 });
    assert.deepEqual(readPricingCache({ cachePath }), {
      etag: '"etag-1"',
      checkedAt: 1000,
      updatedAt: 1000,
      models: { "gemini-4-neon": [3, 15, null, 0.15] },
    });

    // 2. Subsequent check returns 304 Not Modified
    const r2 = await refreshPricingCache({
      cachePath,
      now: 2000,
      fetch: async (_url, init) => {
        seenIfNoneMatch = init?.headers?.["If-None-Match"] ?? null;
        return { ok: false, status: 304, headers: new Headers() };
      },
    });
    assert.equal(seenIfNoneMatch, '"etag-1"');
    assert.deepEqual(r2, { status: "unchanged", count: 1 });
    assert.equal(readPricingCache({ cachePath }).checkedAt, 2000);
    assert.equal(readPricingCache({ cachePath }).updatedAt, 1000);

    // 3. New ETag with only non-chat metadata changes does not bump updatedAt
    const r3 = await refreshPricingCache({
      cachePath,
      now: 3000,
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ etag: '"etag-2"' }),
        json: async () => ({ ...rawV1, "new-embed": { mode: "embedding", input_cost_per_token: 1e-7, output_cost_per_token: 0 } }),
      }),
    });
    assert.deepEqual(r3, { status: "unchanged", count: 1 });
    assert.equal(readPricingCache({ cachePath }).updatedAt, 1000);

    // 4. Transient HTTP 503 preserves cached models/etag while advancing checkedAt cooldown
    const rErr = await refreshPricingCache({
      cachePath,
      now: 3500,
      fetch: async () => ({ ok: false, status: 503, headers: new Headers() }),
    });
    assert.deepEqual(rErr, { status: "error", code: 503, count: 0 });
    assert.deepEqual(readPricingCache({ cachePath }), {
      etag: '"etag-2"',
      checkedAt: 3500,
      updatedAt: 1000,
      models: { "gemini-4-neon": [3, 15, null, 0.15] },
    });

    // 5. Actual chat model price change updates cache and updatedAt
    const r4 = await refreshPricingCache({
      cachePath,
      now: 4000,
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ etag: '"etag-3"' }),
        json: async () => ({
          "gemini/gemini-4-neon": { mode: "chat", input_cost_per_token: 2.5e-6, output_cost_per_token: 12.5e-6, cache_read_input_token_cost: 1.25e-7 },
        }),
      }),
    });
    assert.deepEqual(r4, { status: "updated", count: 1 });
    assert.equal(readPricingCache({ cachePath }).updatedAt, 4000);
    assert.deepEqual(modelRates("Gemini 4 Neon (High)", { cachePath }), { in: 2.5, out: 12.5, cacheWrite: 2.5, cacheRead: 0.125 });
  } finally {
    clearMemoizedCache();
    rmSync(root, { recursive: true, force: true });
  }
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

test("supports Claude Code rate_limits schema (used_percentage and ISO resets_at)", () => {
  const futureIso = new Date(Date.now() + 3665 * 1000).toISOString();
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
    renderStatusline(payload, { noColor: true }),
    "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12 | 5h: 75% left (resets in 1h 01m) | Weekly: 60% left",
  );
});

test("parses Antigravity SQLite DBs with cache reads, placeholder resolution, deduplication, and day bounds", () => {
  const root = mkdtempSync(join(tmpdir(), "agy-statusline-ag-"));
  const pricingOpts = { pricingMap: SAMPLE_PRICING_MAP };
  try {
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

    const now = new Date();
    const bounds = {
      start: new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime(),
      end: new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime(),
    };
    assert.equal(parseAntigravityDbCost(dbPath, bounds, pricingOpts).toFixed(2), "0.60");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parses Claude Code and Codex JSONLs with streaming dedup, mixed record precedence, and OpenAI cache normalization", () => {
  const root = mkdtempSync(join(tmpdir(), "agy-statusline-all-"));
  const pricingOpts = { pricingMap: SAMPLE_PRICING_MAP };
  try {
    const now = new Date();
    const todayIso = now.toISOString();
    const bounds = {
      start: new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime(),
      end: new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime(),
    };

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
    assert.equal(parseClaudeJsonlCost(claudeFile, bounds, new Set(), pricingOpts).toFixed(2), "0.21");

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
    assert.equal(parseCodexJsonlCost(codexFile, bounds, new Set(), pricingOpts).toFixed(3), "0.425");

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
    // Emit event_msg BEFORE token_usage_record to ensure token_usage_record wins without double-counting
    writeFileSync(
      join(codexDir, "rollout.jsonl"),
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
        JSON.stringify({
          type: "token_usage_record",
          timestamp: todayIso,
          payload: { response_id: "resp_1", usage: { input_tokens: 200_000, cached_input_tokens: 100_000, output_tokens: 10_000 } },
        }),
      ].join("\n"),
    );

    const total = getTodayTotalCost({
      homeDir: root,
      now,
      env: { CLAUDE_CONFIG_DIR: "/nonexistent/claude", CODEX_HOME: "/nonexistent/codex" },
      ...pricingOpts,
    });
    assert.equal(total.toFixed(3), "1.235");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI binary resolves local Antigravity session + daily totals, supports flags, and handles invalid stdin safely", () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "agy-statusline-home-"));
  const baseEnv = {
    ...process.env,
    HOME: fakeHome,
    XDG_CACHE_HOME: join(fakeHome, ".cache"),
    NO_COLOR: "1",
    AGENT_STATUSLINE_NO_PRICING_REFRESH: "1",
    GEMINI_API_KEY: "",
    GOOGLE_API_KEY: "",
    GOOGLE_GENAI_USE_VERTEXAI: "",
    LITELLM_API_KEY: "",
    LITELLM_BASE_URL: "",
  };
  try {
    writeSampleCache(fakeHome);

    const helpOut = execFileSync("node", [BIN, "--help"], { env: baseEnv, encoding: "utf8" });
    assert.ok(helpOut.includes("Usage: agent-statusline"));

    const verOut = execFileSync("node", [BIN, "--version"], { env: baseEnv, encoding: "utf8" });
    assert.equal(verOut.trim(), "0.1.0");

    const ok = execFileSync("node", [BIN], {
      input: JSON.stringify({ model: { display_name: "Codex" }, context_window: { total_input_tokens: 1000, total_output_tokens: 500 } }),
      env: baseEnv,
      encoding: "utf8",
    });
    assert.equal(ok.trim(), "Model: Codex | Ctx: 0 | Total: 1.5k | Cost: $0.01");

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
      env: baseEnv,
      encoding: "utf8",
    });
    assert.equal(
      agyOut.trim(),
      "Model: Gemini 4 Neon (High) | Ctx: 0 | Total: 110.0k | Cost: $0.60 ($1.13 today) | 5h: 80% left (resets in 1h 00m) | Weekly: 60% left",
    );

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
      env: { ...baseEnv, GEMINI_API_KEY: "test-key" },
      encoding: "utf8",
    });
    assert.equal(agyApiKeyOut.trim(), "Model: Gemini 4 Neon (High) | Ctx: 0 | Total: 110.0k | Cost: $0.60 ($1.13 today)");

    const empty = execFileSync("node", [BIN], { input: "", env: baseEnv, encoding: "utf8" });
    assert.equal(empty, "");

    const bad = execFileSync("node", [BIN], { input: "{not json", env: baseEnv, encoding: "utf8" });
    assert.equal(bad, "");
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
