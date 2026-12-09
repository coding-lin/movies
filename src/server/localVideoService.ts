import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Request, Response } from "express";
import { checkVideoCodec } from "../codecSupport";

const VIDEO_EXTENSIONS = new Set([
  ".mp4",
  ".mkv",
  ".webm",
  ".mov",
  ".m4v",
  ".avi",
  ".flv",
  ".wmv",
  ".mpg",
  ".mpeg",
  ".3gp",
  ".ogv",
  ".vob",
  ".ts",
]);

const MIME_TYPES: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mkv: "video/x-matroska",
  webm: "video/webm",
  mov: "video/quicktime",
  avi: "video/x-msvideo",
  flv: "video/x-flv",
  wmv: "video/x-ms-wmv",
  mpg: "video/mpeg",
  mpeg: "video/mpeg",
  "3gp": "video/3gpp",
  ogv: "video/ogg",
  vob: "video/mp2p",
  ts: "video/mp2t",
};

const CONFIG_FILE = path.resolve(process.cwd(), ".local/video-dir.json");
const THUMB_DIR = path.resolve(process.cwd(), ".local/thumbs");
const TRANSCODE_DIR = path.resolve(process.cwd(), ".local/transcoded");
// Four parallel ffmpeg frame grabs fill a first screen of cards ~1.6x faster
// than two on a desktop (measured, warm disk: 3.0s -> 1.9s for 24 posters),
// without the transient memory spike that going higher would cause.
const THUMB_CONCURRENCY = 4;
const THUMB_TIMEOUT_MS = 15000;
const THUMB_PROBE_TIMEOUT_MS = 8000;
// Flat frames (title cards, fades, solid colour) compress far below this; real scenes do not.
const THUMB_ACCEPT_BYTES = 12_000;
const INDEX_TTL_MS = 60_000;
const WATCH_DEBOUNCE_MS = 200;
const MAX_ACTIVE_STREAMS = 8;
// Full-file transcoding is CPU-bound; two jobs keep a desktop responsive.
const TRANSCODE_CONCURRENCY = 2;
const TRANSCODE_TIMEOUT_MS = 15 * 60 * 1000;
const TRANSCODE_KEEP_PER_FILE = 3;
/**
 * How long a conversion survives with nobody waiting for it. A browser that
 * drops the request and retries (a seek, a reload) claims the same job again
 * within this window, so a kill is only scheduled once it stays abandoned.
 */
const TRANSCODE_ABORT_GRACE_MS = 10_000;
const MEDIA_INFO_TIMEOUT_MS = 10_000;
const MEDIA_INFO_CONCURRENCY = 2;
const MAX_SCAN_DEPTH = 8;
const MAX_FILES = 20000;
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "AppData",
  "$RECYCLE.BIN",
  "System Volume Information",
]);

export interface LocalVideoItem {
  id: string;
  path: string;
  name: string;
  ext: string;
  size: number;
  mtime: number;
}

export interface LocalMediaInfo {
  size: number;
  duration: number;
  width: number;
  height: number;
  videoCodec: string;
  audioCodec: string;
  bitrate: number;
  format: string;
}

let rootOverride: string | null = null;
let videoIndex: LocalVideoItem[] | null = null;
let indexRoot = "";
let indexAt = 0;
/** True when the last scan stopped at MAX_FILES before visiting the whole tree. */
let indexTruncated = false;
let scanInflight: Promise<LocalVideoItem[]> | null = null;
let dirWatcher: fs.FSWatcher | null = null;
let watchedRoot = "";
let watchTimer: ReturnType<typeof setTimeout> | null = null;
const pendingWatchPaths = new Set<string>();
const thumbInflight = new Map<string, Promise<string | null>>();
let thumbActive = 0;
const thumbWaiters: Array<() => void> = [];
const mediaInfoCache = new Map<string, LocalMediaInfo>();
const mediaInfoInflight = new Map<string, Promise<LocalMediaInfo>>();
let mediaInfoActive = 0;
const mediaInfoWaiters: Array<() => void> = [];
let activeStreams = 0;
const transcodeInflight = new Map<string, TranscodeJob>();
let transcodeActive = 0;
const transcodeWaiters: Array<() => void> = [];

function releaseThumbSlot(): void {
  thumbActive -= 1;
  const next = thumbWaiters.shift();
  if (next) next();
}

function acquireThumbSlot(): Promise<() => void> {
  if (thumbActive < THUMB_CONCURRENCY) {
    thumbActive += 1;
    return Promise.resolve(releaseThumbSlot);
  }
  return new Promise((resolve) => {
    thumbWaiters.push(() => {
      thumbActive += 1;
      resolve(releaseThumbSlot);
    });
  });
}

function ffmpegBinary(): string {
  return process.env.FFMPEG_PATH?.trim() || "ffmpeg";
}

function ffprobeBinary(): string {
  const explicit = process.env.FFPROBE_PATH?.trim();
  if (explicit) return explicit;
  const ffmpeg = process.env.FFMPEG_PATH?.trim();
  if (ffmpeg) {
    return path.join(path.dirname(ffmpeg), `ffprobe${path.extname(ffmpeg)}`);
  }
  return "ffprobe";
}

function releaseMediaInfoSlot(): void {
  mediaInfoActive -= 1;
  const next = mediaInfoWaiters.shift();
  if (next) next();
}

