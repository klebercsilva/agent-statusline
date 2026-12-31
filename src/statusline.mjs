// Model (cyan) | Ctx (brightBlack) | Total (magenta) | Cost (green) | 5h & Weekly left (subscription) or Cache TTL (API cost)

import { calculateUsageCost } from "./pricing.mjs";

export const DEFAULT_CACHE_TTL_SECONDS = 300;
export const ONE_HOUR_CACHE_TTL_SECONDS = 3600;
const LOW_REMAINING_PCT = 20;
const TTL_UNIT_SECONDS = Object.freeze({ s: 1, m: 60, h: 3600 });
const TTL_STRING_RE = /^(\d+(?:\.\d+)?)\s*(?:(s)(?:ecs?|econds?)?|(m)(?:ins?|inutes?)?|(h)(?:rs?|ours?)?)?$/i;
const DISABLED_TTL_RE = /^(?:0|false|no|off|none)$/i;

export const ANSI = Object.freeze({
  reset: "\x1b[0m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  brightBlack: "\x1b[90m",
  brightBlue: "\x1b[94m",
});

const paint = (color, text, noColor) => (noColor ? text : `${color}${text}${ANSI.reset}`);
const clampPct = (v) => Math.round(Math.max(0, Math.min(100, v)));
const hasEnvValue = (v) => Boolean(String(v ?? "").trim());
export const isTruthyEnv = (v) => /^(?:1|true|yes)$/i.test(String(v ?? "").trim());
const isFalsyEnv = (v) => /^(?:0|false|no)$/i.test(String(v ?? "").trim());
export const nonNegativeNum = (v) => (Number.isFinite(v) && v >= 0 ? v : null);

/** The aggregate includes both tiers when present. Some transcripts supply only the breakdown. */
export function cacheWriteTokens(usage) {
  const oneHour = nonNegativeNum(usage?.cache_creation?.ephemeral_1h_input_tokens) ?? 0;
  const fiveMin = nonNegativeNum(usage?.cache_creation?.ephemeral_5m_input_tokens) ?? 0;
  return Math.max(nonNegativeNum(usage?.cache_creation_input_tokens) ?? 0, oneHour + fiveMin);
}

export function formatTokens(n) {
  if (!Number.isFinite(n) || n < 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const totalMins = Math.floor(seconds / 60);
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${String(mins).padStart(2, "0")}m`;
  return `${Math.max(1, mins)}m`;
}

/** Format remaining prompt-cache TTL countdown with second granularity below one hour. */
export function formatCacheDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const totalSecs = Math.ceil(seconds);
  if (totalSecs >= 3600) {
    const hours = Math.floor(totalSecs / 3600);
    const mins = Math.floor((totalSecs % 3600) / 60);
    return `${hours}h ${String(mins).padStart(2, "0")}m`;
  }
  if (totalSecs >= 60) {
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    return `${mins}m ${String(secs).padStart(2, "0")}s`;
  }
  return `${totalSecs}s`;
}

/** Parse a positive TTL value in seconds or duration syntax (e.g. `300`, `"5m"`, `"1h"`). */
export function parseTtlSeconds(value) {
  if (Number.isFinite(value)) return value > 0 ? Math.max(1, Math.round(value)) : null;
  if (typeof value !== "string") return null;
  const match = value.trim().match(TTL_STRING_RE);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = (match[2] || match[3] || match[4] || "s").toLowerCase();
  return Math.max(1, Math.round(amount * TTL_UNIT_SECONDS[unit]));
}

/** Return true when prompt-cache countdown display is explicitly disabled via environment configuration. */
export const isCacheTtlDisabled = (env) =>
  isTruthyEnv(env?.DISABLE_PROMPT_CACHING) || DISABLED_TTL_RE.test(String(env?.AGENT_STATUSLINE_CACHE_TTL ?? "").trim());

// Only a tier breakdown can override a known transcript TTL or Claude's one-hour setting.
function explicitCacheTierTtl(usage) {
  const cc = usage?.cache_creation;
  if (cc?.ephemeral_5m_input_tokens > 0) return DEFAULT_CACHE_TTL_SECONDS;
  if (cc?.ephemeral_1h_input_tokens > 0) return ONE_HOUR_CACHE_TTL_SECONDS;
  return null;
}

/** A new transcript write without a tier starts the default five-minute timer. */
export function resolveCacheTierTtl(usage) {
  return explicitCacheTierTtl(usage) ?? (usage?.cache_creation_input_tokens > 0 ? DEFAULT_CACHE_TTL_SECONDS : null);
}

function parseTimestampMs(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (Number.isFinite(value) && value > 0) return value > 1e12 ? value : value * 1000;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value.trim());
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

const parseEpochMs = (value) => (value instanceof Date ? nonNegativeNum(value.getTime()) : nonNegativeNum(value));

export function sessionStartDay(data, options, nowMs) {
  const durationMs = nonNegativeNum(data.cost?.total_duration_ms);
  const start = parseTimestampMs(data.session_started_at ?? data.session_start_time ?? data.session?.started_at)
    ?? parseEpochMs(options.sessionStartMs)
    ?? (durationMs === null ? null : nowMs - durationMs);
  if (start === null || start > nowMs) return "unknown";
  return start >= new Date(nowMs).setHours(0, 0, 0, 0) ? "today" : "earlier";
}

function extractModelId(data) {
  const model = data?.model;
  if (typeof model === "string") return model;
  if (model?.id && !/^MODEL_PLACEHOLDER_/i.test(model.id)) return model.id;
  return model?.display_name || model?.id || "";
}

const isClaudeModel = (modelId) => /claude|anthropic|opus|sonnet|haiku/i.test(modelId);

function resolveCacheTtlSeconds(data, options = {}) {
  const env = options.env;
  return (
    parseTtlSeconds(env?.AGENT_STATUSLINE_CACHE_TTL) ??
    parseTtlSeconds(data?.prompt_cache?.ttl_seconds) ??
    explicitCacheTierTtl(data?.context_window?.current_usage) ??
    parseTtlSeconds(options.cacheState?.ttlSeconds) ??
    (isClaudeModel(extractModelId(data)) && isTruthyEnv(env?.ENABLE_PROMPT_CACHING_1H) ? ONE_HOUR_CACHE_TTL_SECONDS : null) ??
    DEFAULT_CACHE_TTL_SECONDS
  );
}

/** Resolve prompt-cache TTL countdown status for non-subscription (API cost) sessions. */
export function resolveCacheTtlStatus(data, options = {}) {
  if (isCacheTtlDisabled(options.env)) return null;

  const nowMs = parseEpochMs(options.now) ?? Date.now();
  const ttlSeconds = resolveCacheTtlSeconds(data, options);
  const pc = data?.prompt_cache;

  let remainingSeconds = null;
  if (Number.isFinite(pc?.remaining_seconds)) {
    remainingSeconds = pc.remaining_seconds > 0 ? Math.ceil(pc.remaining_seconds) : 0;
  } else {
    const expiresAtMs = parseTimestampMs(pc?.expires_at);
    if (expiresAtMs !== null) {
      const remainingMs = expiresAtMs - nowMs;
      remainingSeconds = remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
    } else {
      const lastActivityMs = parseTimestampMs(pc?.last_activity_at) ?? parseEpochMs(options.cacheState?.lastActivityMs);
      if (lastActivityMs === null) return null;
      const elapsedMs = Math.max(0, nowMs - lastActivityMs);
      const remainingMs = ttlSeconds * 1000 - elapsedMs;
      remainingSeconds = remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
    }
  }

  return {
    ttlSeconds,
    remainingSeconds,
    remainingPct: clampPct((remainingSeconds / ttlSeconds) * 100),
    isCold: remainingSeconds <= 0,
  };
}

function resolveResetSeconds(bucket, nowMs) {
  if (Number.isFinite(bucket.reset_in_seconds)) return bucket.reset_in_seconds;
  const resetMs = parseTimestampMs(bucket.resets_at);
  return resetMs !== null ? Math.max(0, Math.floor((resetMs - nowMs) / 1000)) : null;
}

function normalizeBucket(bucket, nowMs) {
  if (!bucket || typeof bucket !== "object") return null;
  const remainingFraction = Number.isFinite(bucket.remaining_fraction)
    ? bucket.remaining_fraction
    : Number.isFinite(bucket.used_percentage)
      ? 1 - bucket.used_percentage / 100
      : Number.isFinite(bucket.remaining_percentage)
        ? bucket.remaining_percentage / 100
        : null;
  return remainingFraction !== null ? { remaining_fraction: remainingFraction, reset_in_seconds: resolveResetSeconds(bucket, nowMs) } : null;
}

export function findQuotaBucket(quotas, preferredKeys, fallbackRe, nowMs = Date.now()) {
  if (!quotas || typeof quotas !== "object") return null;
  const entries = Object.entries(quotas)
    .map(([k, v]) => [k, normalizeBucket(v, nowMs)])
    .filter(([, v]) => v !== null);
  if (!entries.length) return null;
  for (const key of preferredKeys) {
    const hit = entries.find(([k]) => k.toLowerCase() === key);
    if (hit) return hit[1];
  }
  const hit = entries.find(([k]) => fallbackRe.test(k));
  return hit ? hit[1] : null;
}

const NON_SUBSCRIPTION_MODE_RE =
  /^(?:api(?:[-_]?key)?|metered|payg|pay[-_]?as[-_]?you[-_]?go|credits?|bedrock|vertex(?:[-_]?ai)?|foundry|azure(?:[-_]?ai)?|openrouter|litellm(?:[-_]?proxy)?|omniroute|proxy|none)$/i;
const METERED_ROUTE_RE =
  /(?:^|[/:])(?:bedrock|vertex(?:[-_]?ai)?|foundry|azure(?:[-_]?ai)?|openrouter|litellm(?:[-_]?proxy)?|omniroute)(?:[/:]|$)|^arn:aws:bedrock:|^(?:(?:us|eu|apac|au|ca|jp|global)\.)?anthropic\./i;
const ANTHROPIC_HOST_RE = /^(?:api\.)?anthropic\.com$/i;
const OPENAI_HOST_RE = /^(?:api\.)?openai\.com$/i;
const GEMINI_HOST_RE = /^(?:generativelanguage\.)?googleapis\.com$/i;

function isCustomBaseUrl(rawUrl, officialHostRe) {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) return false;
  try {
    return !officialHostRe.test(new URL(trimmed).hostname);
  } catch {
    return true;
  }
}

/** Determine whether the current session is subscription-backed (as opposed to API key, LiteLLM proxy, or metered cloud billing). */
export function isSubscriptionSession(data, options = {}) {
  if (typeof options.isSubscription === "boolean") return options.isSubscription;

  const env = options.env;
  if (env) {
    if (isTruthyEnv(env.AGENT_STATUSLINE_SUBSCRIPTION)) return true;
    if (isFalsyEnv(env.AGENT_STATUSLINE_SUBSCRIPTION)) return false;
  }

  if (data?.is_subscription === true || data?.subscription === true) return true;
  if (data?.is_subscription === false || data?.subscription === false) return false;

  const modeFields = [
    data?.billing_mode,
    data?.billing?.mode,
    data?.auth_mode,
    data?.auth?.mode,
    data?.subscription_type,
    data?.plan,
  ];
  if (modeFields.some((v) => typeof v === "string" && NON_SUBSCRIPTION_MODE_RE.test(v.trim()))) {
    return false;
  }

  const modelId = extractModelId(data);
  const routeFields = [
    data?.api_provider,
    data?.model_provider,
    data?.provider,
    data?.route,
    typeof data?.model === "string" ? data.model : data?.model?.id,
    data?.model?.display_name,
  ];
  if (routeFields.some((v) => typeof v === "string" && METERED_ROUTE_RE.test(v.trim()))) {
    return false;
  }

  if (env) {
    if (hasEnvValue(env.LITELLM_API_KEY) || hasEnvValue(env.LITELLM_BASE_URL)) return false;

    const lowerModel = modelId.toLowerCase();
    const isClaude = isClaudeModel(lowerModel);
    const isGemini = /gemini/.test(lowerModel);
    const isOpenAI = /codex|gpt|(?:^|\/)o[134](?:\b|-)/.test(lowerModel);
    const isOther = !isClaude && !isGemini && !isOpenAI;

    if (isClaude && (
      isTruthyEnv(env.CLAUDE_CODE_USE_BEDROCK) ||
      isTruthyEnv(env.CLAUDE_CODE_USE_VERTEX) ||
      isTruthyEnv(env.CLAUDE_CODE_USE_FOUNDRY)
    )) return false;
    if (isGemini && isTruthyEnv(env.GOOGLE_GENAI_USE_VERTEXAI)) return false;

    if (isClaude || isOther) {
      if (hasEnvValue(env.ANTHROPIC_API_KEY) || hasEnvValue(env.ANTHROPIC_AUTH_TOKEN) || isCustomBaseUrl(env.ANTHROPIC_BASE_URL, ANTHROPIC_HOST_RE)) {
        return false;
      }
    }
    if (isGemini) {
      if (hasEnvValue(env.GEMINI_API_KEY) || hasEnvValue(env.GOOGLE_API_KEY) || isCustomBaseUrl(env.GOOGLE_GEMINI_BASE_URL, GEMINI_HOST_RE)) {
        return false;
      }
    }
    if (isOpenAI || isOther) {
      if (hasEnvValue(env.OPENAI_API_KEY) || isCustomBaseUrl(env.OPENAI_BASE_URL, OPENAI_HOST_RE)) {
        return false;
      }
    }
  }

  return true;
}

export function resolveSessionCost(data, options = {}) {
  const usd = nonNegativeNum(data.cost?.total_usd ?? data.cost?.total_cost_usd) ?? nonNegativeNum(options.sessionCostUsd);
  const cw = data.context_window;
  if (usd !== null || !cw) return usd;
  return calculateUsageCost(extractModelId(data), {
    inputTokens: cw.total_input_tokens ?? 0,
    outputTokens: cw.total_output_tokens ?? 0,
    cacheWriteTokens: cw.total_cache_creation_input_tokens ?? 0,
    cacheReadTokens: cw.total_cache_read_input_tokens ?? 0,
  }, options);
}

export function renderStatusline(data, options = {}) {
  if (!data || typeof data !== "object") return "";
  const noColor = Boolean(options.noColor);
  const nowMs = parseEpochMs(options.now) ?? Date.now();
  const parts = [];
  const rawModelId = data.model?.id;
  const modelName = typeof data.model === "string" ? data.model : data.model?.display_name || rawModelId || null;
  const isGemini = /gemini/i.test(extractModelId(data)) || /gemini/i.test(modelName);

  if (modelName) parts.push(paint(ANSI.cyan, `Model: ${modelName}`, noColor));

  const cw = data.context_window;
  const cu = cw?.current_usage;
  let ctxTokens = null;
  if (cu && typeof cu === "object") {
    ctxTokens = (cu.input_tokens ?? 0) + cacheWriteTokens(cu) + (cu.cache_read_input_tokens ?? 0);
  } else if (Number.isFinite(cw?.used_percentage) && Number.isFinite(cw?.context_window_size) && cw.context_window_size > 0) {
    ctxTokens = Math.round((cw.context_window_size * cw.used_percentage) / 100);
  } else if (cw) {
    ctxTokens = 0;
  }
  if (ctxTokens !== null) parts.push(paint(ANSI.brightBlack, `Ctx: ${formatTokens(ctxTokens)}`, noColor));

  const totalIn = cw?.total_input_tokens ?? 0;
  const totalOut = cw?.total_output_tokens ?? 0;
  if (cw) parts.push(paint(ANSI.magenta, `Total: ${formatTokens(totalIn + totalOut)}`, noColor));

  const usd = resolveSessionCost(data, options);
  let todayUsd = nonNegativeNum(options.todayCostUsd);
  // The live session can be ahead of the logs. Never carry yesterday's spend into today.
  if (todayUsd !== null && usd !== null && todayUsd < usd && sessionStartDay(data, options, nowMs) === "today") {
    todayUsd = usd;
  }

  if (usd !== null && todayUsd !== null) {
    parts.push(paint(ANSI.green, `Cost: $${usd.toFixed(2)} ($${todayUsd.toFixed(2)} today)`, noColor));
  } else if (usd !== null) {
    parts.push(paint(ANSI.green, `Cost: $${usd.toFixed(2)}`, noColor));
  } else if (todayUsd !== null) {
    parts.push(paint(ANSI.green, `Cost: $${todayUsd.toFixed(2)} today`, noColor));
  }

  if (isSubscriptionSession(data, options)) {
    const quotas = data.quota ?? data.quotas ?? data.rate_limits;
    const fiveHour = findQuotaBucket(
      quotas,
      isGemini ? ["gemini-5h", "5h", "five_hour"] : ["3p-5h", "claude-5h", "five_hour", "5h"],
      /5h|five_hour/i,
      nowMs,
    );
    if (fiveHour) {
      const remPct = clampPct(fiveHour.remaining_fraction * 100);
      const reset = formatDuration(fiveHour.reset_in_seconds);
      const color = remPct >= LOW_REMAINING_PCT ? ANSI.yellow : ANSI.red;
      parts.push(paint(color, `5h: ${remPct}% left${reset ? ` (resets in ${reset})` : ""}`, noColor));
    }

    const weekly = findQuotaBucket(
      quotas,
      isGemini ? ["gemini-weekly", "weekly", "seven_day"] : ["3p-weekly", "claude-weekly", "seven_day", "weekly"],
      /weekly|7d|seven_day/i,
      nowMs,
    );
    if (weekly) {
      const remPct = clampPct(weekly.remaining_fraction * 100);
      parts.push(paint(ANSI.brightBlue, `Weekly: ${remPct}% left`, noColor));
    }
  } else {
    const cache = resolveCacheTtlStatus(data, options);
    if (cache) {
      const remaining = formatCacheDuration(cache.remainingSeconds);
      const color = !cache.isCold && cache.remainingSeconds / cache.ttlSeconds >= LOW_REMAINING_PCT / 100 ? ANSI.yellow : ANSI.red;
      parts.push(paint(color, remaining ? `Cache: ${remaining} left` : "Cache: cold", noColor));
    }
  }

  return parts.join(paint(ANSI.brightBlack, " | ", noColor));
}
