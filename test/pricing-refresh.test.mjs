import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireCacheLock } from "../src/pricing-lock.mjs";
import { clearMemoizedCache, modelRates, readPricingCache, refreshPricingCache } from "../src/pricing.mjs";

async function withCache(run) {
  const root = mkdtempSync(join(tmpdir(), "pricing-refresh-"));
  const cachePath = join(root, "prices.json");
  try {
    await run({
      cachePath,
      lock: `${cachePath}.lock`,
      read: () => readPricingCache({ cachePath }),
      refresh: (now, fetch) => refreshPricingCache({ cachePath, now, fetch }),
    });
  } finally {
    clearMemoizedCache();
    rmSync(root, { recursive: true, force: true });
  }
}

const prices = (input, etag) => ({
  status: 200,
  ok: true,
  headers: new Headers(etag ? { etag } : {}),
  json: async () => ({ model: { input_cost_per_token: input / 1e6, output_cost_per_token: 1e-5 } }),
});

test("overlapping refreshes keep newer prices when an older fetch fails or returns stale data", async () => {
  await withCache(async ({ read, refresh }) => {
    const response = (price) => prices(price, `"v${price}"`);

    const startPending = (now) => {
      let finish;
      const pending = new Promise((resolve) => {
        finish = resolve;
      });
      return { result: refresh(now, () => pending), finish };
    };

    for (const [i, lateResponse] of [{ status: 503 }, { status: 304 }, response(1)].entries()) {
      const older = startPending(2 * i + 1);
      const newer = await refresh(2 * i + 2, () => response(10 + i));
      assert.equal(newer.status, "updated");
      const saved = read();
      older.finish(lateResponse);
      await older.result;
      assert.deepEqual(read(), saved);
    }

    // A newer failure only advances the cooldown. The pending success is still useful.
    const pending = startPending(7);
    await refresh(8, () => ({ status: 503 }));
    pending.finish(response(20));
    assert.equal((await pending.result).status, "updated");
    const cache = read();
    assert.equal(cache.checkedAt, 8);
    assert.equal(cache.validatedAt, 7);
    assert.equal(cache.updatedAt, 7);
    assert.equal(cache.models.model[0], 20);
  });
});

test("refreshPricingCache handles offline failure cooldowns, ETag 304, and rate updates", async () => {
  await withCache(async ({ cachePath, read, refresh }) => {
    clearMemoizedCache();
    let seenIfNoneMatch = null;
    const rawV1 = {
      "gemini/gemini-4-neon": { mode: "chat", input_cost_per_token: 3e-6, output_cost_per_token: 15e-6, cache_read_input_token_cost: 1.5e-7 },
      "text-embedding-3-small": { mode: "embedding", input_cost_per_token: 2e-8, output_cost_per_token: 0 },
    };

    // Initial offline failure records checkedAt cooldown stub without breaking fallback pricing
    const r0 = await refresh(500, async () => {
      throw new Error("offline");
    });
    assert.deepEqual(r0, { status: "error", count: 0 });
    assert.deepEqual(read(), { etag: null, checkedAt: 500, updatedAt: null, models: {} });
    assert.deepEqual(modelRates("Gemini 4 Carbon (High)", { cachePath }), { in: 4, out: 20, cacheWrite: 4, cacheRead: 0.2 });

    // First successful fetch populates stripped cache
    const r1 = await refresh(1000, async (_url, init) => {
      seenIfNoneMatch = init?.headers?.["If-None-Match"] ?? null;
      return { ok: true, status: 200, headers: new Headers({ etag: '"etag-1"' }), json: async () => rawV1 };
    });
    assert.equal(seenIfNoneMatch, null);
    assert.deepEqual(r1, { status: "updated", count: 1 });
    assert.deepEqual(read(), {
      etag: '"etag-1"',
      checkedAt: 1000,
      validatedAt: 1000,
      updatedAt: 1000,
      models: { "gemini-4-neon": [3, 15, null, 0.15] },
    });

    // Subsequent check returns 304 Not Modified
    const r2 = await refresh(2000, async (_url, init) => {
      seenIfNoneMatch = init?.headers?.["If-None-Match"] ?? null;
      return { ok: false, status: 304, headers: new Headers() };
    });
    assert.equal(seenIfNoneMatch, '"etag-1"');
    assert.deepEqual(r2, { status: "unchanged", count: 1 });
    assert.equal(read().checkedAt, 2000);
    assert.equal(read().updatedAt, 1000);

    // New ETag with only non-chat metadata changes does not bump updatedAt
    const r3 = await refresh(3000, async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ etag: '"etag-2"' }),
      json: async () => ({ ...rawV1, "new-embed": { mode: "embedding", input_cost_per_token: 1e-7, output_cost_per_token: 0 } }),
    }));
    assert.deepEqual(r3, { status: "unchanged", count: 1 });
    assert.equal(read().updatedAt, 1000);

    // Transient HTTP 503 preserves cached models/etag while advancing checkedAt cooldown
    const rErr = await refresh(3500, async () => ({ ok: false, status: 503, headers: new Headers() }));
    assert.deepEqual(rErr, { status: "error", code: 503, count: 0 });
    assert.deepEqual(read(), {
      etag: '"etag-2"',
      checkedAt: 3500,
      validatedAt: 3000,
      updatedAt: 1000,
      models: { "gemini-4-neon": [3, 15, null, 0.15] },
    });

    // Actual chat model price change updates cache and updatedAt
    const r4 = await refresh(4000, async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ etag: '"etag-3"' }),
      json: async () => ({
        "gemini/gemini-4-neon": { mode: "chat", input_cost_per_token: 2.5e-6, output_cost_per_token: 12.5e-6, cache_read_input_token_cost: 1.25e-7 },
      }),
    }));
    assert.deepEqual(r4, { status: "updated", count: 1 });
    assert.equal(read().updatedAt, 4000);
    assert.deepEqual(modelRates("Gemini 4 Neon (High)", { cachePath }), { in: 2.5, out: 12.5, cacheWrite: 2.5, cacheRead: 0.125 });
  });
});

