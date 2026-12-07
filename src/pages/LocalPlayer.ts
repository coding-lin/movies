import { icons } from "../icons";
import {
  decodeLocalPlayerPath,
  formatFileSize,
  localApi,
  localPlayerUrl,
  localVideoStreamUrl,
  localVideoThumbUrl,
} from "../localApi";
import {
  clearProgress,
  formatPlaybackTime,
  getPlaybackPrefs,
  getProgress,
  savePlaybackPrefs,
  saveProgress,
} from "../localPlayback";
import { createPlayer, type PlayerHandle } from "../players";
import { createThemePicker } from "../themePicker";
import { navigate } from "../router";
import { escapeHtml } from "../utils";
import type { ViewCleanup } from "./LocalBrowse";

export function mountLocalPlayer(
  container: HTMLElement,
  encodedPath: string
): ViewCleanup {
  const relPath = decodeLocalPlayerPath(encodedPath);
  const fileName = relPath.split("/").pop() || relPath;
  const ac = new AbortController();
  const { signal } = ac;

  const shell = document.createElement("div");
  shell.className = "local-player-page";

  const header = document.createElement("header");
  header.className = "local-player-header";
  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "local-back-btn";
  backBtn.innerHTML = `${icons.arrowLeft("local-icon-svg")}<span>返回</span>`;
  backBtn.addEventListener("click", () => navigate("/"), { signal });

  const titleBox = document.createElement("div");
  titleBox.className = "local-player-title-box";
  titleBox.innerHTML = `<h1 class="local-player-title" title="${escapeHtml(relPath)}">${escapeHtml(fileName)}</h1><p class="local-player-path">${escapeHtml(relPath)}</p><p class="local-player-meta">正在读取文件信息…</p>`;
  const metaLine = titleBox.querySelector<HTMLParagraphElement>(".local-player-meta");

  const actions = document.createElement("div");
  actions.className = "local-player-actions";
  const themePicker = createThemePicker(signal, true);
  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.className = "local-text-btn local-episode-btn";
  prevBtn.innerHTML = `${icons.chevronLeft("local-icon-svg")}<span>上一集</span>`;
  prevBtn.disabled = true;
  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "local-text-btn local-episode-btn";
  nextBtn.innerHTML = `<span>下一集</span>${icons.chevronRight("local-icon-svg")}`;
  nextBtn.disabled = true;
  actions.append(themePicker.button, prevBtn, nextBtn);
  header.append(backBtn, titleBox, actions);

  const wrap = document.createElement("div");
  wrap.className = "local-player-wrap";

  // Artplayer replaces the mount point's entire HTML, so the player gets its own
  // stage and the loading/error overlay stays outside as a sibling.
  const stage = document.createElement("div");
  stage.className = "local-player-stage";

  const status = document.createElement("div");
  status.className = "local-player-status";
  status.textContent = "正在加载本地视频…";

  shell.append(header, themePicker.panel, wrap);
  wrap.append(stage, status);
  container.replaceChildren(shell);

  const prefs = getPlaybackPrefs();
  let handle: PlayerHandle | null = null;
  let video: HTMLVideoElement | null = null;
  let disposed = false;
  let root = "";
  let savedTime = 0;
  let siblings: string[] = [];
  let currentIndex = -1;
  let prefsTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSaved = 0;

  function saveCurrentProgress() {
    if (!video) return;
    if (!Number.isFinite(video.currentTime) || video.currentTime <= 0) return;
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    if (duration > 0 && video.currentTime >= duration - 2) {
      clearProgress(root, relPath);
      return;
    }
    saveProgress(root, relPath, video.currentTime, duration);
  }

  function queuePrefsSave() {
    if (!video) return;
    if (prefsTimer) clearTimeout(prefsTimer);
    prefsTimer = setTimeout(() => {
      prefsTimer = null;
      if (!video) return;
      savePlaybackPrefs({
        volume: video.volume,
        muted: video.muted,
        playbackRate: video.playbackRate,
      });
    }, 400);
  }

  /**
   * Persists everything now. A closed tab or a backgrounded phone never reaches
   * destroy(), so without this the last write could be up to 3s stale.
   */
  function flushPlaybackState() {
    if (!video) return;
    saveCurrentProgress();
    if (prefsTimer) {
      clearTimeout(prefsTimer);
      prefsTimer = null;
      savePlaybackPrefs({
        volume: video.volume,
        muted: video.muted,
        playbackRate: video.playbackRate,
      });
    }
  }

  function applyPrefs() {
    if (!video) return;
    video.volume = prefs.volume;
    video.muted = prefs.muted;
    video.playbackRate = prefs.playbackRate;
  }

  function updateEpisodeButtons() {
    prevBtn.disabled = currentIndex <= 0;
    nextBtn.disabled = currentIndex < 0 || currentIndex >= siblings.length - 1;
    const prev = siblings[currentIndex - 1];
    const next = siblings[currentIndex + 1];
    prevBtn.title = prev ? prev.split("/").pop() || prev : "";
    nextBtn.title = next ? next.split("/").pop() || next : "";
  }

  async function loadEpisodes() {
    try {
      const data = await localApi.siblings(relPath, signal);
      if (signal.aborted) return;
      siblings = data.paths;
      currentIndex = siblings.indexOf(relPath);
      updateEpisodeButtons();
    } catch {
      // Episode navigation is optional; playback still works without it.
    }
  }

  async function loadMediaInfo() {
    if (!metaLine) return;
    try {
      const info = await localApi.mediaInfo(relPath, signal);
      if (signal.aborted) return;
      const parts: string[] = [];
      if (info.width > 0 && info.height > 0) {
        parts.push(`${info.width}×${info.height}`);
      }
      if (info.videoCodec) parts.push(info.videoCodec.toUpperCase());
      if (info.audioCodec) parts.push(info.audioCodec.toUpperCase());
      if (info.bitrate > 0) parts.push(`${(info.bitrate / 1_000_000).toFixed(1)} Mbps`);
      if (info.duration > 0) parts.push(formatPlaybackTime(info.duration));
      if (info.size > 0) parts.push(formatFileSize(info.size));
      metaLine.textContent = parts.length > 0 ? parts.join(" · ") : "文件信息不可用";
    } catch {
      if (!signal.aborted) metaLine.textContent = "文件信息不可用";
    }
  }

  function goToEpisode(delta: number) {
    const target = siblings[currentIndex + delta];
    if (!target) return;
    saveCurrentProgress();
    navigate(localPlayerUrl(target));
  }

  prevBtn.addEventListener("click", () => goToEpisode(-1), { signal });
  nextBtn.addEventListener("click", () => goToEpisode(1), { signal });

  /** Everything that needs the real media element, wired once it exists. */
  function wire(media: HTMLVideoElement) {
    media.addEventListener(
      "loadedmetadata",
      () => {
        applyPrefs();
        if (
          metaLine &&
          metaLine.textContent === "正在读取文件信息…" &&
          media.videoWidth > 0
        ) {
          metaLine.textContent = `${media.videoWidth}×${media.videoHeight} · 浏览器解码`;
        }
        if (
          savedTime > 1 &&
          Number.isFinite(media.duration) &&
          savedTime < media.duration - 5
        ) {
          try {
            media.currentTime = savedTime;
          } catch {
            // Some codecs do not allow seeking before playback starts.
          }
        }
        void media.play().catch(() => {});
      },
      { signal }
    );

    media.addEventListener(
      "error",
      () => {
        status.hidden = false;
        status.innerHTML = `<strong>无法播放这个文件</strong><span>浏览器可能不支持该视频编码（例如 MKV/AVI 内的部分编码）。可尝试 MP4（H.264）文件，或检查文件格式。</span>`;
      },
      { signal }
    );

    media.addEventListener("volumechange", queuePrefsSave, { signal });
    media.addEventListener("ratechange", queuePrefsSave, { signal });

    media.addEventListener(
      "timeupdate",
      () => {
        const now = Date.now();
        if (now - lastSaved < 3000) return;
        lastSaved = now;
        saveCurrentProgress();
      },
      { signal }
    );

    media.addEventListener(
      "ended",
      () => {
        clearProgress(root, relPath);
      },
      { signal }
    );
  }

  // pagehide covers closing/reloading the tab (including bfcache navigation),
  // visibilitychange covers mobile backgrounding and app switching.
  window.addEventListener("pagehide", flushPlaybackState, { signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.visibilityState === "hidden") flushPlaybackState();
    },
    { signal }
  );

  window.addEventListener(
    "keydown",
    (e) => {
      if (document.fullscreenElement) return;
      if (e.key === "Escape") {
        e.preventDefault();
        navigate("/");
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA)$/.test(target.tagName)) return;
      if (!video) return;
      if (e.key === " " || e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (video.paused) void video.play().catch(() => {});
        else video.pause();
      } else if (e.key === "ArrowLeft" || e.key.toLowerCase() === "j") {
        e.preventDefault();
        if (Number.isFinite(video.duration)) {
          video.currentTime = Math.max(0, video.currentTime - 5);
        }
      } else if (e.key === "ArrowRight" || e.key.toLowerCase() === "l") {
        e.preventDefault();
        if (Number.isFinite(video.duration)) {
          video.currentTime = Math.min(video.duration, video.currentTime + 5);
        }
      } else if (e.key === "PageUp" || e.key.toLowerCase() === "p") {
        e.preventDefault();
        goToEpisode(-1);
      } else if (e.key === "PageDown" || e.key.toLowerCase() === "n") {
        e.preventDefault();
        goToEpisode(1);
      } else if (e.key.toLowerCase() === "f") {
        e.preventDefault();
        if (document.fullscreenElement) void document.exitFullscreen();
        else void wrap.requestFullscreen?.();
      }
    },
    { signal }
  );

  void (async () => {
    // Resolve the resume point before the player loads, so the first metadata
    // event can seek instead of the video starting from zero and jumping.
    try {
      root = (await localApi.getConfig()).root;
    } catch {
      // Playback works even if config cannot be read.
    }
    if (disposed) return;
    savedTime = getProgress(root, relPath);

    try {
      handle = await createPlayer({
        container: stage,
        url: localVideoStreamUrl(relPath),
        poster: localVideoThumbUrl(relPath),
        prefs,
      });
    } catch (err) {
      if (!disposed) {
        status.hidden = false;
        status.innerHTML = `<strong>播放器加载失败</strong><span>${escapeHtml(
          err instanceof Error ? err.message : String(err)
        )}</span>`;
      }
      return;
    }
    if (disposed) {
      handle.destroy();
      handle = null;
      return;
    }

    video = handle.video;
    wire(video);
    // Artplayer draws its own loading state, so the page's overlay is only
    // needed until the player exists, and again if playback fails.
    status.hidden = true;
    void loadEpisodes();
    void loadMediaInfo();
  })();

  return {
    destroy() {
      disposed = true;
      flushPlaybackState();
      if (video) {
        try {
          video.pause();
        } catch {
          // The element may already be detached by the player's teardown.
        }
      }
      if (handle) {
        handle.destroy();
        handle = null;
      }
      video = null;
      ac.abort();
      container.replaceChildren();
    },
  };
}
