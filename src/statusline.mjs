// Model (cyan) | Ctx (brightBlack) | Total (magenta) | Cost (green) | 5h left (yellow/red) | Weekly left (brightBlue)

import { calculateUsageCost, modelRates } from "./pricing.mjs";

export { modelRates };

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

function normalizeBucket(bucket) {
  if (!bucket || typeof bucket !== "object") return null;
  let remainingFraction = null;
  if (typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)) {
    remainingFraction = bucket.remaining_fraction;
  } else if (typeof bucket.used_percentage === "number" && Number.isFinite(bucket.used_percentage)) {
    remainingFraction = 1 - bucket.used_percentage / 100;
  } else if (typeof bucket.remaining_percentage === "number" && Number.isFinite(bucket.remaining_percentage)) {
    remainingFraction = bucket.remaining_percentage / 100;
  }
  if (remainingFraction === null) return null;

  let resetInSeconds = typeof bucket.reset_in_seconds === "number" ? bucket.reset_in_seconds : null;
  if (resetInSeconds === null && typeof bucket.resets_at === "number") {
    resetInSeconds = Math.max(0, Math.floor(bucket.resets_at - Date.now() / 1000));
  }
  return { remaining_fraction: remainingFraction, reset_in_seconds: resetInSeconds };
}

export function findQuotaBucket(quotas, preferredKeys, fallbackRe) {
  if (!quotas || typeof quotas !== "object") return null;
  const entries = Object.entries(quotas)
    .map(([k, v]) => [k, normalizeBucket(v)])
    .filter(([, v]) => v !== null);
  if (!entries.length) return null;
  for (const key of preferredKeys) {
    const hit = entries.find(([k]) => k.toLowerCase() === key);
    if (hit) return hit[1];
  }
  const hit = entries.find(([k]) => fallbackRe.test(k));
  return hit ? hit[1] : null;
}

const NON_SUBSCRIPTION_MODE_RE = /^(?:api(?:[-_]?key)?|metered|payg|pay[-_]?as[-_]?you[-_]?go|credits?|bedrock|vertex(?:[-_]?ai)?|foundry|azure|openrouter|none)$/i;
const METERED_ROUTE_RE = /(?:^|\/)(?:bedrock|vertex(?:[-_]?ai)?|foundry|azure|openrouter)(?:\/|$)|^arn:aws:bedrock:/i;
const isTruthyEnv = (v) => /^(?:1|true|yes)$/i.test(String(v ?? "").trim());
const isFalsyEnv = (v) => /^(?:0|false|no)$/i.test(String(v ?? "").trim());

/** Determine whether the current session is subscription-backed (as opposed to API key / metered cloud billing). */
export function isSubscriptionSession(data, options = {}) {
  if (typeof options.isSubscription === "boolean") return options.isSubscription;

  const env = options.env;
  if (env) {
    if (isTruthyEnv(env.AGENT_STATUSLINE_SUBSCRIPTION)) return true;
    if (isFalsyEnv(env.AGENT_STATUSLINE_SUBSCRIPTION)) return false;
  }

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

  const modelId = typeof data?.model === "string" ? data.model : data?.model?.id || data?.model?.display_name || "";
  const routeFields = [data?.api_provider, data?.route, modelId];
  if (routeFields.some((v) => typeof v === "string" && METERED_ROUTE_RE.test(v.trim()))) {
    return false;
  }

  if (env) {
    if (
      isTruthyEnv(env.CLAUDE_CODE_USE_BEDROCK) ||
      isTruthyEnv(env.CLAUDE_CODE_USE_VERTEX) ||
      isTruthyEnv(env.CLAUDE_CODE_USE_FOUNDRY) ||
      isTruthyEnv(env.GOOGLE_GENAI_USE_VERTEXAI)
    ) {
      return false;
    }
    const lowerModel = modelId.toLowerCase();
    if (/claude|opus|sonnet|haiku/.test(lowerModel) && env.ANTHROPIC_API_KEY) return false;
    if (/gemini/.test(lowerModel) && (env.GEMINI_API_KEY || env.GOOGLE_API_KEY)) return false;
    if (/codex|gpt|^o[134]/.test(lowerModel) && env.OPENAI_API_KEY) return false;
  }

  return true;
}

