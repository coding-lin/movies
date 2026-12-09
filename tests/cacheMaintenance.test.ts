import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sweepCacheDir } from "../src/server/cacheMaintenance";

const HOUR = 60 * 60 * 1000;

async function tmpdir(label: string): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), `movies-${label}-`));
}

async function write(file: string, bytes: number, ageMs: number, now: number) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, Buffer.alloc(bytes, 7));
  const when = new Date(now - ageMs);
  await fsp.utimes(file, when, when);
}

test("sweepCacheDir drops abandoned temp files but keeps a fresh one", async () => {
  const dir = await tmpdir("sweep-tmp");
  const now = Date.now();
  const stale = path.join(dir, "abc.tmp-123-456.jpg");
  const fresh = path.join(dir, "def.tmp-123-789.jpg");
  const keep = path.join(dir, "real.jpg");
  try {
    await write(stale, 100, 3 * HOUR, now);
    await write(fresh, 100, 10 * 1000, now);
    await write(keep, 100, 3 * HOUR, now);

    const result = await sweepCacheDir(dir, 1024 * 1024, now);
    assert.equal(result.removed, 1);
    assert.equal(result.removedTemp, 1);
    assert.equal(await exists(stale), false, "abandoned tmp should be gone");
    assert.equal(await exists(fresh), true, "a tmp from a live job must survive");
    assert.equal(await exists(keep), true, "a real cache entry must survive");
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("sweepCacheDir evicts the oldest entries until it fits the budget", async () => {
  const dir = await tmpdir("sweep-budget");
  const now = Date.now();
  const oldest = path.join(dir, "oldest.jpg");
  const middle = path.join(dir, "middle.jpg");
  const newest = path.join(dir, "newest.jpg");
  try {
    await write(oldest, 100, 30 * HOUR, now);
    await write(middle, 100, 20 * HOUR, now);
    await write(newest, 100, 1 * HOUR, now);

    // Room for exactly one entry.
    const result = await sweepCacheDir(dir, 150, now);
    assert.equal(result.removed, 2);
    assert.equal(result.freedBytes, 200);
    assert.equal(await exists(newest), true, "the newest entry must not be evicted");
    assert.equal(await exists(middle), false);
    assert.equal(await exists(oldest), false);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("sweepCacheDir removes the directories its eviction emptied", async () => {
  const dir = await tmpdir("sweep-dirs");
  const now = Date.now();
  const group = path.join(dir, "group-a");
  const survivor = path.join(dir, "group-b");
  try {
    await write(path.join(group, "v1.mp4"), 100, 40 * HOUR, now);
    await write(path.join(group, "v2.mp4"), 100, 30 * HOUR, now);
    await write(path.join(survivor, "v1.mp4"), 100, 1 * HOUR, now);

    const result = await sweepCacheDir(dir, 150, now);
    assert.equal(result.removed, 2);
    assert.equal(await exists(group), false, "emptied group should be removed");
    assert.equal(await exists(survivor), true);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("sweepCacheDir is a no-op for a missing directory", async () => {
  const dir = path.join(os.tmpdir(), `movies-missing-${Date.now()}`);
  const result = await sweepCacheDir(dir, 1024);
  assert.deepEqual(result, { removed: 0, freedBytes: 0, removedTemp: 0 });
});

async function exists(target: string): Promise<boolean> {
  try {
    await fsp.stat(target);
    return true;
  } catch {
    return false;
  }
}