function acquireMediaInfoSlot(): Promise<() => void> {
  if (mediaInfoActive < MEDIA_INFO_CONCURRENCY) {
    mediaInfoActive += 1;
    return Promise.resolve(releaseMediaInfoSlot);
  }
  return new Promise((resolve) => {
    mediaInfoWaiters.push(() => {
      mediaInfoActive += 1;
      resolve(releaseMediaInfoSlot);
    });
  });
}

function releaseTranscodeSlot(): void {
  transcodeActive -= 1;
  const next = transcodeWaiters.shift();
  if (next) next();
}

function acquireTranscodeSlot(): Promise<() => void> {
  if (transcodeActive < TRANSCODE_CONCURRENCY) {
    transcodeActive += 1;
    return Promise.resolve(releaseTranscodeSlot);
  }
  return new Promise((resolve) => {
    transcodeWaiters.push(() => {
      transcodeActive += 1;
      resolve(releaseTranscodeSlot);
    });
  });
}

function exists(target: string): boolean {
  try {
    fs.accessSync(target, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export function getDefaultVideoRoot(): string {
  const fromEnv = process.env.LOCAL_VIDEO_DIR?.trim();
  if (fromEnv && exists(path.resolve(fromEnv))) return path.resolve(fromEnv);
  const videosDir = path.join(os.homedir(), "Videos");
  if (exists(videosDir)) return videosDir;
  return path.join(process.cwd(), "local-videos");
}

export function getVideoRoot(): string {
  if (rootOverride) return rootOverride;
  try {
    const raw = fs.readFileSync(CONFIG_FILE, "utf8");
    const saved = JSON.parse(raw)?.dir;
    if (typeof saved === "string" && saved.trim()) {
      const resolved = path.resolve(saved.trim());
      if (exists(resolved) && fs.statSync(resolved).isDirectory()) {
        rootOverride = resolved;
        return resolved;
      }
    }
  } catch {
    // No saved config yet, fall back to the default directory.
  }
  rootOverride = getDefaultVideoRoot();
  return rootOverride;
}

export function setVideoRoot(input: unknown): string {
  const raw = typeof input === "string" ? input.trim() : "";
  if (!raw) throw new Error("目录不能为空");
  const resolved = path.resolve(raw);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error("目录不存在，请检查路径后重试");
  }
  if (!stat.isDirectory()) throw new Error("请输入一个文件夹路径");
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ dir: resolved }, null, 2), "utf8");
  rootOverride = resolved;
  invalidateIndex();
  return resolved;
}

function toRelativePath(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join("/");
}

/** Mutable state shared across the recursive walk, so the cap is reported once. */
interface ScanState {
  files: LocalVideoItem[];
  truncated: boolean;
}

async function walkDirectory(
  dir: string,
  root: string,
  depth: number,
  state: ScanState
): Promise<void> {
  if (depth > MAX_SCAN_DEPTH || state.truncated) return;
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (state.truncated) return;
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) {
        await walkDirectory(abs, root, depth + 1, state);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!VIDEO_EXTENSIONS.has(ext)) continue;
        const stat = await fsp.stat(abs);
        const rel = toRelativePath(root, abs);
        state.files.push({
          id: Buffer.from(rel, "utf8").toString("base64url"),
          path: rel,
          name: entry.name,
          ext: ext.slice(1),
          size: stat.size,
          mtime: stat.mtimeMs,
        });
        if (state.files.length >= MAX_FILES) {
          state.truncated = true;
          return;
        }
      }
    } catch {
      // Unreadable entries are skipped; a single bad file should not break the library.
    }
  }
}

function itemFromAbs(root: string, abs: string): LocalVideoItem | null {
  const ext = path.extname(abs).toLowerCase();
  if (!VIDEO_EXTENSIONS.has(ext)) return null;
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile()) return null;
    const rel = toRelativePath(root, abs);
    return {
      id: Buffer.from(rel, "utf8").toString("base64url"),
      path: rel,
      name: path.basename(abs),
      ext: ext.slice(1),
      size: stat.size,
      mtime: stat.mtimeMs,
    };
  } catch {
    return null;
  }
}

function invalidateIndex(): void {
  videoIndex = null;
  indexAt = 0;
  indexTruncated = false;
  pendingWatchPaths.clear();
  if (watchTimer) {
    clearTimeout(watchTimer);
    watchTimer = null;
  }
}

function stopWatcher(): void {
  if (dirWatcher) {
    try {
      dirWatcher.close();
    } catch {
      // Watcher may already be closed.
    }
    dirWatcher = null;
  }
  watchedRoot = "";
}

function ensureWatcher(root: string): void {
  if (dirWatcher && watchedRoot === root) return;
  stopWatcher();
  watchedRoot = root;
  try {
    dirWatcher = fs.watch(root, { recursive: true }, (_eventType, filename) => {
      if (!filename) {
        invalidateIndex();
        return;
      }
      const rel = String(filename).replace(/\\/g, "/");
      const segments = rel.split("/");
      if (segments.some((seg) => seg.startsWith(".") || SKIP_DIRS.has(seg))) return;
      if (VIDEO_EXTENSIONS.has(path.extname(rel).toLowerCase())) {
        pendingWatchPaths.add(rel);
      } else {
        // Directory-level changes need a full rescan.
        invalidateIndex();
      }
      if (watchTimer) clearTimeout(watchTimer);
      watchTimer = setTimeout(() => void applyWatchBatch(root), WATCH_DEBOUNCE_MS);
    });
    dirWatcher.on("error", () => {
      stopWatcher();
      invalidateIndex();
    });
  } catch {
    // Recursive watching is not available on every platform; TTL refresh still works.
    dirWatcher = null;
  }
}

