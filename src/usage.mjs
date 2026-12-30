import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { calculateUsageCost } from "./pricing.mjs";
import { cacheWriteTokens, nonNegativeNum, resolveCacheTierTtl } from "./statusline.mjs";

const require = createRequire(import.meta.url);
const textDecoder = new TextDecoder("utf-8", { fatal: false });

const PLACEHOLDER_MODELS = Object.freeze({
  MODEL_PLACEHOLDER_M16: "gemini-3.1-pro-high",
  MODEL_PLACEHOLDER_M37: "gemini-3.1-pro-high",
  MODEL_PLACEHOLDER_M36: "gemini-3.1-pro-low",
  MODEL_PLACEHOLDER_M84: "gemini-3.5-flash-high",
  MODEL_PLACEHOLDER_M18: "gemini-3-flash",
  MODEL_PLACEHOLDER_M318: "gemini-3.8-flash-high",
  MODEL_PLACEHOLDER_M319: "gemini-3.8-flash-medium",
  MODEL_PLACEHOLDER_M320: "gemini-3.8-flash-low",
  MODEL_PLACEHOLDER_M35: "claude-sonnet-4-6",
  MODEL_PLACEHOLDER_M26: "claude-opus-4-6-thinking",
});

const isPlaceholderModel = (s) => /^MODEL_PLACEHOLDER_/i.test(s ?? "");

let cachedDatabaseSync;

function loadDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    cachedDatabaseSync = require("node:sqlite").DatabaseSync ?? null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

/** Local start/end epoch ms for the calendar day containing `now`. */
export function getLocalDayBounds(value = new Date()) {
  const now = value instanceof Date ? value : new Date(value);
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  return { start, end };
}

const isWithinBounds = (tsMs, bounds) => !bounds || (tsMs >= bounds.start && tsMs < bounds.end);

function readVarint(data, start) {
  let value = 0n;
  let shift = 0n;
  let offset = start;
  while (offset < data.length) {
    const byte = BigInt(data[offset++]);
    value |= (byte & 0x7fn) << shift;
    if ((byte & 0x80n) === 0n) return { value, offset };
    shift += 7n;
    if (shift > 70n) return null;
  }
  return null;
}