export function renderStatusline(data, options = {}) {
  if (!data || typeof data !== "object") return "";
  const noColor = Boolean(options.noColor);
  const parts = [];
  const modelName = typeof data.model === "string"
    ? data.model
    : data.model?.display_name || data.model?.id || null;
  const isGemini = /gemini/i.test(modelName ?? "");

  // 1. Model (cyan)
  if (modelName) parts.push(paint(ANSI.cyan, `Model: ${modelName}`, noColor));

  // 2. Context length (brightBlack)
  const cw = data.context_window;
  const cu = cw?.current_usage;
  let ctxTokens = null;
  if (cu && typeof cu === "object") {
    ctxTokens = (cu.input_tokens ?? 0) + (cu.cache_creation_input_tokens ?? 0) + (cu.cache_read_input_tokens ?? 0);
  } else if (typeof cw?.used_percentage === "number" && typeof cw?.context_window_size === "number" && cw.context_window_size > 0) {
    ctxTokens = Math.round((cw.context_window_size * cw.used_percentage) / 100);
  } else if (cw) {
    ctxTokens = 0;
  }
  if (ctxTokens !== null) parts.push(paint(ANSI.brightBlack, `Ctx: ${formatTokens(ctxTokens)}`, noColor));

  // 3. Total tokens (magenta)
  const totalIn = cw?.total_input_tokens ?? 0;
  const totalOut = cw?.total_output_tokens ?? 0;
  if (cw) parts.push(paint(ANSI.magenta, `Total: ${formatTokens(totalIn + totalOut)}`, noColor));

  // 4. Session + daily cost (green) — exact from CLI or local session DB, else token-based estimate
  const exactUsd = data.cost?.total_usd ?? data.cost?.total_cost_usd;
  const localSessionUsd = typeof options.sessionCostUsd === "number" && Number.isFinite(options.sessionCostUsd)
    ? options.sessionCostUsd
    : null;
  const fallbackUsd = cw
    ? calculateUsageCost(modelName, {
        inputTokens: totalIn,
        outputTokens: totalOut,
        cacheWriteTokens: cw.total_cache_creation_input_tokens ?? 0,
        cacheReadTokens: cw.total_cache_read_input_tokens ?? 0,
      })
    : null;
  const usd = typeof exactUsd === "number" && Number.isFinite(exactUsd) ? exactUsd : localSessionUsd ?? fallbackUsd;
  const rawTodayUsd = typeof options.todayCostUsd === "number" && Number.isFinite(options.todayCostUsd)
    ? options.todayCostUsd
    : null;
  const todayUsd = rawTodayUsd !== null && usd !== null ? Math.max(rawTodayUsd, usd) : rawTodayUsd;

  if (usd !== null && todayUsd !== null) {
    parts.push(paint(ANSI.green, `Cost: $${usd.toFixed(2)} ($${todayUsd.toFixed(2)} today)`, noColor));
  } else if (usd !== null) {
    parts.push(paint(ANSI.green, `Cost: $${usd.toFixed(2)}`, noColor));
  } else if (todayUsd !== null) {
    parts.push(paint(ANSI.green, `Cost: $${todayUsd.toFixed(2)} today`, noColor));
  }

  // 5-6. Quota remaining (subscription-backed sessions only)
  if (isSubscriptionSession(data, options)) {
    const quotas = data.quota ?? data.quotas ?? data.rate_limits;
    const fiveHour = findQuotaBucket(
      quotas,
      isGemini ? ["gemini-5h", "5h", "five_hour"] : ["3p-5h", "claude-5h", "five_hour", "5h"],
      /5h|five_hour/i,
    );
    if (fiveHour) {
      const remPct = clampPct(fiveHour.remaining_fraction * 100);
      const reset = formatDuration(fiveHour.reset_in_seconds);
      const color = remPct >= 20 ? ANSI.yellow : ANSI.red;
      parts.push(paint(color, `5h: ${remPct}% left${reset ? ` (resets in ${reset})` : ""}`, noColor));
    }

    const weekly = findQuotaBucket(
      quotas,
      isGemini ? ["gemini-weekly", "weekly", "seven_day"] : ["3p-weekly", "claude-weekly", "seven_day", "weekly"],
      /weekly|7d|seven_day/i,
    );
    if (weekly) {
      const remPct = clampPct(weekly.remaining_fraction * 100);
      parts.push(paint(ANSI.brightBlue, `Weekly: ${remPct}% left`, noColor));
    }
  }

  return parts.join(paint(ANSI.brightBlack, " | ", noColor));
}