async function applyWatchBatch(root: string): Promise<void> {
  watchTimer = null;
  if (!videoIndex || indexRoot !== root) {
    pendingWatchPaths.clear();
    return;
  }
  const paths = [...pendingWatchPaths];
  pendingWatchPaths.clear();
  for (const rel of paths) {
    const abs = path.resolve(root, ...rel.split("/"));
    if (abs !== root && !abs.startsWith(root + path.sep)) continue;
    const item = itemFromAbs(root, abs);
    const idx = videoIndex.findIndex((entry) => entry.path === rel);
    if (item) {
      if (idx >= 0) videoIndex[idx] = item;
      else videoIndex.push(item);
    } else if (idx >= 0) {
      videoIndex.splice(idx, 1);
    }
  }
  videoIndex.sort((a, b) => b.mtime - a.mtime);
  if (videoIndex.length > MAX_FILES) {
    videoIndex.length = MAX_FILES;
    indexTruncated = true;
  }
  indexAt = Date.now();
}

async function scanVideos(force = false): Promise<LocalVideoItem[]> {
  const root = getVideoRoot();
  const now = Date.now();
  if (
    !force &&
    videoIndex &&
    indexRoot === root &&
    now - indexAt < INDEX_TTL_MS
  ) {
    return videoIndex;
  }
  if (scanInflight) return scanInflight;
  scanInflight = (async () => {
    ensureWatcher(root);
    const state: ScanState = { files: [], truncated: false };
    await walkDirectory(root, root, 0, state);
    state.files.sort((a, b) => b.mtime - a.mtime);
    videoIndex = state.files;
    indexRoot = root;
    indexAt = Date.now();
    indexTruncated = state.truncated;
    return state.files;
  })();
  try {
    return await scanInflight;
  } finally {
    scanInflight = null;
  }
}

function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

