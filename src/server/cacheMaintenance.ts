import fsp from "node:fs/promises";
import path from "node:path";
import { THUMB_DIR, TRANSCODE_DIR } from "./cachePaths";

/**
 * Keeps the two on-disk caches from growing forever.
 *
 * Posters and converted files are pure derived data: losing one costs a few
 * seconds of ffmpeg, never user data. So the policy is deliberately dumb —
 * delete temporary leftovers first, then evict least-recently-written files
 * until the directory is under its byte budget. A file that is currently being
 * served cannot be removed on Windows (EBUSY) and is skipped; everywhere else
 * the open descriptor keeps serving the stream it already started.
 */

const MB = 1024 * 1024;
/** A half-written file older than this belongs to a process that is long gone. */
const TMP_MAX_AGE_MS = 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

interface CacheEntry {
  file: string;
  size: number;
  mtimeMs: number;
}

export interface SweepResult {
  removed: number;
  freedBytes: number;
  /** Files that looked abandoned (`.tmp-*`) rather than merely old. */
  removedTemp: number;
}

function budgetFromEnv(name: string, fallbackMb: number): number {
  const raw = Number(process.env[name]);
  const mb = Number.isFinite(raw) && raw > 0 ? raw : fallbackMb;
  return mb * MB;
}

async function collect(dir: string, out: CacheEntry[] = []): Promise<CacheEntry[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collect(file, out);
      continue;
    }
    try {
      const stat = await fsp.stat(file);
      out.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      // Vanished between readdir and stat; nothing to account for.
    }
  }
  return out;
}

/** Removes directories that the eviction emptied, deepest first. */
async function removeEmptyDirs(dir: string): Promise<void> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  let remaining = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      remaining += 1;
      continue;
    }
    const child = path.join(dir, entry.name);
    await removeEmptyDirs(child);
    try {
      // rmdir only succeeds when the directory is empty, which is exactly the
      // condition we want to test here.
      await fsp.rmdir(child);
    } catch {
      remaining += 1;
    }
  }
  return void remaining;
}

export async function sweepCacheDir(
  dir: string,
  maxBytes: number,
  now = Date.now()
): Promise<SweepResult> {
  const result: SweepResult = { removed: 0, freedBytes: 0, removedTemp: 0 };
  const entries = await collect(dir);
  if (entries.length === 0) return result;

  const drop = async (entry: CacheEntry, isTemp: boolean) => {
    try {
      await fsp.unlink(entry.file);
      result.removed += 1;
      result.freedBytes += entry.size;
      if (isTemp) result.removedTemp += 1;
      return true;
    } catch {
      // In use, or already gone.
      return false;
    }
  };

  const kept: CacheEntry[] = [];
  for (const entry of entries) {
    const isTemp = /\.tmp[-.]/i.test(path.basename(entry.file));
    if (isTemp && now - entry.mtimeMs > TMP_MAX_AGE_MS) {
      await drop(entry, true);
      continue;
    }
    kept.push(entry);
  }

  let total = kept.reduce((sum, entry) => sum + entry.size, 0);
  if (total > maxBytes) {
    // Oldest first: the file just generated must survive its own sweep.
    kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of kept) {
      if (total <= maxBytes) break;
      if (!(await drop(entry, false))) continue;
      total -= entry.size;
    }
  }

  if (result.removed > 0) await removeEmptyDirs(dir);
  return result;
}

/**
 * Runs both sweeps, one after the other. Called once at startup (so a crash
 * cannot leave junk behind forever) and then periodically.
 */
export async function sweepCaches(): Promise<SweepResult> {
  const thumbs = await sweepCacheDir(
    THUMB_DIR,
    budgetFromEnv("THUMB_CACHE_MAX_MB", 200)
  );
  const transcoded = await sweepCacheDir(
    TRANSCODE_DIR,
    budgetFromEnv("TRANSCODE_CACHE_MAX_MB", 2048)
  );
  const merged: SweepResult = {
    removed: thumbs.removed + transcoded.removed,
    freedBytes: thumbs.freedBytes + transcoded.freedBytes,
    removedTemp: thumbs.removedTemp + transcoded.removedTemp,
  };
  if (merged.removed > 0) {
    const mb = (merged.freedBytes / MB).toFixed(1);
    console.log(
      `[cache] 清理 ${merged.removed} 个文件（其中临时文件 ${merged.removedTemp} 个），释放 ${mb} MB`
    );
  }
  return merged;
}

/**
 * Starts the periodic sweep. The timer is unref'd so it never keeps a finished
 * process alive, and sweeps never overlap: a slow disk must not stack them.
 */
export function startCacheMaintenance(): () => void {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    void sweepCaches()
      .catch(() => {
        // Cache maintenance is best-effort; a failure must not affect playback.
      })
      .finally(() => {
        running = false;
      });
  };
  run();
  const timer = setInterval(run, SWEEP_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
