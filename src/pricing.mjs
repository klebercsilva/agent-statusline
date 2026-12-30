import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { acquireCacheLock } from "./pricing-lock.mjs";

export const LITELLM_PRICING_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

const ONE_MILLION = 1_000_000;
const ONE_HOUR_CACHE_MULTIPLIER = 1.6;
const MAX_PER_TOKEN_USD = 1; // Sanity cap against malformed upstream rates.
const DEFAULT_FETCH_TIMEOUT_MS = 4000;
export const REFRESH_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const RETRY_COOLDOWN_MS = 5 * 60 * 1000;

const MAKER_PREFIXES = new Set([
  "anthropic",
  "openai",
  "gemini",
  "deepseek",
  "xai",
  "x-ai",
  "mistral",
  "moonshot",
  "zai",
  "z-ai",
  "minimax",
  "dashscope",
  "meta_llama",
  "xiaomi_mimo",
  "cohere",
  "perplexity",
  "ai21",
]);

const EXCLUDED_MODES = new Set([
  "embedding",
  "image_generation",
  "image_edit",
  "audio_transcription",
  "audio_speech",
  "rerank",
  "moderation",
  "video_generation",
  "ocr",
  "vector_store",
]);

const EXCLUDED_NAME_RE =
  /(?:^|\/)ft:|:batch$|embed|whisper|tts|dall-e|imagen|audio|speech|rerank|moderation|transcribe|video|veo|sora|lyria|realtime|image-generation|search-preview/i;

const COLON_ROUTER_PREFIX_RE = /^(?:omniroute|litellm_proxy|openrouter|bedrock|vertex_ai|vertex|azure_ai|azure):/i;
const BEDROCK_VENDOR_PREFIX_RE = /^(?:(?:us|eu|apac|au|ca|jp|global)\.)?(?:anthropic|amazon|meta|mistral|deepseek|cohere)\./i;
const TRAILING_TAG_RE = /:(?:thinking|beta|extended|nitro|exacto)$/i;
const BEDROCK_VERSION_SUFFIX_RE = /(?:-v\d+)?(?::\d+)?$/i;
const DATE_SUFFIX_RE = /-(?:\d{8}|\d{4}-\d{2}-\d{2}|\d{2}-\d{4}|\d{2}-\d{2})$/;
const EFFORT_SUFFIX_RE = /-(?:tiered-)?(?:x?high|medium|low|minimal|fast|thinking|reasoning|nothinking|agent)$/;
const CHANNEL_SUFFIX_RE = /-(?:preview|latest|exp|experimental)$/;
const VERSION_CONTINUATION_RE = /^\d{1,2}(?:$|[-.])/;
const DISTINCT_VARIANT_RE =
  /(?:^|-)(?:mini|nano|lite|micro|small|large|pro|max|ultra|plus|turbo|flash|opus|sonnet|haiku|codex|live)(?:$|-)/;

