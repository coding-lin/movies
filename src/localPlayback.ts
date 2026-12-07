const PROGRESS_PREFIX = "local-video-progress:v2|";
const LEGACY_PROGRESS_PREFIX = "local-video-progress:";
const META_PREFIX = "local-video-meta:v2|";
const PREFS_KEY = "local-video-prefs:v1";

export interface ContinueWatchingItem {
  path: string;
  name: string;
  time: number;
  duration: number;
  progress: number;
  updatedAt: number;
}

export interface PlaybackPrefs {
  volume: number;
  muted: boolean;
  playbackRate: number;
}

interface ProgressMeta {
  duration: number;
  updatedAt: number;
}

const DEFAULT_PREFS: PlaybackPrefs = {
  volume: 1,
  muted: false,
  playbackRate: 1,
};

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore unavailable storage.
  }
}

function remove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore unavailable storage.
  }
}

function progressKey(root: string, relPath: string): string {
  return `${PROGRESS_PREFIX}${root}|${relPath}`;
}

function metaKey(root: string, relPath: string): string {
  return `${META_PREFIX}${root}|${relPath}`;
}

function legacyKey(relPath: string): string {
  return `${LEGACY_PROGRESS_PREFIX}${relPath}`;
}

function clamp(value: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

export function getProgress(root: string, relPath: string): number {
  const value = Number(read(progressKey(root, relPath)) || read(legacyKey(relPath)));
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export interface ProgressSnapshot {
  time: number;
  duration: number;
  /** 0–100; 0 when the duration was never recorded. */
  percent: number;
}

/**
 * Same data the continue-watching row uses, for a single card. Returns null when
 * the file was never started or is already finished, so the grid can skip the bar.
 */
export function getProgressSnapshot(
  root: string,
  relPath: string
): ProgressSnapshot | null {
  const time = Number(read(progressKey(root, relPath)) || read(legacyKey(relPath)));
  if (!Number.isFinite(time) || time <= 1) return null;
  let duration = 0;
  try {
    const meta = JSON.parse(read(metaKey(root, relPath)) || "{}") as ProgressMeta;
    duration = Number(meta.duration) || 0;
  } catch {
    // Ignore malformed metadata.
  }
  if (duration > 0 && time >= duration - 5) return null;
  return {
    time,
    duration,
    percent: duration > 0 ? Math.min(100, Math.max(0, (time / duration) * 100)) : 0,
  };
}

export function saveProgress(
  root: string,
  relPath: string,
  time: number,
  duration: number
): void {
  if (!Number.isFinite(time) || time <= 0) return;
  const meta: ProgressMeta = {
    duration: Number.isFinite(duration) ? duration : 0,
    updatedAt: Date.now(),
  };
  write(progressKey(root, relPath), String(time));
  write(metaKey(root, relPath), JSON.stringify(meta));
  remove(legacyKey(relPath));
}

export function clearProgress(root: string, relPath: string): void {
  remove(progressKey(root, relPath));
  remove(metaKey(root, relPath));
  remove(legacyKey(relPath));
}

export function listContinueWatching(root: string, limit = 8): ContinueWatchingItem[] {
  const items: ContinueWatchingItem[] = [];
  const prefix = `${PROGRESS_PREFIX}${root}|`;
  const keys: string[] = [];

  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(prefix)) keys.push(key);
    }
  } catch {
    return items;
  }

  for (const key of keys) {
    const relPath = key.slice(prefix.length);
    const time = Number(read(key));
    if (!Number.isFinite(time) || time <= 1) continue;
    let duration = 0;
    let updatedAt = 0;
    try {
      const meta = JSON.parse(read(metaKey(root, relPath)) || "{}") as ProgressMeta;
      duration = Number(meta.duration) || 0;
      updatedAt = Number(meta.updatedAt) || 0;
    } catch {
      // Ignore malformed metadata.
    }
    if (duration > 0 && time >= duration - 5) continue;
    items.push({
      path: relPath,
      name: relPath.split("/").pop() || relPath,
      time,
      duration,
      progress: duration > 0 ? Math.min(100, Math.max(0, (time / duration) * 100)) : 0,
      updatedAt,
    });
  }

  // Migrate legacy progress entries stored before root-aware keys existed.
  const legacyKeys: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (
        key &&
        key.startsWith(LEGACY_PROGRESS_PREFIX) &&
        !key.startsWith(PROGRESS_PREFIX)
      ) {
        legacyKeys.push(key);
      }
    }
  } catch {
    return items.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  }
  for (const key of legacyKeys) {
    const relPath = key.slice(LEGACY_PROGRESS_PREFIX.length);
    const time = Number(read(key));
    if (!Number.isFinite(time) || time <= 1) continue;
    items.push({
      path: relPath,
      name: relPath.split("/").pop() || relPath,
      time,
      duration: 0,
      progress: 0,
      updatedAt: 0,
    });
  }

  return items.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}

export function getPlaybackPrefs(): PlaybackPrefs {
  let raw: Partial<PlaybackPrefs> = {};
  try {
    raw = JSON.parse(read(PREFS_KEY) || "{}") as Partial<PlaybackPrefs>;
  } catch {
    // Ignore malformed preferences.
  }
  return {
    volume: clamp(Number(raw.volume), 0, 1, DEFAULT_PREFS.volume),
    muted: typeof raw.muted === "boolean" ? raw.muted : DEFAULT_PREFS.muted,
    playbackRate: clamp(Number(raw.playbackRate), 0.25, 4, DEFAULT_PREFS.playbackRate),
  };
}

export function savePlaybackPrefs(patch: Partial<PlaybackPrefs>): void {
  const next = { ...getPlaybackPrefs(), ...patch };
  write(
    PREFS_KEY,
    JSON.stringify({
      volume: clamp(Number(next.volume), 0, 1, DEFAULT_PREFS.volume),
      muted: Boolean(next.muted),
      playbackRate: clamp(
        Number(next.playbackRate),
        0.25,
        4,
        DEFAULT_PREFS.playbackRate
      ),
    })
  );
}

export function formatPlaybackTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
