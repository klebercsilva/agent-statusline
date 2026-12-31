import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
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

test("Antigravity counts cache-only and split output rows with unpacked or packed steps", { skip: !DatabaseSync }, () => {
  const root = mkdtempSync(join(tmpdir(), "statusline-proto-"));
  try {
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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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

test("Codex records from yesterday don't suppress today's token counts or their cumulative baseline", () => {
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
  const root = mkdtempSync(join(tmpdir(), "statusline-day-"));
  try {
    const file = join(root, "rollout.jsonl");
    writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n"));
    assert.equal(parseCodexJsonlCost(file, bounds, new Set(), { pricingMap: SAMPLE_PRICING_MAP }), 0.25);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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

test("overlapping refreshes keep newer prices when an older fetch fails or returns stale data", async () => {
  const root = mkdtempSync(join(tmpdir(), "statusline-refresh-"));
  try {
    const cachePath = join(root, "pricing.json");
    const response = (price) => ({
      ok: true,
      status: 200,
      headers: new Headers({ etag: `"v${price}"` }),
      json: async () => ({ model: { input_cost_per_token: price / 1e6, output_cost_per_token: 1e-5 } }),
    });

    const startPending = (now) => {
      let finish;
      const pending = new Promise((resolve) => {
        finish = resolve;
      });
      return { result: refreshPricingCache({ cachePath, now, fetch: () => pending }), finish };
    };

    for (const [i, lateResponse] of [{ status: 503 }, { status: 304 }, response(1)].entries()) {
      const older = startPending(2 * i + 1);
      const newer = await refreshPricingCache({ cachePath, now: 2 * i + 2, fetch: async () => response(10 + i) });
      assert.equal(newer.status, "updated");
      const saved = readPricingCache({ cachePath });
      older.finish(lateResponse);
      await older.result;
      assert.deepEqual(readPricingCache({ cachePath }), saved);
    }

    // A newer failure only advances the cooldown. The pending success is still useful.
    const pending = startPending(7);
    await refreshPricingCache({ cachePath, now: 8, fetch: async () => ({ status: 503 }) });
    pending.finish(response(20));
    assert.equal((await pending.result).status, "updated");
    const cache = readPricingCache({ cachePath });
    assert.equal(cache.checkedAt, 8);
    assert.equal(cache.validatedAt, 7);
    assert.equal(cache.updatedAt, 7);
    assert.equal(cache.models.model[0], 20);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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

    // Initial offline failure records checkedAt cooldown stub without breaking fallback pricing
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

    // First successful fetch populates stripped cache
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
      validatedAt: 1000,
      updatedAt: 1000,
      models: { "gemini-4-neon": [3, 15, null, 0.15] },
    });

    // Subsequent check returns 304 Not Modified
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

    // New ETag with only non-chat metadata changes does not bump updatedAt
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

    // Transient HTTP 503 preserves cached models/etag while advancing checkedAt cooldown
    const rErr = await refreshPricingCache({
      cachePath,
      now: 3500,
      fetch: async () => ({ ok: false, status: 503, headers: new Headers() }),
    });
    assert.deepEqual(rErr, { status: "error", code: 503, count: 0 });
    assert.deepEqual(readPricingCache({ cachePath }), {
      etag: '"etag-2"',
      checkedAt: 3500,
      validatedAt: 3000,
      updatedAt: 1000,
      models: { "gemini-4-neon": [3, 15, null, 0.15] },
    });

    // Actual chat model price change updates cache and updatedAt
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

test("keeps the local daily total separate from lifetime session cost, including after midnight", () => {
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

test("shows prompt cache TTL countdown or cold state instead of quota limits on non-subscription sessions", () => {
  const nowMs = Date.parse("2026-12-05T16:30:00.000Z");
  const basePayload = {
    model: { id: "claude-sonnet-4-6", display_name: "Claude Sonnet" },
    context_window: { total_input_tokens: 5000, total_output_tokens: 2000, context_window_size: 200000, used_percentage: 10, current_usage: null },
    cost: { total_cost_usd: 0.12 },
    rate_limits: {
      five_hour: { used_percentage: 25 },
      seven_day: { used_percentage: 40 },
    },
  };

  // Warm 5m cache (>= 20% remaining -> yellow)
  const warmPlain = renderStatusline(basePayload, {
    noColor: true,
    env: { ANTHROPIC_API_KEY: "sk-ant-test" },
    now: nowMs,
    cacheState: { lastActivityMs: nowMs - 90_000, ttlSeconds: null },
  });
  assert.equal(warmPlain, "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12 | Cache: 3m 30s left");

  const warmColored = renderStatusline(basePayload, {
    env: { ANTHROPIC_API_KEY: "sk-ant-test" },
    now: nowMs,
    cacheState: { lastActivityMs: nowMs - 90_000, ttlSeconds: null },
  });
  assert.ok(warmColored.includes(`${ANSI.yellow}Cache: 3m 30s left`));
  assert.ok(!warmColored.includes("5h:"));
  assert.ok(!warmColored.includes("Weekly:"));

  // Exact 20% boundary (60s of 300s -> yellow, 59s of 300s -> red)
  const atBoundary = renderStatusline(basePayload, {
    env: { ANTHROPIC_API_KEY: "sk-ant-test" },
    now: nowMs,
    cacheState: { lastActivityMs: nowMs - 240_000, ttlSeconds: null },
  });
  assert.ok(atBoundary.includes(`${ANSI.yellow}Cache: 1m 00s left`));

  const belowBoundary = renderStatusline(basePayload, {
    env: { ANTHROPIC_API_KEY: "sk-ant-test" },
    now: nowMs,
    cacheState: { lastActivityMs: nowMs - 241_000, ttlSeconds: null },
  });
  assert.ok(belowBoundary.includes(`${ANSI.red}Cache: 59s left`));

  // Low remaining (< 20% -> red)
  const lowColored = renderStatusline(basePayload, {
    env: { ANTHROPIC_API_KEY: "sk-ant-test" },
    now: nowMs,
    cacheState: { lastActivityMs: nowMs - 255_000, ttlSeconds: null },
  });
  assert.ok(lowColored.includes(`${ANSI.red}Cache: 45s left`));

  // Expired -> cold (red), including sub-0.5s TTL without NaN division
  const coldColored = renderStatusline(basePayload, {
    env: { ANTHROPIC_API_KEY: "sk-ant-test" },
    now: nowMs,
    cacheState: { lastActivityMs: nowMs - 305_000, ttlSeconds: null },
  });
  assert.ok(coldColored.includes(`${ANSI.red}Cache: cold`));
  assert.deepEqual(
    resolveCacheTtlStatus(basePayload, {
      now: nowMs,
      env: { AGENT_STATUSLINE_CACHE_TTL: "0.2s" },
      cacheState: { lastActivityMs: nowMs - 5_000, ttlSeconds: null },
    }),
    { ttlSeconds: 1, remainingSeconds: 0, remainingPct: 0, isCold: true },
  );

  // 1h cache tier detected from transcript or payload or Claude-scoped env
  const oneHourStatus = resolveCacheTtlStatus(basePayload, {
    now: nowMs,
    cacheState: { lastActivityMs: nowMs - 600_000, ttlSeconds: ONE_HOUR_CACHE_TTL_SECONDS },
  });
  assert.deepEqual(oneHourStatus, {
    ttlSeconds: ONE_HOUR_CACHE_TTL_SECONDS,
    remainingSeconds: 3000,
    remainingPct: 83,
    isCold: false,
  });

  const payload1h = renderStatusline(
    {
      ...basePayload,
      billing_mode: "api_key",
      context_window: {
        ...basePayload.context_window,
        current_usage: {
          input_tokens: 1000,
          cache_creation_input_tokens: 10000,
          cache_read_input_tokens: 0,
          cache_creation: { ephemeral_1h_input_tokens: 10000, ephemeral_5m_input_tokens: 0 },
        },
      },
    },
    { noColor: true, now: nowMs, cacheState: { lastActivityMs: nowMs - 720_000, ttlSeconds: null } },
  );
  assert.equal(payload1h, "Model: Claude Sonnet | Ctx: 11.0k | Total: 7.0k | Cost: $0.12 | Cache: 48m 00s left");

  // Mixed 1h + 5m cache creation uses 5m TTL even when ENABLE_PROMPT_CACHING_1H=1 is set
  const mixedStatus = resolveCacheTtlStatus(
    {
      ...basePayload,
      context_window: {
        ...basePayload.context_window,
        current_usage: {
          input_tokens: 1000,
          cache_creation: { ephemeral_1h_input_tokens: 10000, ephemeral_5m_input_tokens: 2000 },
        },
      },
    },
    { now: nowMs, env: { ENABLE_PROMPT_CACHING_1H: "1" }, cacheState: { lastActivityMs: nowMs - 60_000, ttlSeconds: null } },
  );
  assert.equal(mixedStatus.ttlSeconds, DEFAULT_CACHE_TTL_SECONDS);
  assert.equal(mixedStatus.remainingSeconds, 240);

  // Env overrides (AGENT_STATUSLINE_CACHE_TTL, Claude-scoped ENABLE_PROMPT_CACHING_1H, disable flags)
  assert.equal(
    resolveCacheTtlStatus(basePayload, {
      now: nowMs,
      env: { AGENT_STATUSLINE_CACHE_TTL: "10m" },
      cacheState: { lastActivityMs: nowMs - 120_000, ttlSeconds: 3600 },
    }).remainingSeconds,
    480,
  );
  assert.equal(
    resolveCacheTtlStatus(basePayload, {
      now: nowMs,
      env: { ENABLE_PROMPT_CACHING_1H: "1" },
      cacheState: { lastActivityMs: nowMs - 60_000, ttlSeconds: null },
    }).ttlSeconds,
    3600,
  );
  // ENABLE_PROMPT_CACHING_1H does not leak onto Gemini or Codex models
  assert.equal(
    resolveCacheTtlStatus(
      { model: { display_name: "Gemini 4 Neon (High)" } },
      { now: nowMs, env: { ENABLE_PROMPT_CACHING_1H: "1" }, cacheState: { lastActivityMs: nowMs - 60_000, ttlSeconds: null } },
    ).ttlSeconds,
    DEFAULT_CACHE_TTL_SECONDS,
  );
  assert.equal(
    resolveCacheTtlStatus(
      { model: { id: "gpt-5.4" } },
      { now: nowMs, env: { ENABLE_PROMPT_CACHING_1H: "1" }, cacheState: { lastActivityMs: nowMs - 60_000, ttlSeconds: null } },
    ).ttlSeconds,
    DEFAULT_CACHE_TTL_SECONDS,
  );
  assert.equal(
    resolveCacheTtlStatus(basePayload, {
      now: nowMs,
      env: { DISABLE_PROMPT_CACHING: "1" },
      cacheState: { lastActivityMs: nowMs - 60_000, ttlSeconds: null },
    }),
    null,
  );
  assert.equal(
    resolveCacheTtlStatus(basePayload, {
      now: nowMs,
      env: { AGENT_STATUSLINE_CACHE_TTL: "off" },
      cacheState: { lastActivityMs: nowMs - 60_000, ttlSeconds: null },
    }),
    null,
  );
  assert.equal(
    resolveCacheTtlStatus(basePayload, {
      now: nowMs,
      env: { AGENT_STATUSLINE_CACHE_TTL: "0" },
      cacheState: { lastActivityMs: nowMs - 60_000, ttlSeconds: null },
    }),
    null,
  );

  // Explicit payload prompt_cache fields (expires_at, last_activity_at, ttl_seconds, remaining_seconds <= 0)
  const fromExpiresAt = renderStatusline(
    {
      ...basePayload,
      billing_mode: "metered",
      prompt_cache: { expires_at: new Date(nowMs + 125_000).toISOString() },
    },
    { noColor: true, now: nowMs },
  );
  assert.equal(fromExpiresAt, "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12 | Cache: 2m 05s left");

  const fromLastActivity = renderStatusline(
    {
      ...basePayload,
      billing_mode: "metered",
      prompt_cache: { last_activity_at: new Date(nowMs - 60_000).toISOString(), ttl_seconds: 600 },
    },
    { noColor: true, now: nowMs },
  );
  assert.equal(fromLastActivity, "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12 | Cache: 9m 00s left");

  const fromNegativeRemaining = renderStatusline(
    {
      ...basePayload,
      billing_mode: "metered",
      prompt_cache: { remaining_seconds: -5 },
    },
    { noColor: true, now: nowMs },
  );
  assert.equal(fromNegativeRemaining, "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12 | Cache: cold");

  // Subscription sessions keep showing 5h / Weekly even when cacheState is provided
  const subOut = renderStatusline(basePayload, {
    noColor: true,
    now: nowMs,
    cacheState: { lastActivityMs: nowMs - 60_000, ttlSeconds: 300 },
  });
  assert.equal(subOut, "Model: Claude Sonnet | Ctx: 20.0k | Total: 7.0k | Cost: $0.12 | 5h: 75% left | Weekly: 60% left");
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

test("parses Antigravity SQLite DBs with cache reads, placeholder resolution, deduplication, and day bounds", { skip: !DatabaseSync }, () => {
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

    const transcript_path = join(root, "transcript.jsonl");
    writeFileSync(transcript_path, "");
    const options = { roots: { antigravity: [root] }, ...pricingOpts };
    const session = resolveLocalSessionData({ transcript_path, conversation_id: "conv-1" }, options);
    assert.equal(session.sessionCostUsd.toFixed(2), "1.20");
    assert.equal(resolveLocalSessionData({ transcript_path, session_id: "conv-1" }, options).sessionCostUsd, null);

    const bounds = getLocalDayBounds(new Date());
    assert.equal(parseAntigravityDbCost(dbPath, bounds, pricingOpts).toFixed(2), "0.60");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Claude cache tiers count once in both context and cost, even without aggregate writes", () => {
  const root = mkdtempSync(join(tmpdir(), "statusline-claude-"));
  const opts = { pricingMap: SAMPLE_PRICING_MAP, noColor: true };
  try {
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
      writeFileSync(file, JSON.stringify({ type: "assistant", message: { model, usage } }));
      assert.equal(parseClaudeJsonlCost(file, null, new Set(), opts), expectedCost);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("explicit cache misses still accrue cost without restarting the cache timer", () => {
  const root = mkdtempSync(join(tmpdir(), "statusline-miss-"));
  try {
    const file = join(root, "claude.jsonl");
    const now = Date.now();
    const turn = (time, usage) => JSON.stringify({
      type: "assistant", timestamp: new Date(time).toISOString(), message: { model: "claude-sonnet-4-6", usage },
    });
    const write = turn(now - 7_200_000, { cache_creation: { ephemeral_1h_input_tokens: 100_000 } });
    for (const reads of [0, undefined]) {
      const miss = turn(now, { input_tokens: 100_000, cache_creation_input_tokens: 0, cache_read_input_tokens: reads });
      writeFileSync(file, [write, miss].join("\n"));
      const cacheState = parseClaudeJsonlCacheState(file);
      assert.equal(resolveCacheTtlStatus({}, { now, cacheState }).isCold, true);
      assert.equal(parseClaudeJsonlCost(file, null, new Set(), { pricingMap: SAMPLE_PRICING_MAP }).toFixed(2), "0.90");
      writeFileSync(file, miss);
      assert.equal(parseClaudeJsonlCacheState(file), null);
    }

    // Preserve real hits and the activity estimate when neither counter is reported.
    for (const usage of [{ cache_creation_input_tokens: 0, cache_read_input_tokens: 10 }, { input_tokens: 10 }]) {
      writeFileSync(file, turn(now, usage));
      assert.equal(parseClaudeJsonlCacheState(file).lastActivityMs, now);
    }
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
    const bounds = getLocalDayBounds(now);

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

    if (DatabaseSync) {
      createAntigravityDb(join(agDir, "conv-today.db"), [
        { model: "gemini-4-neon", inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 1_000_000, responseId: "r1", createdAt: todayIso },
      ]);
    }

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
    assert.equal(total.toFixed(3), DatabaseSync ? "1.235" : "0.635");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a duplicate Codex record still supersedes earlier token counts in the same file", () => {
  const root = mkdtempSync(join(tmpdir(), "statusline-record-"));
  try {
    const file = join(root, "rollout.jsonl");
    const usage = { input_tokens: 100_000 };
    const entries = [
      { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: usage } } },
      { type: "token_usage_record", payload: { response_id: "known", usage } },
    ];
    writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n"));
    assert.equal(parseCodexJsonlCost(file, null, new Set(["codex:known"]), { pricingMap: SAMPLE_PRICING_MAP }), 0);
    assert.deepEqual(resolveSessionCacheState({ transcript_path: file }), parseCodexJsonlCacheState(file));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("blank Codex model fields preserve the last known session price", () => {
  const root = mkdtempSync(join(tmpdir(), "statusline-codex-"));
  try {
    const path = join(root, "rollout.jsonl");
    const entries = [
      { type: "session_meta", payload: { model: "gpt-5.4" } },
      { type: "turn_context", payload: { model: "" } },
      { type: "token_usage_record", payload: { model: "  ", usage: { input_tokens: 100_000 } } },
      { type: "token_usage_record", payload: { usage: { input_tokens: 100_000 } } },
    ];
    writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n"));
    assert.equal(parseCodexJsonlCost(path, null, new Set(), { pricingMap: SAMPLE_PRICING_MAP }), 0.5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Claude final chunks and unkeyed turns keep file order when timestamps are missing", () => {
  const root = mkdtempSync(join(tmpdir(), "statusline-order-"));
  try {
    const path = join(root, "claude.jsonl");
    const turn = (id, usage, timestamp) => JSON.stringify({
      type: "assistant", timestamp, message: { id, model: "claude-sonnet-4-6", usage },
    });
    const five = turn(undefined, { cache_creation_input_tokens: 500 });
    const hour = turn("a", { cache_creation: { ephemeral_1h_input_tokens: 200 } }, new Date().toISOString());
    for (const [entries, expected] of [[[five, hour], 3600], [[hour, five], 300], [[hour, five, hour], 3600]]) {
      writeFileSync(path, entries.join("\n"));
      assert.equal(parseClaudeJsonlCacheState(path).ttlSeconds, expected);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("extracts prompt-cache activity timestamps and TTL tiers across Antigravity, Claude Code, and Codex", () => {
  const root = mkdtempSync(join(tmpdir(), "agy-statusline-cache-state-"));
  const pricingOpts = { pricingMap: SAMPLE_PRICING_MAP };
  try {
    const t1 = "2026-12-05T16:20:00.000Z";
    const t2 = "2026-12-05T16:28:00.000Z";
    const t3 = "2026-12-05T16:29:30.000Z";

    const agDir = join(root, ".gemini", "antigravity-cli", "conversations");
    if (DatabaseSync) {
      const dbPath = join(agDir, "conv-cache.db");
      createAntigravityDb(dbPath, [
        { model: "gemini-4-neon", inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 0, responseId: "r1", createdAt: t1 },
        { model: "gemini-4-neon", inputTokens: 20_000, outputTokens: 5_000, cacheReadTokens: 100_000, responseId: "r2", createdAt: t2 },
      ]);
      const parsedDb = parseAntigravityDb(dbPath, null, pricingOpts);
      assert.equal(parsedDb.lastActivityMs, Date.parse(t2));
      assert.equal(
        resolveSessionCacheState({ conversation_id: "conv-cache" }, { homeDir: root, ...pricingOpts }).lastActivityMs,
        Date.parse(t2),
      );
      assert.deepEqual(
        resolveSessionCacheState({ transcript_path: dbPath }, pricingOpts),
        { lastActivityMs: Date.parse(t2), ttlSeconds: null },
      );
    }

    // Claude Code JSONL: deduplicates streaming chunks, ignores <synthetic> & zero-token stubs, preserves 1h tier across cache-read turns
    const claudeDir = join(root, ".claude", "projects", "proj-b");
    mkdirSync(claudeDir, { recursive: true });
    const claudePath = join(claudeDir, "sess-1h.jsonl");
    writeFileSync(
      claudePath,
      [
        JSON.stringify({
          type: "assistant",
          timestamp: t1,
          message: {
            id: "msg_1",
            model: "claude-sonnet-4-6",
            usage: {
              input_tokens: 1000,
              output_tokens: 500,
              cache_creation_input_tokens: 50000,
              cache_creation: { ephemeral_1h_input_tokens: 50000, ephemeral_5m_input_tokens: 0 },
            },
          },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: t2,
          message: {
            id: "msg_2",
            model: "claude-sonnet-4-6",
            usage: { input_tokens: 500, output_tokens: 200, cache_read_input_tokens: 50000 },
          },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: t3,
          message: {
            id: "msg_syn",
            model: "<synthetic>",
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: t3,
          message: {
            id: "msg_aborted",
            model: "claude-sonnet-4-6",
            usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          },
        }),
      ].join("\n"),
    );
    assert.deepEqual(parseClaudeJsonlCacheState(claudePath), {
      lastActivityMs: Date.parse(t2),
      ttlSeconds: ONE_HOUR_CACHE_TTL_SECONDS,
    });
    assert.deepEqual(resolveSessionCacheState({ transcript_path: claudePath }), {
      lastActivityMs: Date.parse(t2),
      ttlSeconds: ONE_HOUR_CACHE_TTL_SECONDS,
    });
    assert.deepEqual(resolveSessionCacheState({ session_id: "sess-1h" }, { homeDir: root }), {
      lastActivityMs: Date.parse(t2),
      ttlSeconds: ONE_HOUR_CACHE_TTL_SECONDS,
    });

    // Subsequent standard 5m cache write without `cache_creation` breakdown resets 1h tier back to 5m
    const claudeDowngradedPath = join(claudeDir, "sess-downgrade.jsonl");
    writeFileSync(
      claudeDowngradedPath,
      [
        JSON.stringify({
          type: "assistant",
          timestamp: t1,
          message: {
            id: "msg_1h",
            model: "claude-sonnet-4-6",
            usage: {
              input_tokens: 1000,
              output_tokens: 500,
              cache_creation_input_tokens: 50000,
              cache_creation: { ephemeral_1h_input_tokens: 50000, ephemeral_5m_input_tokens: 0 },
            },
          },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: t3,
          message: {
            id: "msg_5m_plain",
            model: "claude-sonnet-4-6",
            usage: { input_tokens: 500, output_tokens: 200, cache_creation_input_tokens: 20000 },
          },
        }),
      ].join("\n"),
    );
    assert.deepEqual(parseClaudeJsonlCacheState(claudeDowngradedPath), {
      lastActivityMs: Date.parse(t3),
      ttlSeconds: DEFAULT_CACHE_TTL_SECONDS,
    });

    // Codex JSONL: ignores zero-token initial events & duplicate cumulative counts, and prefers token_usage_record
    const codexDir = join(root, ".codex", "sessions", "2026");
    mkdirSync(codexDir, { recursive: true });
    const codexEmptyPath = join(codexDir, "rollout-empty.jsonl");
    writeFileSync(
      codexEmptyPath,
      JSON.stringify({
        type: "event_msg",
        timestamp: t1,
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
            last_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 },
          },
        },
      }),
    );
    assert.equal(parseCodexJsonlCacheState(codexEmptyPath), null);

    const codexPath = join(codexDir, "rollout-2026-codex-sess-42.jsonl");
    writeFileSync(
      codexPath,
      [
        JSON.stringify({
          type: "event_msg",
          timestamp: t2,
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: 100_000, cached_input_tokens: 80_000, output_tokens: 5_000, total_tokens: 105_000 },
              last_token_usage: { input_tokens: 100_000, cached_input_tokens: 80_000, output_tokens: 5_000 },
            },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: t3,
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: 100_000, cached_input_tokens: 80_000, output_tokens: 5_000, total_tokens: 105_000 },
              last_token_usage: { input_tokens: 100_000, cached_input_tokens: 80_000, output_tokens: 5_000 },
            },
          },
        }),
      ].join("\n"),
    );
    assert.deepEqual(parseCodexJsonlCacheState(codexPath), {
      lastActivityMs: Date.parse(t2),
      ttlSeconds: null,
    });
    assert.deepEqual(resolveSessionCacheState({ session_id: "codex-sess-42" }, { homeDir: root }), {
      lastActivityMs: Date.parse(t2),
      ttlSeconds: null,
    });

    const codexRecordPath = join(codexDir, "rollout-record.jsonl");
    writeFileSync(
      codexRecordPath,
      [
        JSON.stringify({
          type: "event_msg",
          timestamp: t3,
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 10_000, output_tokens: 500 } },
          },
        }),
        JSON.stringify({
          type: "token_usage_record",
          timestamp: t2,
          payload: { response_id: "resp_1", usage: { input_tokens: 10_000, cached_input_tokens: 5_000, output_tokens: 500 } },
        }),
      ].join("\n"),
    );
    assert.deepEqual(parseCodexJsonlCacheState(codexRecordPath), {
      lastActivityMs: Date.parse(t2),
      ttlSeconds: null,
    });

    const cacheOnly = resolveLocalSessionData(
      { transcript_path: claudePath },
      { homeDir: root, includeCosts: false, includeCacheState: true },
    );
    assert.deepEqual(cacheOnly, {
      sessionCostUsd: null,
      todayCostUsd: null,
      cacheState: { lastActivityMs: Date.parse(t2), ttlSeconds: ONE_HOUR_CACHE_TTL_SECONDS },
    });

    if (DatabaseSync) {
      // Empty Antigravity DB with matching ID does not fall through to Claude/Codex transcripts
      createAntigravityDb(join(agDir, "sess-1h.db"), []);
      const emptyAg = resolveLocalSessionData(
        { session_id: "sess-1h" },
        { homeDir: root, includeCosts: false, includeCacheState: true },
      );
      assert.equal(emptyAg.cacheState, null);
    }

    // Explicit transcript_path that does not exist yet on turn 0 returns null without scanning session directories
    assert.equal(
      resolveSessionCacheState({ session_id: "codex-sess-42", transcript_path: join(claudeDir, "not-created-yet.jsonl") }, { homeDir: root }),
      null,
    );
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

    if (DatabaseSync) {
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
        env: { ...baseEnv, AGENT_STATUSLINE_NO_LOCAL_COSTS: "0" },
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
      assert.match(
        agyApiKeyOut.trim(),
        /^Model: Gemini 4 Neon \(High\) \| Ctx: 0 \| Total: 110\.0k \| Cost: \$0\.60 \(\$1\.13 today\) \| Cache: (?:5m 00s|4m \d\ds) left$/,
      );

      const agyCacheOffOut = execFileSync("node", [BIN], {
        input: JSON.stringify({
          conversation_id: "active-conv",
          model: { display_name: "Gemini 4 Neon (High)" },
          context_window: { total_input_tokens: 100_000, total_output_tokens: 10_000 },
          quota: { "gemini-5h": { remaining_fraction: 0.8, reset_in_seconds: 3600 } },
        }),
        env: { ...baseEnv, GEMINI_API_KEY: "test-key", AGENT_STATUSLINE_CACHE_TTL: "off" },
        encoding: "utf8",
      });
      assert.equal(
        agyCacheOffOut.trim(),
        "Model: Gemini 4 Neon (High) | Ctx: 0 | Total: 110.0k | Cost: $0.60 ($1.13 today)",
      );

      const coldConvIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      createAntigravityDb(join(agDir, "cold-conv.db"), [
        { model: "gemini-4-neon", inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 0, responseId: "r-cold", createdAt: coldConvIso },
      ]);
      const agyColdOut = execFileSync("node", [BIN], {
        input: JSON.stringify({
          conversation_id: "cold-conv",
          model: { display_name: "Gemini 4 Neon (High)" },
          context_window: { total_input_tokens: 100_000, total_output_tokens: 10_000 },
          quota: { "gemini-5h": { remaining_fraction: 0.8, reset_in_seconds: 3600 } },
        }),
        env: { ...baseEnv, GEMINI_API_KEY: "test-key", AGENT_STATUSLINE_NO_LOCAL_COSTS: "1" },
        encoding: "utf8",
      });
      assert.equal(
        agyColdOut.trim(),
        "Model: Gemini 4 Neon (High) | Ctx: 0 | Total: 110.0k | Cost: $0.45 | Cache: cold",
      );
    }

    // Claude Code API-key session with transcript_path resolves cache TTL from transcript
    const claudeTranscript = join(fakeHome, ".claude", "projects", "demo", "claude-api.jsonl");
    mkdirSync(dirname(claudeTranscript), { recursive: true });
    writeFileSync(
      claudeTranscript,
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(Date.now() - 120_000).toISOString(),
        message: {
          id: "msg_api_1",
          model: "claude-sonnet-4-6",
          usage: {
            input_tokens: 1000,
            output_tokens: 200,
            cache_creation_input_tokens: 10000,
            cache_creation: { ephemeral_5m_input_tokens: 10000, ephemeral_1h_input_tokens: 0 },
          },
        },
      }),
    );
    const claudeApiOut = execFileSync("node", [BIN], {
      input: JSON.stringify({
        session_id: "claude-api",
        transcript_path: claudeTranscript,
        model: { id: "claude-sonnet-4-6", display_name: "Claude Sonnet" },
        context_window: { total_input_tokens: 11000, total_output_tokens: 200, current_usage: null },
        cost: { total_cost_usd: 0.05 },
        rate_limits: { five_hour: { used_percentage: 25 }, seven_day: { used_percentage: 40 } },
      }),
      env: { ...baseEnv, ANTHROPIC_API_KEY: "sk-ant-test", AGENT_STATUSLINE_NO_LOCAL_COSTS: "1" },
      encoding: "utf8",
    });
    assert.match(
      claudeApiOut.trim(),
      /^Model: Claude Sonnet \| Ctx: 0 \| Total: 11\.2k \| Cost: \$0\.05 \| Cache: (?:3m 00s|2m \d\ds) left$/,
    );

    const empty = execFileSync("node", [BIN], { input: "", env: baseEnv, encoding: "utf8" });
    assert.equal(empty, "");

    const bad = execFileSync("node", [BIN], { input: "{not json", env: baseEnv, encoding: "utf8" });
    assert.equal(bad, "");
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