test("unchanged 200 and 304 confirmations supersede older pending price changes", async () => {
  for (const confirmation of [prices(6, '"v2"'), { status: 304 }]) {
    await withCache(async ({ refresh, read }) => {
      await refresh(700, () => prices(6, '"v1"'));
      let finish;
      const pending = new Promise((resolve) => {
        finish = resolve;
      });
      const older = refresh(800, () => pending);
      assert.equal((await refresh(900, () => confirmation)).status, "unchanged");
      const confirmed = read();
      assert.equal(confirmed.validatedAt, 900);
      assert.equal(confirmed.updatedAt, 700);
      finish(prices(2, '"stale"'));
      assert.equal((await older).status, "unchanged");
      assert.deepEqual(read(), confirmed);
    });
  }
});

test("a 304 for a lost snapshot retries once without holding the lock or sending an ETag", async () => {
  for (const damage of [null, "{bad json", '{"models":{}}', '{"etag":"v1","models":{"model":"bad"}}']) {
    await withCache(async ({ cachePath, lock, refresh, read }) => {
      await refresh(1, () => prices(6, '"v1"'));
      let calls = 0;
      const result = await refresh(2, (_url, { headers }) => {
        calls++;
        if (calls === 1) {
          assert.equal(headers["If-None-Match"], '"v1"');
          if (damage === null) rmSync(cachePath);
          else writeFileSync(cachePath, damage);
          return { status: 304 };
        }
        assert.equal(headers["If-None-Match"], undefined);
        assert.equal(existsSync(lock), false);
        return prices(7, '"v2"');
      });
      assert.deepEqual(result, { status: "updated", count: 1 });
      assert.equal(calls, 2);
      assert.equal(read().models.model[0], 7);
    });
  }
});

test("a second 304 without local rates reports failure and stops retrying", async () => {
  await withCache(async ({ cachePath, refresh }) => {
    await refresh(1, () => prices(6, '"v1"'));
    let calls = 0;
    const result = await refresh(2, () => {
      if (++calls === 1) rmSync(cachePath);
      return { status: 304 };
    });
    assert.equal(calls, 2);
    assert.deepEqual(result, { status: "error", code: 304, count: 0 });
  });
});

test("a missing ETag preserves the previous validator only for identical rates", async () => {
  await withCache(async ({ refresh, read }) => {
    await refresh(1, () => prices(6, '"v1"'));
    await refresh(2, () => prices(6));
    assert.equal(read().etag, '"v1"');
    await refresh(3, () => prices(7));
    assert.equal(read().etag, null);
  });
});

test("delayed release cannot remove a replacement lock or fail on a missing lock", async () => {
  await withCache(async ({ cachePath, lock }) => {
    const release = await acquireCacheLock(cachePath);
    renameSync(lock, lock + ".moved");
    const replacement = await acquireCacheLock(cachePath);
    const markers = readdirSync(lock);
    release();
    assert.deepEqual(readdirSync(lock), markers);
    rmSync(lock, { recursive: true });
    assert.doesNotThrow(replacement);
  });
});

test("a live owner retains an aged lock while another writer waits beyond 200 ms", async () => {
  await withCache(async ({ cachePath, lock, refresh, read }) => {
    const release = await acquireCacheLock(cachePath);
    utimesSync(lock, 1, 1);
    const pending = refresh(1, () => prices(6));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const before = read();
    release();
    assert.equal((await pending).status, "updated");
    assert.equal(before, null);
    assert.equal(read().models.model[0], 6);
  });
});

test("contenders recover a dead owner without removing each other's locks", async () => {
  await withCache(async ({ cachePath, lock }) => {
    const pid = execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }).trim();
    mkdirSync(lock);
    writeFileSync(join(lock, pid + "-" + "a".repeat(24)), "");
    utimesSync(lock, 1, 1);
    let active = 0;
    let peak = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
      const release = await acquireCacheLock(cachePath);
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      release();
    }));
    assert.equal(peak, 1);
    assert.equal(existsSync(lock), false);
  });
});