/** Every whitespace-separated token must appear in the path or the file name. */
export function matchesQuery(item: LocalVideoItem, query: string): boolean {
  if (!query) return true;
  const haystack = `${item.path} ${item.name}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((token) => haystack.includes(token));
}

export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

/**
 * Clamps page size to 1..200 and page to a legal index, so an absurd query string
 * can neither ask for the whole library in one response nor land past the end.
 */
export function paginate<T>(items: T[], page: number, pageSize: number): Page<T> {
  const size = Math.max(1, Math.min(200, Math.trunc(pageSize) || 24));
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const safePage = Math.max(0, Math.min(totalPages - 1, Math.trunc(page) || 0));
  const start = safePage * size;
  return {
    items: items.slice(start, start + size),
    total,
    page: safePage,
    pageSize: size,
    totalPages,
  };
}

export async function listLocalVideos(options: {
  q?: string;
  dir?: string;
  page?: number;
  pageSize?: number;
}): Promise<{
  root: string;
  items: LocalVideoItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  /** Set when the directory holds more videos than one scan can index. */
  truncated: boolean;
  /** The cap that was hit, so the client does not hard-code it. */
  limit: number;
}> {
  const q = (options.q || "").trim();
  const dir = (options.dir || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const all = await scanVideos();
  let filtered = q ? all.filter((item) => matchesQuery(item, q)) : all;
  if (dir) {
    filtered = filtered.filter((item) => {
      const slash = item.path.lastIndexOf("/");
      const itemDir = slash >= 0 ? item.path.slice(0, slash) : "";
      return itemDir === dir;
    });
  }
  const page = paginate(filtered, options.page || 0, options.pageSize || 24);
  return {
    root: getVideoRoot(),
    items: page.items,
    total: page.total,
    page: page.page,
    pageSize: page.pageSize,
    totalPages: page.totalPages,
    truncated: indexTruncated,
    limit: MAX_FILES,
  };
}

export async function listSiblingVideos(
  relPath: string
): Promise<{ root: string; dir: string; paths: string[] }> {
  const root = path.resolve(getVideoRoot());
  const normalized = relPath.replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  const dir = slash >= 0 ? normalized.slice(0, slash) : "";
  const all = await scanVideos();
  const paths = all
    .filter((item) => {
      const pos = item.path.lastIndexOf("/");
      return (pos >= 0 ? item.path.slice(0, pos) : "") === dir;
    })
    .map((item) => item.path)
    .sort(naturalCompare);
  return { root, dir, paths };
}

function parseMediaInfo(raw: string, size: number): LocalMediaInfo | null {
  try {
    const data = JSON.parse(raw);
    const streams = Array.isArray(data.streams) ? data.streams : [];
    const video = streams.find((s: any) => s.codec_type === "video");
    const audio = streams.find((s: any) => s.codec_type === "audio");
    const format = data.format || {};
    const duration = Number(format.duration) || 0;
    const bitrate = Number(format.bit_rate) || 0;
    return {
      size,
      duration,
      width: Number(video?.width) || 0,
      height: Number(video?.height) || 0,
      videoCodec: String(video?.codec_name || ""),
      audioCodec: String(audio?.codec_name || ""),
      bitrate: bitrate || (duration > 0 ? Math.round((size * 8) / duration) : 0),
      format: String(format.format_name || ""),
    };
  } catch {
    return null;
  }
}

async function runFfprobe(abs: string, size: number): Promise<LocalMediaInfo | null> {
  const release = await acquireMediaInfoSlot();
  try {
    return await new Promise<LocalMediaInfo | null>((resolve) => {
      let out = "";
      let settled = false;
      const finish = (value: LocalMediaInfo | null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      const child = spawn(
        ffprobeBinary(),
        [
          "-v",
          "error",
          "-show_entries",
          "stream=codec_type,codec_name,width,height,bit_rate",
          "-show_entries",
          "format=duration,bit_rate,format_name",
          "-of",
          "json",
          abs,
        ],
        { stdio: ["ignore", "pipe", "ignore"], windowsHide: true }
      );
      const timer = setTimeout(() => {
        child.kill();
        finish(null);
      }, MEDIA_INFO_TIMEOUT_MS);
      child.stdout.on("data", (chunk) => {
        out += chunk.toString();
      });
      child.on("error", () => finish(null));
      child.on("close", (code) => finish(code === 0 ? parseMediaInfo(out, size) : null));
    });
  } finally {
    release();
  }
}

export async function getLocalMediaInfo(
  relPath: string,
  rootPath?: string
): Promise<LocalMediaInfo | null> {
  const abs = resolveLocalVideoPath(relPath, rootPath);
  if (!abs) return null;
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(abs);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }
  // Keyed by the resolved file plus its size/mtime, so two libraries holding the
  // same relative path never share an entry, and a replaced file is re-probed.
  const key = `${abs}|${stat.mtimeMs}|${stat.size}`;
  const cached = mediaInfoCache.get(key);
  if (cached) return cached;
  const inflight = mediaInfoInflight.get(key);
  if (inflight) return inflight;

  const job = (async () => {
    const probed = await runFfprobe(abs, stat.size);
    const info: LocalMediaInfo = probed
      ? probed
      : {
          size: stat.size,
          duration: 0,
          width: 0,
          height: 0,
          videoCodec: "",
          audioCodec: "",
          bitrate: 0,
          format: "",
        };
    if (mediaInfoCache.size >= 100) {
      const oldest = mediaInfoCache.keys().next().value;
      if (oldest) mediaInfoCache.delete(oldest);
    }
    mediaInfoCache.set(key, info);
    return info;
  })();
  mediaInfoInflight.set(key, job);
  try {
    return await job;
  } finally {
    mediaInfoInflight.delete(key);
  }
}

export async function serveLocalMediaInfo(
  req: Request,
  res: Response,
  relPath: string,
  rootPath?: string
): Promise<void> {
  const abs = resolveLocalVideoPath(relPath, rootPath);
  let stat: fs.Stats | null = null;
  try {
    const s = abs ? await fsp.stat(abs) : null;
    if (s?.isFile()) stat = s;
  } catch {
    stat = null;
  }
  if (!abs || !stat) {
    res.status(404).json({ error: "无法读取视频信息" });
    return;
  }

  // Same size+mtime validators as the stream endpoint: a file replaced in place
  // gets a new ETag, so the day-long max-age cannot serve stale metadata.
  const { etag, lastModified } = mediaValidators(stat.size, stat.mtimeMs);
  res.setHeader("ETag", etag);
  res.setHeader("Last-Modified", lastModified);
  res.setHeader("Cache-Control", "public, max-age=86400");
  if (isNotModified(req, etag, lastModified, stat.mtimeMs)) {
    res.status(304).end();
    return;
  }

  const info = await getLocalMediaInfo(relPath, rootPath);
  if (!info) {
    res.status(404).json({ error: "无法读取视频信息" });
    return;
  }
  res.json(info);
}

/**
 * Resolves a client-supplied relative path inside the media root, or null when it
 * could escape it. `rootPath` exists so tests can exercise the traversal rules
 * without touching the real library.
 */
export function resolveLocalVideoPath(
  relPath: string,
  rootPath?: string
): string | null {
  if (!relPath || relPath.includes("\0")) return null;
  const normalized = relPath.replace(/\\/g, "/");
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === ".." || seg === "." || !seg)) return null;
  // Absolute in either platform's syntax, checked without trusting the host OS:
  // "C:/x" is only absolute on Windows, so relying on path.isAbsolute alone would
  // let the same input through when the server runs on Linux or macOS.
  if (
    path.isAbsolute(normalized) ||
    normalized.startsWith("//") ||
    /^[A-Za-z]:\//.test(normalized)
  ) {
    return null;
  }
  const root = path.resolve(rootPath ?? getVideoRoot());
  const abs = path.resolve(root, ...segments);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

export function getLocalVideoContentType(relPath: string): string {
  const ext = path.extname(relPath).toLowerCase().slice(1);
  return MIME_TYPES[ext] || "application/octet-stream";
}

function mediaValidators(size: number, mtimeMs: number) {
  return {
    etag: `W/"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`,
    lastModified: new Date(mtimeMs).toUTCString(),
  };
}

function isNotModified(
  req: Request,
  etag: string,
  lastModified: string,
  mtimeMs: number
): boolean {
  const inm = req.get("if-none-match");
  if (inm) {
    return inm
      .split(",")
      .map((value) => value.trim())
      .some((value) => value === "*" || value === etag);
  }
  const ims = req.get("if-modified-since");
  if (ims) {
    const since = Date.parse(ims);
    if (Number.isFinite(since) && Math.floor(mtimeMs / 1000) * 1000 <= since) {
      return true;
    }
  }
  return false;
}

