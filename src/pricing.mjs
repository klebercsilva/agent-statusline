// Model pricing (USD per 1M tokens) aligned with LiteLLM / CodeBurn rates.
// Each entry provides { in, out, cacheWrite, cacheRead }.

const MODEL_PRICING_RULES = Object.freeze([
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

  // Claude 5.5
  [/opus[- ]?5[-.]5|5[-.]5[- ]?opus/i, Object.freeze({ in: 4.0, out: 20.0, cacheWrite: 5.0, cacheRead: 0.2 })],
  [/sonnet[- ]?5[-.]5|5[-.]5[- ]?sonnet/i, Object.freeze({ in: 2.0, out: 10.0, cacheWrite: 2.5, cacheRead: 0.1 })],
  [/haiku[- ]?5[-.]5|5[-.]5[- ]?haiku/i, Object.freeze({ in: 0.1, out: 0.5, cacheWrite: 0.125, cacheRead: 0.01 })],

  // Claude 4.x / default Claude families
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
  [/\b(flash|lite|mini)\b/i, Object.freeze({ in: 0.3, out: 2.5, cacheWrite: 0.3, cacheRead: 0.03 })],
  [/codex|gpt|^o[134]/i, Object.freeze({ in: 2.5, out: 10.0, cacheWrite: 2.5, cacheRead: 0.25 })],
]);

const DEFAULT_RATES = Object.freeze({ in: 2.0, out: 12.0, cacheWrite: 2.0, cacheRead: 0.2 });
const ONE_HOUR_CACHE_MULTIPLIER = 1.6;
const ONE_MILLION = 1_000_000;

const safeTokens = (n) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);

/** Resolve per-1M-token USD rates for a model id or display name. */
export function modelRates(modelName) {
  const m = String(modelName ?? "").trim();
  if (!m) return DEFAULT_RATES;
  for (const [pattern, rates] of MODEL_PRICING_RULES) {
    if (pattern.test(m)) return rates;
  }
  return DEFAULT_RATES;
}

/** Calculate USD cost for a single call or aggregate usage record. */
export function calculateUsageCost(modelName, usage) {
  if (!usage || typeof usage !== "object") return 0;
  const rates = modelRates(modelName);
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