function parseProtoFields(data) {
  const fields = [];
  let offset = 0;
  while (offset < data.length) {
    const key = readVarint(data, offset);
    if (!key) break;
    offset = key.offset;
    const number = Number(key.value >> 3n);
    const wireType = Number(key.value & 0x7n);
    if (!Number.isSafeInteger(number) || number <= 0) break;

    if (wireType === 0) {
      const v = readVarint(data, offset);
      if (!v) break;
      fields.push({ number, wireType, value: v.value });
      offset = v.offset;
    } else if (wireType === 1) {
      if (offset + 8 > data.length) break;
      fields.push({ number, wireType, bytes: data.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wireType === 2) {
      const len = readVarint(data, offset);
      if (!len) break;
      offset = len.offset;
      const byteLen = Number(len.value);
      if (!Number.isSafeInteger(byteLen) || byteLen < 0 || offset + byteLen > data.length) break;
      fields.push({ number, wireType, bytes: data.subarray(offset, offset + byteLen) });
      offset += byteLen;
    } else if (wireType === 5) {
      if (offset + 4 > data.length) break;
      fields.push({ number, wireType, bytes: data.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      break;
    }
  }
  return fields;
}

const firstField = (fields, num) => fields.find((f) => f.number === num);

function fieldText(field) {
  if (!field?.bytes?.length) return undefined;
  const text = textDecoder.decode(field.bytes);
  return text && !/[\u0000-\u0008\u000E-\u001F\u007F\uFFFD]/.test(text) ? text : undefined;
}

function fieldPositiveInt(field) {
  if (field?.value === undefined) return 0;
  const n = Number(field.value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function decodePackedVarints(bytes) {
  const out = [];
  let offset = 0;
  while (offset < bytes.length) {
    const v = readVarint(bytes, offset);
    if (!v) break;
    out.push(Number(v.value));
    offset = v.offset;
  }
  return out;
}

function fieldTimestampMs(field) {
  if (!field) return null;
  const text = fieldText(field);
  if (text) {
    const parsed = Date.parse(text);
    if (!Number.isNaN(parsed)) return parsed;
  }
  if (field.bytes) {
    const tsFields = parseProtoFields(field.bytes);
    const secs = firstField(tsFields, 1)?.value;
    if (secs !== undefined) {
      const nanos = firstField(tsFields, 2)?.value ?? 0n;
      const ms = Number(secs) * 1000 + Math.floor(Number(nanos) / 1e6);
      if (Number.isSafeInteger(ms) && ms > 0) return ms;
    }
  }
  if (field.value !== undefined) {
    const raw = Number(field.value);
    const ms = raw < 1e12 ? raw * 1000 : raw;
    if (Number.isSafeInteger(ms) && ms > 0) return ms;
  }
  return null;
}

const toBytes = (val) => (typeof val === "string" ? Buffer.from(val, "utf8") : val instanceof Uint8Array ? val : new Uint8Array());

function extractAntigravityModel(chatFields) {
  let modelEnum;
  for (const field of chatFields) {
    if (field.number !== 20 || !field.bytes) continue;
    const kv = parseProtoFields(field.bytes);
    if (fieldText(firstField(kv, 1)) === "model_enum") {
      modelEnum = fieldText(firstField(kv, 2));
      break;
    }
  }
  const directModel = fieldText(firstField(chatFields, 19));
  const displayName = fieldText(firstField(chatFields, 21));

  if (directModel && !isPlaceholderModel(directModel)) return directModel;
  if (displayName && !isPlaceholderModel(displayName)) return displayName;
  if (modelEnum && !isPlaceholderModel(modelEnum)) return modelEnum;

  const placeholder = directModel ?? modelEnum ?? displayName;
  if (placeholder && Object.hasOwn(PLACEHOLDER_MODELS, placeholder)) {
    return PLACEHOLDER_MODELS[placeholder];
  }
  return placeholder ?? "";
}

function extractAntigravityTimestampMs(chatFields, rootFields, getStepMap, fallbackMs) {
  const startMeta = firstField(chatFields, 9)?.bytes;
  if (startMeta) {
    const ts = fieldTimestampMs(firstField(parseProtoFields(startMeta), 4));
    if (ts !== null) return ts;
  }
  // Repeated protobuf integers may be packed (wire type 2) or individual varints.
  const stepIndices = rootFields.filter((f) => f.number === 2).flatMap((field) => {
    if (field.wireType === 0) return [Number(field.value)];
    return field.wireType === 2 ? decodePackedVarints(field.bytes) : [];
  });
  const stepMap = stepIndices.length > 0 ? getStepMap() : null;
  if (stepMap) {
    const meta = stepMap.get(stepIndices[0]);
    if (meta) {
      const ts = fieldTimestampMs(firstField(parseProtoFields(toBytes(meta)), 1));
      if (ts !== null) return ts;
    }
  }
  return fallbackMs;
}

function dbLatestMtimeMs(dbPath) {
  let latest = statSync(dbPath).mtimeMs;
  try {
    latest = Math.max(latest, statSync(`${dbPath}-wal`).mtimeMs);
  } catch {
    // No WAL sidecar present.
  }
  return latest;
}

function loadAntigravityStepMap(db) {
  try {
    return new Map(db.prepare("SELECT idx, metadata FROM steps ORDER BY idx").all().map((r) => [r.idx, r.metadata]));
  } catch {
    return null;
  }
}

/** Parse an Antigravity `.db` file and return USD cost and latest generation timestamp (filtered by `bounds` when provided). */
export function parseAntigravityDb(dbPath, bounds = null, options = {}) {
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync) return null;

  const needTimestamps = Boolean(bounds) || options.includeTimestamps !== false;
  const needCost = options.includeCost !== false;
  let db;
  try {
    const fallbackMs = needTimestamps ? dbLatestMtimeMs(dbPath) : null;
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx").all();
    if (!rows.length) return { costUsd: 0, lastActivityMs: null };

    let stepMap;
    const getStepMap = () => (stepMap === undefined ? (stepMap = loadAntigravityStepMap(db)) : stepMap);
    const seenIds = new Set();
    let totalUsd = 0;
    let lastActivityMs = null;

    for (const row of rows) {
      const rootFields = parseProtoFields(toBytes(row.data));
      const chatBytes = firstField(rootFields, 1)?.bytes;
      if (!chatBytes) continue;
      const chatFields = parseProtoFields(chatBytes);
      const usageBytes = firstField(chatFields, 4)?.bytes;
      if (!usageBytes) continue;
      const usageFields = parseProtoFields(usageBytes);

      const inputTokens = fieldPositiveInt(firstField(usageFields, 2));
      const totalOutputTokens = fieldPositiveInt(firstField(usageFields, 3)) ||
        (fieldPositiveInt(firstField(usageFields, 9)) + fieldPositiveInt(firstField(usageFields, 10)));
      const cacheWriteTokens = fieldPositiveInt(firstField(usageFields, 4));
      const cacheReadTokens = fieldPositiveInt(firstField(usageFields, 5));
      if (!inputTokens && !totalOutputTokens && !cacheWriteTokens && !cacheReadTokens) continue;

      const respId = fieldText(firstField(usageFields, 11)) || String(row.idx);
      if (seenIds.has(respId)) continue;
      seenIds.add(respId);

      if (needTimestamps) {
        const tsMs = extractAntigravityTimestampMs(chatFields, rootFields, getStepMap, fallbackMs);
        if (bounds && !isWithinBounds(tsMs, bounds)) continue;
        if (tsMs !== null) lastActivityMs = lastActivityMs === null ? tsMs : Math.max(lastActivityMs, tsMs);
      }

      if (needCost) {
        const model = extractAntigravityModel(chatFields);
        totalUsd += calculateUsageCost(model, {
          inputTokens,
          outputTokens: totalOutputTokens,
          cacheWriteTokens,
          cacheReadTokens,
        }, options);
      }
    }

    return { costUsd: totalUsd, lastActivityMs };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors on transient SQLite lock states.
    }
  }
}

/** Parse an Antigravity `.db` file and return USD cost (filtered by `bounds` when provided). */
export const parseAntigravityDbCost = (dbPath, bounds = null, pricingOptions = {}) =>
  parseAntigravityDb(dbPath, bounds, { ...pricingOptions, includeTimestamps: Boolean(bounds) })?.costUsd ?? null;

function collectJsonlFilesModifiedSince(dir, minMtimeMs, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsonlFilesModifiedSince(full, minMtimeMs, out);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      try {
        if (statSync(full).mtimeMs >= minMtimeMs) out.push(full);
      } catch {
        continue;
      }
    }
  }
  return out;
}

function readClaudeAssistantEntries(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  // Deduplicate streaming chunks per message.id within the file (last chunk carries final usage).
  const byMsgId = new Map();

  for (const line of raw.split("\n")) {
    if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type !== "assistant" || !entry?.message?.usage) continue;
    const model = entry.message.model;
    if (!model || model === "<synthetic>") continue;

    // Reinsert the final chunk in file order. Unkeyed entries are always unique.
    const key = entry.message.id || entry;
    byMsgId.delete(key);
    byMsgId.set(key, entry);
  }

  return [...byMsgId.values()];
}

const hasClaudeUsageTokens = (u) =>
  (u.input_tokens ?? 0) > 0 ||
  (u.output_tokens ?? 0) > 0 ||
  (u.cache_creation_input_tokens ?? 0) > 0 ||
  (u.cache_read_input_tokens ?? 0) > 0 ||
  (u.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0 ||
  (u.cache_creation?.ephemeral_5m_input_tokens ?? 0) > 0;

function parseClaudeJsonl(filePath, bounds = null, seenMsgIds = new Set(), options = {}) {
  const entries = readClaudeAssistantEntries(filePath);
  if (!entries) return null;

  const needCost = options.includeCost !== false;
  let costUsd = 0;
  let hasCacheActivity = false;
  let lastActivityMs = null;
  let lastTierTsMs = -Infinity;
  let ttlSeconds = null;

  for (const entry of entries) {
    const u = entry.message.usage;
    if (!hasClaudeUsageTokens(u)) continue;

    const msgId = entry.message.id;
    if (msgId) {
      if (seenMsgIds.has(msgId)) continue;
      seenMsgIds.add(msgId);
    }

    const parsedTs = Date.parse(entry.timestamp ?? "");
    const tsMs = Number.isNaN(parsedTs) ? null : parsedTs;
    if (bounds && (tsMs === null || !isWithinBounds(tsMs, bounds))) continue;

    const writes = cacheWriteTokens(u);
    if (needCost) {
      costUsd += calculateUsageCost(entry.message.model, {
        inputTokens: u.input_tokens ?? 0,
        outputTokens: u.output_tokens ?? 0,
        cacheWriteTokens: writes,
        oneHourCacheWriteTokens: u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
        cacheReadTokens: u.cache_read_input_tokens ?? 0,
      }, options);
    }

    // Explicit misses still cost money. Keep the activity estimate for logs without cache counters.
    const hasWriteReport = u.cache_creation_input_tokens === 0 || u.cache_creation != null;
    if (hasWriteReport && writes === 0 && !(u.cache_read_input_tokens > 0)) continue;
    hasCacheActivity = true;
    if (tsMs !== null) lastActivityMs = lastActivityMs === null ? tsMs : Math.max(lastActivityMs, tsMs);
    const tierTtl = resolveCacheTierTtl(u);
    const orderKey = tsMs ?? lastTierTsMs;
    if (tierTtl !== null && orderKey >= lastTierTsMs) {
      lastTierTsMs = orderKey;
      ttlSeconds = tierTtl;
    }
  }

  if (hasCacheActivity && lastActivityMs === null && !bounds) {
    try {
      lastActivityMs = statSync(filePath).mtimeMs;
    } catch {
      return null;
    }
  }

  return { costUsd, lastActivityMs, ttlSeconds };
}

/** Parse a Claude Code `.jsonl` transcript and return USD cost within `bounds`. */
export const parseClaudeJsonlCost = (filePath, bounds = null, seenMsgIds = new Set(), pricingOptions = {}) =>
  parseClaudeJsonl(filePath, bounds, seenMsgIds, pricingOptions)?.costUsd ?? 0;

/** Extract the latest prompt-cache activity timestamp and TTL tier from a Claude Code `.jsonl` transcript. */
export function parseClaudeJsonlCacheState(filePath) {
  const parsed = parseClaudeJsonl(filePath, null, new Set(), { includeCost: false });
  return parsed?.lastActivityMs != null ? { lastActivityMs: parsed.lastActivityMs, ttlSeconds: parsed.ttlSeconds } : null;
}

function normalizeCodexCost(model, usage, pricingOptions = {}) {
  const rawInput = Math.max(0, usage.input_tokens ?? 0);
  const cached = Math.max(0, usage.cached_input_tokens ?? 0);
  const rawCacheWrite = Math.max(0, usage.cache_write_input_tokens ?? 0);
  const uncached = Math.max(0, rawInput - cached);
  const cacheWrite = Math.min(rawCacheWrite, uncached);
  const billedInput = uncached - cacheWrite;
  return calculateUsageCost(model, {
    inputTokens: billedInput,
    outputTokens: Math.max(0, usage.output_tokens ?? 0),
    cacheWriteTokens: cacheWrite,
    cacheReadTokens: cached,
  }, pricingOptions);
}

const hasCodexUsageTokens = (u) =>
  (u?.input_tokens ?? 0) > 0 ||
  (u?.cached_input_tokens ?? 0) > 0 ||
  (u?.cache_write_input_tokens ?? 0) > 0 ||
  (u?.output_tokens ?? 0) > 0;

function parseCodexJsonl(filePath, bounds = null, seenKeys = new Set(), options = {}) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  const needCost = options.includeCost !== false;
  let sessionModel = "codex";
  let hasTokenUsageRecord = false;
  let prevTotal = { input: 0, cached: 0, cacheWrite: 0, output: 0, total: -1 };
  let recordUsd = 0;
  let eventUsd = 0;
  let hasRecordUsage = false;
  let hasEventUsage = false;
  let recordLastMs = null;
  let eventLastMs = null;
  const sessionKey = basename(filePath, ".jsonl");

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    if (
      (!needCost || (!line.includes("turn_context") && !line.includes("session_meta"))) &&
      !line.includes("token_count") &&
      !line.includes("token_usage_record")
    ) {
      continue;
    }
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    if (needCost && typeof entry.payload?.model === "string") {
      // Blank model IDs on metadata and usage events inherit the last known model.
      entry.payload.model = entry.payload.model.trim() || undefined;
      if (entry.type === "turn_context" || entry.type === "session_meta") {
        sessionModel = entry.payload.model ?? sessionModel;
        continue;
      }
    }

    const parsedTs = Date.parse(entry.timestamp ?? "");
    const tsMs = Number.isNaN(parsedTs) ? null : parsedTs;
    const inRange = !bounds || (tsMs !== null && isWithinBounds(tsMs, bounds));

    if (entry.type === "token_usage_record" && hasCodexUsageTokens(entry.payload?.usage)) {
      // Records take precedence over token_count only within the requested window.
      if (!inRange) continue;
      hasTokenUsageRecord = true;
      const respId = entry.payload.response_id;
      const dedupKey = respId ? `codex:${respId}` : null;
      if (dedupKey) {
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);
      }
      hasRecordUsage = true;
      if (tsMs !== null) recordLastMs = recordLastMs === null ? tsMs : Math.max(recordLastMs, tsMs);
      if (needCost) recordUsd += normalizeCodexCost(entry.payload.model ?? sessionModel, entry.payload.usage, options);
      continue;
    }

    if (entry.type === "event_msg" && entry.payload?.type === "token_count" && !hasTokenUsageRecord) {
      const info = entry.payload.info;
      if (!info) continue;
      const total = info.total_token_usage;
      const cumulative = Number.isFinite(total?.total_tokens) ? total.total_tokens : null;
      if (cumulative !== null && cumulative === prevTotal.total) continue;

      const last = info.last_token_usage;
      const usage = last
        ? {
            input_tokens: last.input_tokens ?? 0,
            cached_input_tokens: last.cached_input_tokens ?? 0,
            cache_write_input_tokens: last.cache_write_input_tokens ?? 0,
            output_tokens: last.output_tokens ?? 0,
          }
        : total
          ? {
              input_tokens: Math.max(0, (total.input_tokens ?? 0) - prevTotal.input),
              cached_input_tokens: Math.max(0, (total.cached_input_tokens ?? 0) - prevTotal.cached),
              cache_write_input_tokens: Math.max(0, (total.cache_write_input_tokens ?? 0) - prevTotal.cacheWrite),
              output_tokens: Math.max(0, (total.output_tokens ?? 0) - prevTotal.output),
            }
          : null;

      if (total) {
        prevTotal = {
          input: total.input_tokens ?? prevTotal.input,
          cached: total.cached_input_tokens ?? prevTotal.cached,
          cacheWrite: total.cache_write_input_tokens ?? prevTotal.cacheWrite,
          output: total.output_tokens ?? prevTotal.output,
          total: cumulative ?? prevTotal.total,
        };
      }
      // Keep the pre-window cumulative baseline, but don't consume other days' dedup keys.
      if (!inRange || !hasCodexUsageTokens(usage)) continue;

      const dedupKey = cumulative !== null ? `codex:${sessionKey}:${cumulative}` : null;
      if (dedupKey) {
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);
      }
      hasEventUsage = true;
      if (tsMs !== null) eventLastMs = eventLastMs === null ? tsMs : Math.max(eventLastMs, tsMs);
      if (needCost) eventUsd += normalizeCodexCost(entry.payload.model ?? sessionModel, usage, options);
    }
  }

  const hasAnyUsage = hasTokenUsageRecord ? hasRecordUsage : hasEventUsage;
  let lastActivityMs = hasTokenUsageRecord ? recordLastMs : eventLastMs;
  if (hasAnyUsage && lastActivityMs === null && !bounds) {
    try {
      lastActivityMs = statSync(filePath).mtimeMs;
    } catch {
      return null;
    }
  }

  return {
    costUsd: hasTokenUsageRecord ? recordUsd : eventUsd,
    lastActivityMs: hasAnyUsage ? lastActivityMs : null,
    ttlSeconds: null,
  };
}