// Offline & internal-codename fallback rules evaluated only when the LiteLLM cache misses.
const FALLBACK_RULES = Object.freeze([
  // Gemini 4
  [/gemini[- ]?4[- ]?(?:carbon|argon)|\b(?:carbon|argon)\b/i, Object.freeze({ in: 4.0, out: 20.0, cacheWrite: 4.0, cacheRead: 0.2 })],
  [/gemini[- ]?4[- ]?neon|\bneon\b/i, Object.freeze({ in: 3.0, out: 15.0, cacheWrite: 3.0, cacheRead: 0.15 })],
  [/gemini[- ]?4[- ]?hydrogen|\bhydrogen\b/i, Object.freeze({ in: 1.5, out: 7.5, cacheWrite: 1.5, cacheRead: 0.075 })],
  [/gemini[- ]?4[- ]?live/i, Object.freeze({ in: 0.75, out: 4.5, cacheWrite: 0.75, cacheRead: 0.075 })],

  // Gemini 3.x & 2.5
  [/gemini[- ]?3\.8[- ]?flash/i, Object.freeze({ in: 0.75, out: 3.75, cacheWrite: 0.75, cacheRead: 0.075 })],
  [/gemini[- ]?3\.5[- ]?flash/i, Object.freeze({ in: 1.5, out: 9.0, cacheWrite: 1.5, cacheRead: 0.15 })],
  [/gemini[- ]?3\.1[- ]?flash[- ]?lite/i, Object.freeze({ in: 0.25, out: 1.5, cacheWrite: 0.25, cacheRead: 0.025 })],
  [/gemini[- ]?3(?:\.\d+)?[- ]?flash/i, Object.freeze({ in: 0.5, out: 3.0, cacheWrite: 0.5, cacheRead: 0.05 })],
  [/gemini[- ]?3(?:\.\d+)?[- ]?pro/i, Object.freeze({ in: 2.0, out: 12.0, cacheWrite: 2.0, cacheRead: 0.2 })],
  [/gemini[- ]?2\.5[- ]?pro/i, Object.freeze({ in: 1.25, out: 10.0, cacheWrite: 1.25, cacheRead: 0.125 })],
  [/gemini[- ]?2\.5[- ]?flash/i, Object.freeze({ in: 0.3, out: 2.5, cacheWrite: 0.3, cacheRead: 0.03 })],

  // Claude 5.5 & 4.x
  [/opus[- ]?5[-.]5|5[-.]5[- ]?opus/i, Object.freeze({ in: 4.0, out: 20.0, cacheWrite: 5.0, cacheRead: 0.2 })],
  [/sonnet[- ]?5[-.]5|5[-.]5[- ]?sonnet/i, Object.freeze({ in: 2.0, out: 10.0, cacheWrite: 2.5, cacheRead: 0.1 })],
  [/haiku[- ]?5[-.]5|5[-.]5[- ]?haiku/i, Object.freeze({ in: 0.1, out: 0.5, cacheWrite: 0.125, cacheRead: 0.01 })],
  [/opus/i, Object.freeze({ in: 5.0, out: 25.0, cacheWrite: 6.25, cacheRead: 0.5 })],
  [/sonnet/i, Object.freeze({ in: 3.0, out: 15.0, cacheWrite: 3.75, cacheRead: 0.3 })],
  [/haiku/i, Object.freeze({ in: 1.0, out: 5.0, cacheWrite: 1.25, cacheRead: 0.1 })],

  // OpenAI / Codex
  [/gpt[- ]?5\.6[- ]?luna/i, Object.freeze({ in: 0.2, out: 1.2, cacheWrite: 0.25, cacheRead: 0.02 })],
  [/gpt[- ]?5\.6[- ]?terra/i, Object.freeze({ in: 2.0, out: 12.0, cacheWrite: 2.5, cacheRead: 0.2 })],
  [/gpt[- ]?5\.5/i, Object.freeze({ in: 5.0, out: 30.0, cacheWrite: 5.0, cacheRead: 0.5 })],
  [/gpt[- ]?5\.4[- ]?mini/i, Object.freeze({ in: 0.75, out: 4.5, cacheWrite: 0.75, cacheRead: 0.075 })],
  [/gpt[- ]?5\.4[- ]?nano/i, Object.freeze({ in: 0.2, out: 1.25, cacheWrite: 0.2, cacheRead: 0.02 })],
  [/gpt[- ]?5\.4/i, Object.freeze({ in: 2.5, out: 15.0, cacheWrite: 2.5, cacheRead: 0.25 })],
  [/gpt[- ]?5\.3[- ]?codex/i, Object.freeze({ in: 1.75, out: 14.0, cacheWrite: 1.75, cacheRead: 0.175 })],
  [/\b(?:flash|lite|mini|nano)\b/i, Object.freeze({ in: 0.5, out: 3.0, cacheWrite: 0.5, cacheRead: 0.05 })],
  [/codex|gpt|(?:^|\/)o[134](?:\b|-)/i, Object.freeze({ in: 2.5, out: 15.0, cacheWrite: 2.5, cacheRead: 0.25 })],
]);

const DEFAULT_RATES = Object.freeze({ in: 2.0, out: 12.0, cacheWrite: 2.0, cacheRead: 0.2 });

const roundRate = (usdPerMillion) => Math.round(usdPerMillion * 1e6) / 1e6;
const safeTokens = (n) => (Number.isFinite(n) && n > 0 ? n : 0);
const nonEmptyStr = (v) => (typeof v === "string" && v.trim() ? v.trim() : "");
const isValidTuple = (t) =>
  Array.isArray(t) && Number.isFinite(t[0]) && t[0] >= 0 && Number.isFinite(t[1]) && t[1] >= 0;

const safePerMillion = (perToken) =>
  Number.isFinite(perToken) && perToken >= 0 && perToken <= MAX_PER_TOKEN_USD ? roundRate(perToken * ONE_MILLION) : null;

