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

export interface LocalVideoListResponse {
  root: string;
  items: LocalVideoItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  /** True when the directory holds more videos than one scan indexes. */
  truncated: boolean;
  /** The scan cap reported by the server, so the UI never hard-codes it. */
  limit: number;
}

export function localVideoStreamUrl(relPath: string, transcode = false): string {
  const suffix = transcode ? "&transcode=1" : "";
  return `/api/local/stream?path=${encodeURIComponent(relPath)}${suffix}`;
}

export function localPlayerUrl(relPath: string): string {
  return `/player/local/${encodeURIComponent(relPath)}`;
}

export function localVideoThumbUrl(relPath: string): string {
  // Keep the cache-buster in sync with the server's thumbnail cache version.
  // Actual invalidation is handled by ETag revalidation on the server.
  return `/api/local/thumb?path=${encodeURIComponent(relPath)}&v=3`;
}

export function decodeLocalPlayerPath(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

async function readJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (body?.error) message = body.error;
    } catch {
      // Ignore non-JSON error bodies.
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

export const localApi = {
  getConfig(): Promise<{ root: string }> {
    return readJson<{ root: string }>("/api/local/config");
  },
  setConfig(dir: string): Promise<{ root: string; ok: boolean }> {
    return readJson<{ root: string; ok: boolean }>("/api/local/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dir }),
    });
  },
  lan(): Promise<{ enabled: boolean; port: number; addresses: string[] }> {
    return readJson<{ enabled: boolean; port: number; addresses: string[] }>(
      "/api/local/lan"
    );
  },
  phoneQr(): Promise<{ dataUrl: string; url: string }> {
    return readJson<{ dataUrl: string; url: string }>("/api/local/qr");
  },
  siblings(relPath: string, signal?: AbortSignal): Promise<{
    root: string;
    dir: string;
    paths: string[];
  }> {
    return readJson<{ root: string; dir: string; paths: string[] }>(
      `/api/local/siblings?path=${encodeURIComponent(relPath)}`,
      { signal }
    );
  },
  mediaInfo(
    relPath: string,
    signal?: AbortSignal
  ): Promise<LocalMediaInfo> {
    return readJson<LocalMediaInfo>(
      `/api/local/media-info?path=${encodeURIComponent(relPath)}`,
      { signal }
    );
  },
  listVideos(
    params: { q?: string; dir?: string; page?: number; pageSize?: number },
    signal?: AbortSignal
  ): Promise<LocalVideoListResponse> {
    const search = new URLSearchParams();
    if (params.q) search.set("q", params.q);
    if (params.dir) search.set("dir", params.dir);
    search.set("page", String(params.page || 0));
    search.set("pageSize", String(params.pageSize || 24));
    return readJson<LocalVideoListResponse>(`/api/local/videos?${search}`, {
      signal,
    });
  },
};

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, index);
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

export function formatFileDate(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