/** Parse a Codex rollout `.jsonl` file and return USD cost within `bounds`. */
export const parseCodexJsonlCost = (filePath, bounds = null, seenKeys = new Set(), pricingOptions = {}) =>
  parseCodexJsonl(filePath, bounds, seenKeys, pricingOptions)?.costUsd ?? 0;

/** Extract the latest prompt-cache activity timestamp from a Codex rollout `.jsonl` file. */
export function parseCodexJsonlCacheState(filePath) {
  const parsed = parseCodexJsonl(filePath, null, new Set(), { includeCost: false });
  return parsed?.lastActivityMs != null ? { lastActivityMs: parsed.lastActivityMs, ttlSeconds: null } : null;
}

function defaultRoots(homeDir, env = process.env) {
  const home = homeDir || homedir();
  const claudeDir = (homeDir ? null : env?.CLAUDE_CONFIG_DIR?.trim()) || join(home, ".claude");
  const codexDir = (homeDir ? null : env?.CODEX_HOME?.trim()) || join(home, ".codex");
  return {
    antigravity: [
      join(home, ".gemini", "antigravity-cli", "conversations"),
      join(home, ".gemini", "antigravity", "conversations"),
      join(home, ".gemini", "antigravity-ide", "conversations"),
    ],
    claude: [join(claudeDir, "projects")],
    codex: [join(codexDir, "sessions"), join(codexDir, "archived_sessions")],
  };
}

