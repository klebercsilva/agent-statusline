import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { acquireCacheLock } from "./pricing-lock.mjs";
import { getPricingCachePath, writeJsonAtomic } from "./pricing.mjs";

// Keep paths, agent identifiers and conversation contents out of the shared file.
const fingerprint = (key) => createHash("sha256").update(key).digest("hex");

function readDay(path, start) {
  let record;
  try {
    record = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT" && !(err instanceof SyntaxError)) throw err;
  }
  // A refresh begun before midnight must not replace the next day's record.
  if (record?.start > start) return null;
  const sessions = new Map();
  if (record?.start === start && record.sessions && typeof record.sessions === "object") {
    for (const [id, entry] of Object.entries(record.sessions)) {
      if (/^[a-f0-9]{64}$/.test(id) && Number.isFinite(entry?.logged) && entry.logged >= 0 &&
          Number.isFinite(entry.live) && entry.live >= 0) {
        sessions.set(id, entry);
      }
    }
  }
  return sessions;
}

export function sumDailyCosts(costs) {
  if (!costs.size) return null;
  let total = 0;
  for (const usd of costs.values()) total += usd;
  return total;
}

/** Merge a snapshot taken outside the lock, preserving concurrent and earlier contributions. */
export async function shareDailyCosts(costs, { start, sessionKey, liveUsd, overnight }, options) {
  const path = join(dirname(getPricingCachePath(options)), "daily-spend.json");
  const snapshot = new Map();
  for (const [key, usd] of costs) snapshot.set(fingerprint(key), usd);
  const active = sessionKey && fingerprint(sessionKey);
  if (active && liveUsd !== null && !snapshot.has(active)) snapshot.set(active, 0);

  let release;
  let sessions;
  try {
    release = await acquireCacheLock(path);
  } catch {
    // Atomic replacement makes the last complete snapshot safe to read without the lock.
  }
  try {
    try {
      sessions = readDay(path, start);
    } catch {
      // Leave unreadable records untouched and fall back to the local scan.
    }
    const persist = release && sessions;
    sessions ??= new Map();
    let changed = false;
    for (const [id, usd] of snapshot) {
      const previous = sessions.get(id);
      const logged = Math.max(previous?.logged ?? 0, usd);
      let live = previous?.live ?? 0;
      // A later transcript can reveal an overnight start. Discard only the lifetime estimate.
      if (id === active) live = overnight ? 0 : Math.max(live, liveUsd ?? 0);
      if (!previous || previous.logged !== logged || previous.live !== live) {
        sessions.set(id, { logged, live });
        changed = true;
      }
    }
    if (changed && persist) {
      try {
        writeJsonAtomic(path, { start, sessions: Object.fromEntries(sessions) });
      } catch {
        // Keep the merged total for this render if the write failed.
      }
    }
    if (!sessions.size) return null;
    let total = 0;
    for (const { logged, live } of sessions.values()) total += Math.max(logged, live);
    return total;
  } finally {
    release?.();
  }
}