/** Resolve the local cache file path for stripped LiteLLM pricing data. */
export function getPricingCachePath(options = {}) {
  if (options.cachePath) return options.cachePath;
  const env = options.env ?? process.env;
  const cacheBase =
    nonEmptyStr(options.cacheDir) ||
    (nonEmptyStr(options.homeDir)
      ? join(options.homeDir.trim(), ".cache")
      : nonEmptyStr(env?.XDG_CACHE_HOME) || join(homedir(), ".cache"));
  return join(cacheBase, "agent-statusline", "litellm-pricing.json");
}

function isMakerRow(key) {
  const parts = key.split("/");
  return parts.length === 2 && MAKER_PREFIXES.has(parts[0].toLowerCase());
}

function mergeTuple(preferred, fallback) {
  if (!fallback || preferred[0] !== fallback[0] || preferred[1] !== fallback[1]) return preferred;
  return [preferred[0], preferred[1], preferred[2] ?? fallback[2], preferred[3] ?? fallback[3]];
}

/**
 * Strip raw LiteLLM `model_prices_and_context_window.json` down to compact
 * `{ [bareModelId]: [in, out, cacheWrite, cacheRead] }` (USD per 1M tokens).
 * Drops non-chat modalities, batch/zero-cost stubs, metadata, and reseller duplicates.
 */