function acquireStreamSlot(): (() => void) | null {
  if (activeStreams >= MAX_ACTIVE_STREAMS) return null;
  activeStreams += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeStreams -= 1;
  };
}

function pipeWithRelease(
  stream: fs.ReadStream,
  req: Request,
  res: Response,
  release: () => void
): void {
  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    release();
  };
  res.on("close", cleanup);
  res.on("finish", cleanup);
  req.on("close", cleanup);
  stream.on("error", () => {
    cleanup();
    res.destroy();
  });
  stream.pipe(res);
}

export type RangeResult =
  | { kind: "none" }
  | { kind: "unsatisfiable" }
  | { kind: "partial"; start: number; end: number };

/**
 * Parses a single-range byte request. Multi-range and malformed headers are
 * "unsatisfiable" rather than errors so the caller can answer 416 uniformly.
 * Suffix ranges ("bytes=-500") are clamped to the file size, and an end past EOF
 * is clamped too — players routinely over-ask on the last chunk.
 */
export function parseRangeHeader(
  header: string | undefined | null,
  size: number
): RangeResult {
  if (!header) return { kind: "none" };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) {
    return { kind: "unsatisfiable" };
  }
  if (match[1] === "") {
    const suffix = Math.min(size, parseInt(match[2], 10));
    if (!Number.isFinite(suffix) || suffix <= 0) return { kind: "unsatisfiable" };
    return { kind: "partial", start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = parseInt(match[1], 10);
  let end = match[2] ? parseInt(match[2], 10) : size - 1;
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start > end ||
    start >= size
  ) {
    return { kind: "unsatisfiable" };
  }
  end = Math.min(end, size - 1);
  return { kind: "partial", start, end };
}

/** Pure path derivation for a file's transcoded version; starts no work. */
function transcodeCachePath(abs: string, stat: fs.Stats) {
  const version = crypto
    .createHash("sha1")
    .update(`${abs}|${stat.size}|${Math.floor(stat.mtimeMs)}`)
    .digest("hex")
    .slice(0, 20);
  const group = crypto.createHash("sha1").update(abs).digest("hex").slice(0, 12);
  const dir = path.join(TRANSCODE_DIR, group);
  return { version, dir, out: path.join(dir, `${version}.mp4`) };
}

/**
 * A conversion in progress. One ffmpeg process is shared by every request for
 * the same output, and all of them are reference-counted: the process must
 * outlive any single caller (two viewers of the same episode share it) but may
 * not survive all of them, since a conversion can hold a slot for 15 minutes.
 */
interface TranscodeJob {
  promise: Promise<string>;
  /** Callers currently awaiting this job; the last one out schedules the kill. */
  waiters: number;
  settled: boolean;
  cancelled: boolean;
  /** Pending deferred kill, cleared when a caller comes back. */
  killTimer: ReturnType<typeof setTimeout> | null;
  abort: () => void;
}

function startTranscodeJob(
  abs: string,
  dir: string,
  out: string,
  version: string
): TranscodeJob {
  const tmp = path.join(dir, `${version}.tmp-${process.pid}-${Date.now()}.mp4`);
  let child: ChildProcess | null = null;
  const job: TranscodeJob = {
    promise: Promise.resolve(""),
    waiters: 0,
    settled: false,
    cancelled: false,
    killTimer: null,
    abort() {
      job.cancelled = true;
      child?.kill();
    },
  };

  job.promise = (async () => {
    const release = await acquireTranscodeSlot();
    try {
      // Everything may have walked away while this job waited for a slot.
      if (job.cancelled) throw new Error("转码已取消");
      await fsp.mkdir(dir, { recursive: true });
      await new Promise<void>((resolve, reject) => {
        let stderr = "";
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (err) reject(err);
          else resolve();
        };
        // Kept in `proc` so the promise body always sees a non-null child, while
        // the outer `child` handle stays available to abort from another request.
        const proc = spawn(
          ffmpegBinary(),
          [
            "-y",
            "-v",
            "error",
            "-i",
            abs,
            "-map",
            "0:v:0",
            "-map",
            "0:a?",
            // libx264 with yuv420p needs even dimensions.
            "-vf",
            "scale=trunc(iw/2)*2:trunc(ih/2)*2",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "20",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-movflags",
            "+faststart",
            "-f",
            "mp4",
            tmp,
          ],
          { stdio: ["ignore", "ignore", "pipe"], windowsHide: true }
        );
        child = proc;
        timer = setTimeout(() => {
          proc.kill();
          finish(new Error("转码超时"));
        }, TRANSCODE_TIMEOUT_MS);
        proc.stderr?.on("data", (chunk: Buffer) => {
          stderr += String(chunk);
        });
        proc.on("error", (err) => finish(err));
        proc.on("close", (code) => {
          finish(
            code === 0
              ? undefined
              : new Error(`ffmpeg 转码失败 (${code}): ${stderr.trim().slice(-300)}`)
          );
        });
      });
      await fsp.rename(tmp, out);
      // A file replaced many times should not leave an unbounded pile of MP4s.
      const olders: Array<{ file: string; mtime: number }> = [];
      for (const name of await fsp.readdir(dir)) {
        if (!name.endsWith(".mp4") || name === path.basename(out)) continue;
        const file = path.join(dir, name);
        try {
          olders.push({ file, mtime: (await fsp.stat(file)).mtimeMs });
        } catch {
          // Broken cache entry; clean it up below.
          olders.push({ file, mtime: 0 });
        }
      }
      olders.sort((a, b) => b.mtime - a.mtime);
      for (const old of olders.slice(TRANSCODE_KEEP_PER_FILE - 1)) {
        await fsp.unlink(old.file).catch(() => {});
      }
      return out;
    } finally {
      release();
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  })().finally(() => {
    job.settled = true;
    if (job.killTimer) {
      clearTimeout(job.killTimer);
      job.killTimer = null;
    }
    if (transcodeInflight.get(out) === job) transcodeInflight.delete(out);
  });
  // Everyone may have disconnected before the conversion ended; that rejection
  // is expected, and must not surface as an unhandled one.
  job.promise.catch(() => {});
  return job;
}

