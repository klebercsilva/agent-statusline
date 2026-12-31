import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { calculateUsageCost } from "./pricing.mjs";
import { shareDailyCosts, sumDailyCosts } from "./daily-spend.mjs";
import { cacheWriteTokens, nonNegativeNum, resolveCacheTierTtl, resolveSessionCost, sessionStartDay } from "./statusline.mjs";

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

function extractAntigravityTimestampMs(chatFields, rootFields, getStepMap) {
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
  return null;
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

/** Return the session start and the cost and latest generation within the requested bounds. */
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
    let stepMap;
    const getStepMap = () => (stepMap === undefined ? (stepMap = loadAntigravityStepMap(db)) : stepMap);
    const seenIds = new Set();
    let totalUsd = 0;
    let lastActivityMs = null;
    let sessionStartMs = null;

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
        const recordedMs = extractAntigravityTimestampMs(chatFields, rootFields, getStepMap);
        // File modification time can estimate recent activity, but can't date the start.
        if (recordedMs !== null) sessionStartMs = Math.min(sessionStartMs ?? recordedMs, recordedMs);
        const tsMs = recordedMs ?? fallbackMs;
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

    return { costUsd: totalUsd, lastActivityMs, sessionStartMs };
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

function existingFile(path) {
  try {
    const stat = statSync(path);
    return stat.isFile() ? { path, stat } : null;
  } catch {
    return null;
  }
}

function* matchingFiles(dir, matchName) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* matchingFiles(path, matchName);
    } else if (entry.isFile() && matchName(entry.name)) {
      const file = existingFile(path);
      if (file) yield file;
    }
  }
}

function readJsonl(filePath) {
  try {
    return { filePath, lines: readFileSync(filePath, "utf8").split("\n") };
  } catch {
    return null;
  }
}

function jsonlSessionStartMs(transcript) {
  // Include the first user turn or session metadata, even before any usage is logged.
  for (const line of transcript?.lines ?? []) {
    if (!line.includes('"timestamp"')) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const startedAt = entry?.type === "session_meta" ? entry.payload?.timestamp : null;
    const tsMs = Date.parse(startedAt ?? entry?.timestamp ?? "");
    if (Number.isFinite(tsMs)) return tsMs;
  }
  return null;
}

function dailyTranscript({ path, stat }, active) {
  // The agent may have appended to or replaced its log since cache detection.
  const previous = active?.stat;
  if (active?.transcript && stat.ino === previous.ino && stat.size === previous.size &&
      stat.mtimeMs === previous.mtimeMs && stat.ctimeMs === previous.ctimeMs && resolve(path) === resolve(active.path)) {
    return active.transcript;
  }
  return readJsonl(path);
}

function jsonlCacheState(transcript, ...parsers) {
  if (!transcript) return null;
  for (const parse of parsers) {
    const result = parse(transcript, null, new Set(), { includeCost: false });
    if (result?.lastActivityMs != null) {
      return { lastActivityMs: result.lastActivityMs, ttlSeconds: result.ttlSeconds };
    }
  }
  return null;
}

