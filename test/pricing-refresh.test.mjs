import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireCacheLock } from "../src/pricing-lock.mjs";
import { readPricingCache, refreshPricingCache } from "../src/pricing.mjs";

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
    rmSync(root, { recursive: true, force: true });
  }
}

const prices = (input, etag) => ({
  status: 200,
  ok: true,
  headers: new Headers(etag ? { etag } : {}),
  json: async () => ({ model: { input_cost_per_token: input / 1e6, output_cost_per_token: 1e-5 } }),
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
