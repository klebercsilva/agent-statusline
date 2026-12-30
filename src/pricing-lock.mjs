import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const STALE_MS = 60_000;
const WAIT_MS = 2_000;

function release(dir, owner) {
  try {
    // A replacement lock has a different marker. Never remove its contents.
    if (owner) unlinkSync(join(dir, owner));
    rmdirSync(dir);
  } catch {
    // Missing or replaced locks must not turn a completed write into a failure.
  }
}

function recoverAbandonedLock(dir) {
  const entries = readdirSync(dir);
  if (entries.length === 0) {
    // An old empty lock, or a process that died between unlink and rmdir.
    release(dir);
    return;
  }
  const [owner] = entries;
  const match = /^(\d+)-[a-f0-9]{24}$/.exec(owner);
  if (entries.length !== 1 || !match) return;
  try {
    // A suspended process can outlive the stale threshold. Only reclaim a dead owner.
    process.kill(Number(match[1]), 0);
  } catch (err) {
    if (err.code === "ESRCH") release(dir, owner);
  }
}

/** Publish a nonempty directory atomically. Competing renames cannot replace a live owner. */
export async function acquireCacheLock(cachePath) {
  mkdirSync(dirname(cachePath), { recursive: true });
  const dir = `${cachePath}.lock`;
  const owner = `${process.pid}-${randomBytes(12).toString("hex")}`;
  const staging = `${dir}.${owner}`;
  const deadline = performance.now() + WAIT_MS;
  mkdirSync(staging, { mode: 0o700 });
  let marker;
  try {
    writeFileSync(join(staging, owner), "", { flag: "wx" });
    marker = owner;
    for (let backoff = 8; ; backoff = Math.min(100, backoff * 2)) {
      const lock = statSync(dir, { throwIfNoEntry: false });
      if (!lock) {
        try {
          renameSync(staging, dir);
          return () => release(dir, owner);
        } catch (err) {
          if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes(err.code)) throw err;
        }
      } else if (Date.now() - lock.mtimeMs > STALE_MS) {
        try {
          recoverAbandonedLock(dir);
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
      }

      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error("Timed out waiting for the pricing cache lock");
      await delay(Math.min(remaining, backoff * (0.5 + Math.random() / 2)));
    }
  } catch (err) {
    release(staging, marker);
    throw err;
  }
}