/**
 * Converts a file the browser cannot decode into an H.264/AAC MP4, cached by
 * path + size + mtime so a replaced file gets a fresh version. The output is a
 * complete fast-start MP4 (rather than a piped fragmented stream) because that
 * keeps byte-range seeking working through the regular stream endpoint.
 *
 * Aborting `signal` only detaches this caller: the conversion keeps running
 * while anyone else is still waiting for it, and is killed once the last
 * interested request has gone away.
 */
async function ensureTranscoded(
  abs: string,
  stat: fs.Stats,
  signal?: AbortSignal
): Promise<string> {
  const { version, dir, out } = transcodeCachePath(abs, stat);
  try {
    const cached = await fsp.stat(out);
    if (cached.isFile() && cached.size > 0) return out;
  } catch {
    // No cache yet.
  }
  if (signal?.aborted) throw new Error("转码已取消");

  let job = transcodeInflight.get(out);
  if (!job) {
    job = startTranscodeJob(abs, dir, out, version);
    transcodeInflight.set(out, job);
  }
  const current = job;
  current.waiters += 1;
  // Somebody came back before the grace window elapsed: cancel the kill.
  if (current.killTimer) {
    clearTimeout(current.killTimer);
    current.killTimer = null;
  }

  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    current.waiters -= 1;
    if (current.waiters > 0 || current.settled) return;
    current.killTimer = setTimeout(() => {
      current.killTimer = null;
      if (current.waiters <= 0 && !current.settled) current.abort();
    }, TRANSCODE_ABORT_GRACE_MS);
  };
  signal?.addEventListener("abort", leave, { once: true });
  try {
    return await current.promise;
  } finally {
    signal?.removeEventListener("abort", leave);
    leave();
  }
}

interface StreamTarget {
  abs: string;
  stat: fs.Stats;
  contentType: string;
}

/**
 * Chooses the original file or its cached H.264 version for a stream request.
 * When `allowTranscode` is false (HEAD requests), an existing cache entry is
 * reused but a missing one never starts a fresh conversion: a HEAD only needs
 * response headers, and a 15-minute transcode would occupy one of the two
 * global slots while sending no video at all.
 */
async function resolveStreamTarget(
  relPath: string,
  abs: string,
  stat: fs.Stats,
  transcode: boolean,
  allowTranscode = true,
  signal?: AbortSignal
): Promise<StreamTarget> {
  if (!transcode) return { abs, stat, contentType: getLocalVideoContentType(relPath) };
  const info = await getLocalMediaInfo(relPath);
  if (!info || !checkVideoCodec(info.videoCodec).unplayable) {
    return { abs, stat, contentType: getLocalVideoContentType(relPath) };
  }
  if (!allowTranscode) {
    const { out } = transcodeCachePath(abs, stat);
    try {
      const cached = await fsp.stat(out);
      if (cached.isFile() && cached.size > 0) {
        return { abs: out, stat: cached, contentType: "video/mp4" };
      }
    } catch {
      // No cached conversion yet — report the source file's headers only.
    }
    return { abs, stat, contentType: getLocalVideoContentType(relPath) };
  }
  const out = await ensureTranscoded(abs, stat, signal);
  const transcodedStat = await fsp.stat(out);
  return { abs: out, stat: transcodedStat, contentType: "video/mp4" };
}

function failStream(res: Response, err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.status(500).json({ error: `无法准备视频流：${detail}` });
}

/**
 * HEAD response with the same validators as the stream endpoint.
 *
 * No stream slot is taken: a HEAD opens no file descriptor, and the ffprobe it
 * may trigger is already capped by MEDIA_INFO_CONCURRENCY. Holding one of the
 * eight slots while that probe runs only made a burst of HEADs look like eight
 * players to everyone else.
 */
export async function headLocalVideo(
  req: Request,
  res: Response,
  relPath: string,
  transcode = false
): Promise<void> {
  const abs = resolveLocalVideoPath(relPath);
  if (!abs) {
    res.status(400).end();
    return;
  }
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(abs);
    if (!stat.isFile()) throw new Error("Not a file");
  } catch {
    res.status(404).end();
    return;
  }
  try {
    const target = await resolveStreamTarget(relPath, abs, stat, transcode, false);
    const { etag, lastModified } = mediaValidators(target.stat.size, target.stat.mtimeMs);
    res.setHeader("Content-Type", target.contentType);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("ETag", etag);
    res.setHeader("Last-Modified", lastModified);
    if (isNotModified(req, etag, lastModified, target.stat.mtimeMs)) {
      res.status(304).end();
      return;
    }
    res.setHeader("Content-Length", String(target.stat.size));
    res.status(200).end();
  } catch (err) {
    failStream(res, err);
  }
}