function sanitizeSessionId(sessionId) {
  if (!sessionId || typeof sessionId !== "string") return null;
  const safeId = basename(sessionId.trim());
  return safeId && safeId !== "." && safeId !== ".." ? safeId : null;
}

function findAntigravityDbPath(conversationId, options = {}) {
  const safeId = sanitizeSessionId(conversationId);
  if (!safeId) return null;
  const roots = options.roots?.antigravity ?? defaultRoots(options.homeDir, options.env).antigravity;

  for (const dir of roots) {
    const dbPath = join(dir, `${safeId}.db`);
    try {
      if (statSync(dbPath).isFile()) return dbPath;
    } catch {
      continue;
    }
  }
  return null;
}

function findNewestMatchingFile(dirs, matchName) {
  let bestPath = null;
  let bestMtime = -Infinity;

  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && matchName(entry.name)) {
        try {
          const mtime = statSync(full).mtimeMs;
          if (mtime > bestMtime) {
            bestMtime = mtime;
            bestPath = full;
          }
        } catch {
          continue;
        }
      }
    }
  };

  for (const dir of dirs ?? []) walk(dir);
  return bestPath;
}

function resolveExistingFile(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return null;
  const trimmed = filePath.trim();
  try {
    return statSync(trimmed).isFile() ? trimmed : null;
  } catch {
    return null;
  }
}