function claudeAssistantEntries(lines) {
  // Deduplicate streaming chunks per message.id within the file (last chunk carries final usage).
  const byMsgId = new Map();

  for (const line of lines) {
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

  return byMsgId.values();
}

const hasClaudeUsageTokens = (u) =>
  (u.input_tokens ?? 0) > 0 ||
  (u.output_tokens ?? 0) > 0 ||
  (u.cache_creation_input_tokens ?? 0) > 0 ||
  (u.cache_read_input_tokens ?? 0) > 0 ||
  (u.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0 ||
  (u.cache_creation?.ephemeral_5m_input_tokens ?? 0) > 0;

function parseClaudeJsonl(transcript, bounds, seenMsgIds, options) {
  if (!transcript) return null;
  const { filePath, lines } = transcript;
  const needCost = options.includeCost !== false;
  let costUsd = 0;
  let hasCacheActivity = false;
  let lastActivityMs = null;
  let lastTierTsMs = -Infinity;
  let ttlSeconds = null;

  for (const entry of claudeAssistantEntries(lines)) {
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
  parseClaudeJsonl(readJsonl(filePath), bounds, seenMsgIds, pricingOptions)?.costUsd ?? 0;

/** Extract the latest prompt-cache activity timestamp and TTL tier from a Claude Code `.jsonl` transcript. */
export function parseClaudeJsonlCacheState(filePath) {
  return jsonlCacheState(readJsonl(filePath), parseClaudeJsonl);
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

const CODEX_COUNTERS = ["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens"];
const hasCodexUsageTokens = (usage) => CODEX_COUNTERS.some((key) => (usage?.[key] ?? 0) > 0);

function codexEventUsage(info, previous) {
  const total = info.total_token_usage;
  const cumulative = Number.isFinite(total?.total_tokens) ? total.total_tokens : null;
  if (cumulative !== null && cumulative === previous.total_tokens) return null;

  const usage = info.last_token_usage || {};
  if (total) {
    for (const key of CODEX_COUNTERS) {
      if (!info.last_token_usage) usage[key] = Math.max(0, (total[key] ?? 0) - (previous[key] ?? 0));
      if (total[key] != null) previous[key] = total[key];
    }
    if (cumulative !== null) previous.total_tokens = cumulative;
  }
  return { usage, cumulative };
}

function parseCodexJsonl(transcript, bounds, seenKeys, options) {
  if (!transcript) return null;
  const { filePath, lines } = transcript;
  const needCost = options.includeCost !== false;
  const sessionKey = basename(filePath, ".jsonl");
  const previous = { total_tokens: -1 };
  let sessionModel = "codex";
  const events = { costUsd: 0, lastActivityMs: null, hasUsage: false };
  let records = null;

  function addUsage(summary, key, tsMs, model, usage) {
    if (key) {
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
    }
    summary.hasUsage = true;
    if (tsMs !== null) summary.lastActivityMs = Math.max(summary.lastActivityMs ?? tsMs, tsMs);
    if (needCost) summary.costUsd += normalizeCodexCost(model ?? sessionModel, usage, options);
  }

  for (const line of lines) {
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

    const { payload } = entry;
    if (entry.type === "token_usage_record" && hasCodexUsageTokens(payload?.usage)) {
      if (!inRange) continue;
      // Even a duplicate in-range record supersedes token_count events.
      records ??= { costUsd: 0, lastActivityMs: null, hasUsage: false };
      const key = payload.response_id ? `codex:${payload.response_id}` : null;
      addUsage(records, key, tsMs, payload.model, payload.usage);
    } else if (!records && entry.type === "event_msg" && payload?.type === "token_count" && payload.info) {
      // Advance the cumulative baseline before filtering by day, but only deduplicate in-range events.
      const event = codexEventUsage(payload.info, previous);
      if (!inRange || !event || !hasCodexUsageTokens(event.usage)) continue;
      const key = event.cumulative !== null ? `codex:${sessionKey}:${event.cumulative}` : null;
      addUsage(events, key, tsMs, payload.model, event.usage);
    }
  }

  const summary = records ?? events;
  if (summary.hasUsage && summary.lastActivityMs === null && !bounds) {
    try {
      summary.lastActivityMs = statSync(filePath).mtimeMs;
    } catch {
      return null;
    }
  }

  return { costUsd: summary.costUsd, lastActivityMs: summary.lastActivityMs, ttlSeconds: null };
}

/** Parse a Codex rollout `.jsonl` file and return USD cost within `bounds`. */
export const parseCodexJsonlCost = (filePath, bounds = null, seenKeys = new Set(), pricingOptions = {}) =>
  parseCodexJsonl(readJsonl(filePath), bounds, seenKeys, pricingOptions)?.costUsd ?? 0;

/** Extract the latest prompt-cache activity timestamp from a Codex rollout `.jsonl` file. */
export function parseCodexJsonlCacheState(filePath) {
  return jsonlCacheState(readJsonl(filePath), parseCodexJsonl);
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
    if (existingFile(dbPath)) return dbPath;
  }
  return null;
}

function findNewestMatchingFile(dirs, matchName) {
  let newest = null;
  for (const dir of dirs ?? []) {
    for (const file of matchingFiles(dir, matchName)) {
      if (!newest || file.stat.mtimeMs > newest.stat.mtimeMs) newest = file;
    }
  }
  return newest;
}

function resolveAntigravitySessionDb(data, rawTranscript, options) {
  if (rawTranscript.endsWith(".db")) return existingFile(rawTranscript)?.path ?? null;
  // A JSONL path rules out guessing by session_id, but an explicit conversation_id still identifies the DB.
  if (rawTranscript && !data?.conversation_id) return null;
  return findAntigravityDbPath(data?.conversation_id ?? data?.session_id, options);
}

function findSessionJsonl(data, rawTranscript, options) {
  if (rawTranscript) {
    const file = rawTranscript.endsWith(".db") ? null : existingFile(rawTranscript);
    return file ? { ...file, parsers: [parseClaudeJsonl, parseCodexJsonl] } : null;
  }

  const safeId = sanitizeSessionId(data?.session_id);
  if (!safeId) return null;
  const roots = options.roots ?? defaultRoots(options.homeDir, options.env);

  const claudeFile = findNewestMatchingFile(roots.claude, (name) => name === `${safeId}.jsonl`);
  if (claudeFile) return { ...claudeFile, parsers: [parseClaudeJsonl] };

  const codexFile = findNewestMatchingFile(
    roots.codex,
    (name) => name === `${safeId}.jsonl` || name.endsWith(`-${safeId}.jsonl`),
  );
  return codexFile ? { ...codexFile, parsers: [parseCodexJsonl] } : null;
}

/** Look up exact session cost (including cache reads) for an Antigravity conversation `.db`. */
export function getAntigravitySessionCost(conversationId, options = {}) {
  const dbPath = findAntigravityDbPath(conversationId, options);
  return dbPath ? parseAntigravityDbCost(dbPath, null, options) : null;
}

/** Resolve prompt-cache activity timestamp and TTL tier from the active session's local transcript or DB. */
export function resolveSessionCacheState(data, options = {}) {
  return resolveLocalSessionData(data, { ...options, includeCosts: false, includeCacheState: true }).cacheState;
}

/** Aggregate today's total USD cost across Antigravity, Claude Code, and Codex. */
export function getTodayTotalCost(options = {}) {
  return sumDailyCosts(dailyCosts(options, null));
}

// Rollout filenames include a timestamp before the session ID. Keep the same key
// before the log exists, after it appears and when it moves to archived_sessions.
function costKey(path) {
  return basename(path).replace(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-/, "");
}

function dailyCosts(options, active) {
  const bounds = getLocalDayBounds(options.now ?? new Date());
  const roots = options.roots ?? defaultRoots(options.homeDir, options.env);
  const costs = new Map();
  function add(path, usd) {
    const key = costKey(path);
    costs.set(key, (costs.get(key) ?? 0) + usd);
  }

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
      if (cost !== null) add(dbPath, cost);
    }
  }

  for (const [dirs, parse] of [[roots.claude, parseClaudeJsonl], [roots.codex, parseCodexJsonl]]) {
    const seen = new Set();
    for (const dir of dirs ?? []) {
      for (const file of matchingFiles(dir, (name) => name.endsWith(".jsonl"))) {
        if (file.stat.mtimeMs >= bounds.start) {
          add(file.path, parse(dailyTranscript(file, active), bounds, seen, options)?.costUsd ?? 0);
        }
      }
    }
  }

  return costs;
}

/** Resolve local costs and/or active session prompt-cache state, reusing a single Antigravity DB read when possible. */
export function resolveLocalSessionData(data, options = {}) {
  const includeCosts = options.includeCosts !== false;
  const includeCacheState = Boolean(options.includeCacheState);
  const needSessionCost = includeCosts && nonNegativeNum(data?.cost?.total_usd ?? data?.cost?.total_cost_usd) === null;

  let sessionCostUsd = null;
  let sessionStartMs = null;
  let cacheState = null;
  let active = null;
  let sessionKey = null;

  if (includeCosts || includeCacheState) {
    const rawTranscript = typeof data?.transcript_path === "string" ? data.transcript_path.trim() : "";
    const dbPath = resolveAntigravitySessionDb(data, rawTranscript, options);
    if (dbPath) {
      sessionKey = costKey(dbPath);
      const parsed = parseAntigravityDb(dbPath, null, {
        ...options,
        includeCost: needSessionCost,
        includeTimestamps: true,
      });
      sessionStartMs = parsed?.sessionStartMs ?? null;
      if (needSessionCost) sessionCostUsd = parsed?.costUsd ?? null;
      if (includeCacheState && parsed?.lastActivityMs != null) {
        cacheState = { lastActivityMs: parsed.lastActivityMs, ttlSeconds: null };
      }
    } else {
      active = findSessionJsonl(data, rawTranscript, options);
      const id = sanitizeSessionId(data?.conversation_id ?? data?.session_id);
      const path = active?.path || rawTranscript;
      if (path) sessionKey = costKey(path);
      else if (id) sessionKey = id + (data.conversation_id ? ".db" : ".jsonl");
      if (active) {
        active.transcript = readJsonl(active.path);
        if (includeCosts) sessionStartMs = jsonlSessionStartMs(active.transcript);
        if (includeCacheState) cacheState = jsonlCacheState(active.transcript, ...active.parsers);
      }
    }
  }

  if (!includeCosts) return { sessionCostUsd, todayCostUsd: null, cacheState };
  const costs = dailyCosts(options, active);
  return { sessionCostUsd, todayCostUsd: sumDailyCosts(costs), cacheState, sessionStartMs, sessionKey, costs };
}

/** Reconcile live session costs with the same day's logs across CLI processes. */
export async function resolveSharedSessionData(data, options = {}) {
  const now = Number(options.now ?? Date.now());
  const local = resolveLocalSessionData(data, { ...options, now });
  if (!local.costs) return local;

  const { costs, sessionKey } = local;
  const { start } = getLocalDayBounds(now);
  const day = sessionStartDay(data, local, now);
  const liveUsd = sessionKey && day === "today"
    ? resolveSessionCost(data, { ...options, sessionCostUsd: local.sessionCostUsd })
    : null;
  if (liveUsd !== null) local.sessionCostUsd = liveUsd;
  local.todayCostUsd = await shareDailyCosts(costs, {
    start, sessionKey, liveUsd, overnight: day === "earlier",
  }, options);
  return local;
}