/**
 * Streams a local video file with byte-range support for browser seeking.
 *
 * A stream slot is only taken once bytes are about to flow. Preparing a missing
 * H.264 conversion can take minutes, so holding one of the eight slots during
 * that wait made a few abandoned player tabs look like a busy server; the same
 * disconnect now also cancels the conversion instead of letting ffmpeg run out
 * the rest of its 15-minute budget on a page nobody is watching.
 */
export async function serveLocalVideo(
  req: Request,
  res: Response,
  relPath: string,
  transcode = false
): Promise<void> {
  const abs = resolveLocalVideoPath(relPath);
  if (!abs) {
    res.status(400).json({ error: "无效的视频路径" });
    return;
  }

  let stat: fs.Stats;
  try {
    stat = await fsp.stat(abs);
    if (!stat.isFile()) throw new Error("Not a file");
  } catch {
    res.status(404).json({ error: "视频文件不存在" });
    return;
  }

  // A tab that closed, a seek that replaced the request, a page navigation:
  // all of them end the response without ending the request handler, and none
  // of them should leave a conversion running behind them.
  const ac = new AbortController();
  res.on("close", () => {
    // `close` also fires after a normal finish, where the work is already done.
    if (!res.writableEnded) ac.abort();
  });

  let target: StreamTarget;
  try {
    target = await resolveStreamTarget(relPath, abs, stat, transcode, true, ac.signal);
  } catch (err) {
    if (ac.signal.aborted) {
      res.destroy();
      return;
    }
    failStream(res, err);
    return;
  }

  // A conversion that another viewer kept alive can still resolve after this
  // request went away; the response is gone, so stop before touching it.
  if (ac.signal.aborted) {
    res.destroy();
    return;
  }

  const release = acquireStreamSlot();
  if (!release) {
    res.status(503).json({ error: "同时播放的视频太多，请稍后再试" });
    return;
  }

  let handedOff = false;
  try {
    const size = target.stat.size;
    const { etag, lastModified } = mediaValidators(size, target.stat.mtimeMs);
    res.setHeader("Content-Type", target.contentType);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("ETag", etag);
    res.setHeader("Last-Modified", lastModified);

    const range = parseRangeHeader(req.get("range"), size);
    if (range.kind === "none" && isNotModified(req, etag, lastModified, target.stat.mtimeMs)) {
      res.status(304).end();
      return;
    }

    if (range.kind === "unsatisfiable") {
      res.setHeader("Content-Range", `bytes */${size}`);
      res.status(416).end();
      return;
    }

    if (range.kind === "partial") {
      const { start, end } = range;
      res.status(206);
      res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
      res.setHeader("Content-Length", String(end - start + 1));
      // Larger chunks keep high-bitrate local files smooth while seeking/playing.
      const stream = fs.createReadStream(target.abs, {
        start,
        end,
        highWaterMark: 1024 * 1024,
      });
      handedOff = true;
      pipeWithRelease(stream, req, res, release);
      return;
    }

    res.setHeader("Content-Length", String(size));
    const stream = fs.createReadStream(target.abs, { highWaterMark: 1024 * 1024 });
    handedOff = true;
    pipeWithRelease(stream, req, res, release);
  } catch (err) {
    failStream(res, err);
  } finally {
    if (!handedOff) release();
  }
}

/** Reads container duration in seconds; resolves null when ffprobe is unavailable. */
function probeDurationSec(abs: string): Promise<number | null> {
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const child = spawn(
      ffprobeBinary(),
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=nw=1:nk=1",
        abs,
      ],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true }
    );
    timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, THUMB_PROBE_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      out += String(chunk);
    });
    child.on("error", () => finish(null));
    child.on("close", () => {
      const value = Number.parseFloat(out.trim());
      finish(Number.isFinite(value) && value > 0 ? value : null);
    });
  });
}

/**
 * Title cards, black fades and "episode 01" cards all sit in the first seconds, so sampling a
 * fixed offset advertises the wrong frame. Sample ~10% in (capped) and walk backwards as fallback.
 */
export function thumbnailOffsets(durationSec: number | null): string[] {
  const wanted: number[] = [];
  if (durationSec && durationSec > 0) {
    wanted.push(Math.min(Math.max(durationSec * 0.1, 2), 90));
  } else {
    wanted.push(10);
  }
  wanted.push(10, 3, 0);
  const seen = new Set<number>();
  const offsets: string[] = [];
  for (const value of wanted) {
    const rounded = Math.round(value * 100) / 100;
    if (durationSec && durationSec > 0 && rounded >= durationSec) continue;
    if (seen.has(rounded)) continue;
    seen.add(rounded);
    offsets.push(String(rounded));
  }
  return offsets.length > 0 ? offsets : ["0"];
}

let binaryWarned = false;
let failureWarned = false;

/** Surfaces a missing ffmpeg once, since every card would otherwise fail silently. */
function warnMissingBinaryOnce(reason: string): void {
  if (binaryWarned) return;
  binaryWarned = true;
  console.warn(
    `[thumb] 无法执行 ${ffmpegBinary()}：${reason}。` +
      `缩略图与媒体信息不可用，请安装 ffmpeg 或在 .env 中设置 FFMPEG_PATH。`
  );
}

/** One-time notice for an ffmpeg that runs but fails, so the cause is visible in the log. */
function warnThumbFailureOnce(reason: string): void {
  if (failureWarned) return;
  failureWarned = true;
  console.warn(`[thumb] 抽帧失败（后续同类失败不再提示）：${reason}`);
}