function resolveAntigravitySessionDb(data, options = {}) {
  const rawTranscript = typeof data?.transcript_path === "string" ? data.transcript_path.trim() : "";
  if (rawTranscript.endsWith(".db")) return resolveExistingFile(rawTranscript);
  // A JSONL path rules out guessing by session_id, but an explicit conversation_id still identifies the DB.
  if (rawTranscript && !data?.conversation_id) return null;
  return findAntigravityDbPath(data?.conversation_id ?? data?.session_id, options);
}

function resolveJsonlSessionCacheState(data, options = {}) {
  const rawTranscript = typeof data?.transcript_path === "string" ? data.transcript_path.trim() : "";
  if (rawTranscript) {
    const existing = !rawTranscript.endsWith(".db") ? resolveExistingFile(rawTranscript) : null;
    return existing ? (parseClaudeJsonlCacheState(existing) ?? parseCodexJsonlCacheState(existing)) : null;
  }

  const safeId = sanitizeSessionId(data?.session_id);
  if (!safeId) return null;
  const roots = options.roots ?? defaultRoots(options.homeDir, options.env);

  const claudeFile = findNewestMatchingFile(roots.claude, (name) => name === `${safeId}.jsonl`);
  if (claudeFile) return parseClaudeJsonlCacheState(claudeFile);

  const codexFile = findNewestMatchingFile(
    roots.codex,
    (name) => name === `${safeId}.jsonl` || name.endsWith(`-${safeId}.jsonl`),
  );
  return codexFile ? parseCodexJsonlCacheState(codexFile) : null;
}