export function stripLiteLLMData(raw) {
  if (!raw || typeof raw !== "object") return {};

  const parsed = [];
  for (const [key, entry] of Object.entries(raw)) {
    if (!entry || typeof entry !== "object" || key === "sample_spec") continue;
    if (typeof entry.mode === "string" && EXCLUDED_MODES.has(entry.mode.toLowerCase())) continue;
    if (EXCLUDED_NAME_RE.test(key)) continue;

    const input = safePerMillion(entry.input_cost_per_token);
    const output = safePerMillion(entry.output_cost_per_token);
    if (input === null || output === null || (input === 0 && output === 0)) continue;

    const cacheWrite = safePerMillion(entry.cache_creation_input_token_cost);
    const cacheRead = safePerMillion(entry.cache_read_input_token_cost);
    parsed.push([key, [input, output, cacheWrite, cacheRead]]);
  }

  // Prefer direct bare keys, then first-party maker rows, then reseller rows.
  const direct = new Map();
  const maker = new Map();
  const reseller = new Map();

  for (const [key, tuple] of parsed) {
    const slashIdx = key.lastIndexOf("/");
    if (slashIdx === -1) {
      const lower = key.toLowerCase();
      if (!direct.has(lower)) direct.set(lower, tuple);
      continue;
    }
    const bare = key.slice(slashIdx + 1).toLowerCase();
    if (!bare) continue;
    if (isMakerRow(key)) {
      if (!maker.has(bare)) maker.set(bare, tuple);
    } else if (!reseller.has(bare)) {
      reseller.set(bare, tuple);
    }
  }

  const merged = new Map(reseller);
  for (const [k, v] of maker) merged.set(k, mergeTuple(v, merged.get(k)));
  for (const [k, v] of direct) merged.set(k, mergeTuple(v, merged.get(k)));

  return Object.fromEntries([...merged.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function writeJsonAtomic(filePath, value) {
  const tmpPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }
}

// Serialize only the local commit. The lock is released before any retry fetch.
async function persistRefresh(cachePath, now, update) {
  const release = await acquireCacheLock(cachePath);
  try {
    const current = readPricingCache({ cachePath }) ?? { etag: null, updatedAt: null, models: {} };
    const checkedAt = Math.max(current.checkedAt ?? 0, now);
    const count = Object.keys(current.models).length;

    // Only successful validations supersede pending responses. A failure advances
    // the cooldown, and unchanged prices keep the original updatedAt.
    const validatedAt = current.validatedAt ?? current.updatedAt;
    const superseded = validatedAt != null && validatedAt >= now && count > 0 &&
      Object.values(current.models).every(isValidTuple);
    if (!update || superseded) {
      if (checkedAt !== current.checkedAt) writeJsonAtomic(cachePath, { ...current, checkedAt });
      return { status: "unchanged", count };
    }

    const unchanged = JSON.stringify(current.models) === JSON.stringify(update.models);
    if (update.notModified && (!unchanged || current.etag !== update.etag)) {
      // The 304 validated a snapshot that was removed, damaged or replaced in flight.
      return { status: "retry" };
    }
    const updatedAt = unchanged ? (current.updatedAt ?? now) : now;
    const etag = update.etag ?? (unchanged ? current.etag : null);
    writeJsonAtomic(cachePath, { models: update.models, etag, checkedAt, validatedAt: now, updatedAt });
    return { status: unchanged ? "unchanged" : "updated", count: Object.keys(update.models).length };
  } finally {
    clearMemoizedCache();
    release();
  }
}

/** Read the local stripped pricing cache if present and structurally valid. */
export function readPricingCache(options = {}) {
  const cachePath = getPricingCachePath(options);
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8"));
    return parsed && typeof parsed === "object" && parsed.models && typeof parsed.models === "object" && !Array.isArray(parsed.models)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/** Return true when the pricing cache is missing or past its refresh/retry cooldown. */
export function shouldRefreshPricingCache(cache, now = Date.now()) {
  if (!cache) return true;
  const hasModels = Boolean(cache.models && Object.keys(cache.models).length > 0);
  const cooldown = hasModels ? REFRESH_COOLDOWN_MS : RETRY_COOLDOWN_MS;
  return now - (cache.checkedAt ?? 0) >= cooldown;
}

/**
 * Fetch LiteLLM pricing JSON using conditional ETag (`If-None-Match`), strip
 * unneeded fields/models, and update `updatedAt` only when stripped rates differ.
 */
export async function refreshPricingCache(options = {}) {
  const cachePath = getPricingCachePath(options);
  const url = options.url ?? LITELLM_PRICING_URL;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const now = options.now ?? Date.now();
  if (typeof fetchImpl !== "function") return { status: "unavailable", count: 0 };

  const existing = readPricingCache({ cachePath });
  const rates = Object.values(existing?.models ?? {});
  const headers = { Accept: "application/json" };
  if (existing?.etag && rates.length && rates.every(isValidTuple)) headers["If-None-Match"] = existing.etag;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  // A failed disk commit already exhausted its lock budget. Don't queue a second write.
  const commit = (update) => persistRefresh(cachePath, now, update).catch(() => ({ status: "error", count: 0 }));
  const failure = { status: "error", count: 0 };
  try {
    let res = await fetchImpl(url, { headers, signal: controller.signal });
    if (res.status === 304 && headers["If-None-Match"]) {
      const result = await commit({
        notModified: true, etag: existing.etag, models: existing.models,
      });
      if (result.status !== "retry") return result;

      // Retry once without a validator, within the original timeout budget.
      res = await fetchImpl(url, { headers: { Accept: "application/json" }, signal: controller.signal });
    }
    if (res.ok && res.status !== 304) {
      const models = stripLiteLLMData(await res.json());
      if (Object.keys(models).length) {
        return commit({ models, etag: res.headers?.get?.("etag") ?? null });
      }
    } else {
      failure.code = res.status;
    }
  } catch {
    // Offline or invalid response. Record only the attempt cooldown.
  } finally {
    clearTimeout(timer);
  }

  await commit(null);
  return failure;
}

let memoPath = null;
let memoModels = null;
let memoSortedKeys = null;
const pricingMapKeysCache = new WeakMap();

export function clearMemoizedCache() {
  memoPath = null;
  memoModels = null;
  memoSortedKeys = null;
}

function getLookupIndex(options = {}) {
  if (options.pricingMap && typeof options.pricingMap === "object") {
    let sortedKeys = pricingMapKeysCache.get(options.pricingMap);
    if (!sortedKeys) {
      sortedKeys = Object.keys(options.pricingMap).sort((a, b) => b.length - a.length);
      pricingMapKeysCache.set(options.pricingMap, sortedKeys);
    }
    return { models: options.pricingMap, sortedKeys };
  }
  const cachePath = getPricingCachePath(options);
  if (memoPath === cachePath) {
    return { models: memoModels, sortedKeys: memoSortedKeys };
  }
  const cache = readPricingCache({ cachePath });
  const keys = cache?.models ? Object.keys(cache.models) : [];
  memoPath = cachePath;
  memoModels = keys.length > 0 ? cache.models : null;
  memoSortedKeys = memoModels ? keys.sort((a, b) => b.length - a.length) : null;
  return { models: memoModels, sortedKeys: memoSortedKeys };
}

function tupleToRates(modelName, tuple) {
  const [input, output, explicitCacheWrite, explicitCacheRead] = tuple;
  const isAnthropic = /claude|anthropic|opus|sonnet|haiku/i.test(modelName);
  const cw = Number.isFinite(explicitCacheWrite) ? explicitCacheWrite : null;
  const cr = Number.isFinite(explicitCacheRead) ? explicitCacheRead : null;
  const cacheWrite = cw ?? (isAnthropic ? roundRate(input * 1.25) : input);
  const cacheRead = cr ?? roundRate(input * 0.1);
  return { in: input, out: output, cacheWrite, cacheRead };
}

function buildLookupCandidates(modelName) {
  let cleaned = String(modelName ?? "")
    .trim()
    .replace(/\([^)]*\)/g, "") // Strip display suffixes like "(High)" or "(1M context)"
    .replace(/\[[^\]]*\]/g, "") // Strip context tags like "[1m]"
    .trim();

  cleaned = cleaned.replace(COLON_ROUTER_PREFIX_RE, "");
  const slashIdx = cleaned.lastIndexOf("/");
  if (slashIdx !== -1) cleaned = cleaned.slice(slashIdx + 1);
  const exact = cleaned.toLowerCase();

  cleaned = cleaned
    .replace(/@(\d{8})$/, "-$1") // Vertex AI snapshot
    .replace(/@.*$/, "")
    .replace(BEDROCK_VENDOR_PREFIX_RE, "")
    .replace(TRAILING_TAG_RE, "")
    .replace(BEDROCK_VERSION_SUFFIX_RE, "");

  const versioned = cleaned
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

  if (!versioned) return [];

  // Try the exact snapshot first, then peel suffixes in either order.
  const candidates = new Set([exact, versioned]);
  for (const candidate of candidates) {
    for (const suffix of [EFFORT_SUFFIX_RE, DATE_SUFFIX_RE, CHANNEL_SUFFIX_RE]) {
      const shorter = candidate.replace(suffix, "");
      if (shorter) candidates.add(shorter);
    }
  }
  // Handle dot vs dash version differences (e.g., "claude-sonnet-4.6" <-> "claude-sonnet-4-6").
  for (const c of [...candidates]) {
    candidates.add(c.replace(/(\d)\.(?=\d)/g, "$1-"));
    candidates.add(c.replace(/(\d)-(?=\d)/g, "$1."));
  }
  return [...candidates].filter(Boolean);
}

function longestPrefixKey(candidate, sortedKeys) {
  for (const key of sortedKeys) {
    if (candidate === key) return key;
    if (candidate.startsWith(`${key}-`)) {
      const rest = candidate.slice(key.length + 1);
      if (VERSION_CONTINUATION_RE.test(rest) || DISTINCT_VARIANT_RE.test(rest)) return null;
      return key;
    }
  }
  return null;
}

function lookupTuple(models, key) {
  return Object.hasOwn(models, key) && isValidTuple(models[key]) ? models[key] : null;
}

/** Resolve per-1M-token USD rates from the local LiteLLM cache, falling back to family defaults on cache miss. */
export function modelRates(modelName, options = {}) {
  const raw = String(modelName ?? "").trim();
  if (!raw) return DEFAULT_RATES;

  const { models, sortedKeys } = getLookupIndex(options);
  if (models) {
    const candidates = buildLookupCandidates(raw);
    for (const c of candidates) {
      const hit = lookupTuple(models, c) ?? lookupTuple(models, `${c}-preview`) ?? lookupTuple(models, `${c}-latest`);
      if (hit) return tupleToRates(raw, hit);
    }
    for (const c of candidates) {
      const prefix = longestPrefixKey(c, sortedKeys);
      const hit = prefix ? lookupTuple(models, prefix) : null;
      if (hit) return tupleToRates(raw, hit);
    }
  }

  for (const [pattern, rates] of FALLBACK_RULES) {
    if (pattern.test(raw)) return rates;
  }
  return DEFAULT_RATES;
}

/** Calculate USD cost for a single call or aggregate usage record. */
export function calculateUsageCost(modelName, usage, options = {}) {
  if (!usage || typeof usage !== "object") return 0;
  const rates = modelRates(modelName, options);
  const input = safeTokens(usage.inputTokens);
  const output = safeTokens(usage.outputTokens);
  const cacheRead = safeTokens(usage.cacheReadTokens);
  const oneHourWrite = safeTokens(usage.oneHourCacheWriteTokens);
  const totalWrite = Math.max(safeTokens(usage.cacheWriteTokens), oneHourWrite);
  const fiveMinWrite = Math.max(0, totalWrite - oneHourWrite);

  return (
    (input * rates.in +
      output * rates.out +
      fiveMinWrite * rates.cacheWrite +
      oneHourWrite * rates.cacheWrite * ONE_HOUR_CACHE_MULTIPLIER +
      cacheRead * rates.cacheRead) /
    ONE_MILLION
  );
}