/**
 * Extracts one frame with ffmpeg and caches it by file identity. The key uses
 * the resolved absolute path, not the library-relative one: switching the video
 * directory can put a completely different file at the same relative path, and
 * it must not inherit the old poster. Same identity as the media-info cache.
 */
async function generateThumbnail(
  abs: string,
  mtimeMs: number,
  size: number
): Promise<string | null> {
  const key = crypto
    .createHash("sha256")
    .update(`thumb-v4|${abs}|${mtimeMs}|${size}`)
    .digest("hex");
  const target = path.join(THUMB_DIR, `${key}.jpg`);
  if (exists(target)) return target;

  const inflight = thumbInflight.get(target);
  if (inflight) return inflight;

  const job = (async () => {
    const release = await acquireThumbSlot();
    try {
      fs.mkdirSync(THUMB_DIR, { recursive: true });
      const durationSec = await probeDurationSec(abs);
      // Kept as a fallback so a legitimately dark episode still gets a poster instead of nothing.
      let bestTmp = "";
      let bestSize = 0;
      for (const offset of thumbnailOffsets(durationSec)) {
        const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp.jpg`;
        const args = [
          "-hide_banner",
          "-loglevel",
          "error",
          "-ss",
          offset,
          "-i",
          abs,
          "-frames:v",
          "1",
          "-vf",
          "scale=960:-2:flags=lanczos",
          "-q:v",
          "2",
          "-y",
          tmp,
        ];
        const ok = await new Promise<boolean>((resolve) => {
          let timer: ReturnType<typeof setTimeout> | null = null;
          let settled = false;
          const finish = (value: boolean) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(value);
          };
          const child = spawn(ffmpegBinary(), args, {
            stdio: ["ignore", "ignore", "pipe"],
            windowsHide: true,
          });
          let stderr = "";
          let spawnFailed = false;
          child.stderr?.on("data", (chunk: Buffer) => {
            if (stderr.length < 2000) stderr += String(chunk);
          });
          timer = setTimeout(() => {
            child.kill();
            finish(false);
          }, THUMB_TIMEOUT_MS);
          child.on("error", (err) => {
            spawnFailed = true;
            warnMissingBinaryOnce((err as Error).message);
            finish(false);
          });
          child.on("close", (code) => {
            const ok = code === 0 && exists(tmp);
            // A spawn error already reported the cause; the close event just echoes it.
            if (!ok && !spawnFailed) {
              warnThumbFailureOnce(`退出码 ${code}: ${stderr.trim().slice(0, 300)}`);
            }
            finish(ok);
          });
        });
        if (ok) {
          let bytes = 0;
          try {
            bytes = fs.statSync(tmp).size;
          } catch {
            bytes = 0;
          }
          if (bytes >= THUMB_ACCEPT_BYTES) {
            if (bestTmp) {
              try {
                fs.unlinkSync(bestTmp);
              } catch {
                // Best-effort cleanup of the discarded candidate.
              }
            }
            fs.renameSync(tmp, target);
            return target;
          }
          if (bytes > bestSize) {
            if (bestTmp) {
              try {
                fs.unlinkSync(bestTmp);
              } catch {
                // Best-effort cleanup of the previous candidate.
              }
            }
            bestTmp = tmp;
            bestSize = bytes;
            continue;
          }
        }
        try {
          fs.unlinkSync(tmp);
        } catch {
          // Temp file may already be gone.
        }
      }
      if (bestTmp) {
        try {
          fs.renameSync(bestTmp, target);
          return target;
        } catch {
          return null;
        }
      }
      return null;
    } finally {
      release();
    }
  })();

  thumbInflight.set(target, job);
  try {
    return await job;
  } finally {
    thumbInflight.delete(target);
  }
}

/** Serves a cached (or freshly generated) JPEG thumbnail for a local video. */
export async function serveLocalThumbnail(
  req: Request,
  res: Response,
  relPath: string,
  rootPath?: string
): Promise<void> {
  const abs = resolveLocalVideoPath(relPath, rootPath);
  if (!abs) {
    res.status(400).json({ error: "无效的视频路径" });
    return;
  }

  let mtimeMs: number;
  let size: number;
  try {
    const stat = await fsp.stat(abs);
    if (!stat.isFile()) throw new Error("Not a file");
    mtimeMs = stat.mtimeMs;
    size = stat.size;
  } catch {
    res.status(404).end();
    return;
  }

  // Thumbnail URLs are stable (`?v=4`), so an immutable day-long cache would
  // keep showing the old frame after a video is replaced in place. Validators
  // come from the source video's size+mtime — the same identity used by the
  // thumbnail cache key — and are checked *before* any frame extraction.
  const { etag, lastModified } = mediaValidators(size, mtimeMs);
  res.setHeader("ETag", etag);
  res.setHeader("Last-Modified", lastModified);
  res.setHeader("Cache-Control", "no-cache");
  if (isNotModified(req, etag, lastModified, mtimeMs)) {
    res.status(304).end();
    return;
  }

  const thumb = await generateThumbnail(abs, mtimeMs, size);
  if (!thumb) {
    res.status(404).end();
    return;
  }

  res.setHeader("Content-Type", "image/jpeg");
  // We already set the validators above; don't let sendFile overwrite them
  // with ones derived from the cached JPEG's own stat.
  res.sendFile(thumb, {
    etag: false,
    lastModified: false,
    cacheControl: false,
  });
}