/** Look up exact session cost (including cache reads) for an Antigravity conversation `.db`. */
export function getAntigravitySessionCost(conversationId, options = {}) {
  const dbPath = findAntigravityDbPath(conversationId, options);
  return dbPath ? parseAntigravityDbCost(dbPath, null, options) : null;
}

/** Resolve prompt-cache activity timestamp and TTL tier from the active session's local transcript or DB. */
export function resolveSessionCacheState(data, options = {}) {
  const dbPath = resolveAntigravitySessionDb(data, options);
  if (dbPath) {
    const parsed = parseAntigravityDb(dbPath, null, { ...options, includeCost: false, includeTimestamps: true });
    return parsed?.lastActivityMs != null ? { lastActivityMs: parsed.lastActivityMs, ttlSeconds: null } : null;
  }
  return resolveJsonlSessionCacheState(data, options);
}

/** Aggregate today's total USD cost across Antigravity, Claude Code, and Codex. */
export function getTodayTotalCost(options = {}) {
  const bounds = getLocalDayBounds(options.now ?? new Date());
  const roots = options.roots ?? defaultRoots(options.homeDir, options.env);
  let totalUsd = 0;
  let foundAnySource = false;

  for (const dir of roots.antigravity ?? []) {
    let files;
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".db")) continue;
      const dbPath = join(dir, file);
      try {
        if (dbLatestMtimeMs(dbPath) < bounds.start) continue;
      } catch {
        continue;
      }
      const cost = parseAntigravityDbCost(dbPath, bounds, options);
      if (cost !== null) {
        foundAnySource = true;
        totalUsd += cost;
      }
    }
  }

  const seenClaudeIds = new Set();
  for (const dir of roots.claude ?? []) {
    for (const file of collectJsonlFilesModifiedSince(dir, bounds.start)) {
      foundAnySource = true;
      totalUsd += parseClaudeJsonlCost(file, bounds, seenClaudeIds, options);
    }
  }

  const seenCodexKeys = new Set();
  for (const dir of roots.codex ?? []) {
    for (const file of collectJsonlFilesModifiedSince(dir, bounds.start)) {
      foundAnySource = true;
      totalUsd += parseCodexJsonlCost(file, bounds, seenCodexKeys, options);
    }
  }

  return foundAnySource ? totalUsd : null;
}

/** Resolve local costs and/or active session prompt-cache state, reusing a single Antigravity DB read when possible. */
export function resolveLocalSessionData(data, options = {}) {
  const includeCosts = options.includeCosts !== false;
  const includeCacheState = Boolean(options.includeCacheState);
  const needSessionCost = includeCosts && nonNegativeNum(data?.cost?.total_usd ?? data?.cost?.total_cost_usd) === null;

  let sessionCostUsd = null;
  let cacheState = null;

  if (needSessionCost || includeCacheState) {
    const dbPath = resolveAntigravitySessionDb(data, options);
    if (dbPath) {
      const parsed = parseAntigravityDb(dbPath, null, {
        ...options,
        includeCost: needSessionCost,
        includeTimestamps: includeCacheState,
      });
      if (needSessionCost) sessionCostUsd = parsed?.costUsd ?? null;
      if (includeCacheState && parsed?.lastActivityMs != null) {
        cacheState = { lastActivityMs: parsed.lastActivityMs, ttlSeconds: null };
      }
    } else if (includeCacheState) {
      cacheState = resolveJsonlSessionCacheState(data, options);
    }
  }

  const todayCostUsd = includeCosts ? getTodayTotalCost(options) : null;
  return { sessionCostUsd, todayCostUsd, cacheState };
}
