import { icons } from "../icons";
import { checkVideoCodec } from "../codecSupport";
import { KEY_PRIORITY, onGlobalKeydown } from "../keyboard";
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
import { createPhoneWatchButton } from "../mobileWatch";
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
  backBtn.addEventListener("click", () => goBack(), { signal });

  const titleBox = document.createElement("div");
  titleBox.className = "local-player-title-box";
  titleBox.innerHTML = `<h1 class="local-player-title" title="${escapeHtml(relPath)}">${escapeHtml(fileName)}</h1><p class="local-player-path">${escapeHtml(relPath)}</p><p class="local-player-meta">正在读取文件信息…</p>`;
  const metaLine = titleBox.querySelector<HTMLParagraphElement>(".local-player-meta");

  const actions = document.createElement("div");
  actions.className = "local-player-actions";
  const themePicker = createThemePicker(signal, true);
  const episodesBtn = document.createElement("button");
  episodesBtn.type = "button";
  episodesBtn.className = "local-icon-btn local-theme-icon-btn";
  episodesBtn.innerHTML = icons.list("local-icon-svg");
  episodesBtn.setAttribute("aria-label", "剧集列表");
  episodesBtn.setAttribute("aria-expanded", "false");
  episodesBtn.title = "剧集列表";
  // Enabled once the sibling list arrives; a lone file has nothing to show.
  episodesBtn.disabled = true;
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
  actions.append(
    createPhoneWatchButton(signal),
    themePicker.button,
    episodesBtn,
    prevBtn,
    nextBtn
  );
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

  // Tiny badge shown while a transcoded stream is being prepared.
  const codecNotice = document.createElement("div");
  codecNotice.className = "local-codec-badge";
  codecNotice.hidden = true;

  const drawer = document.createElement("aside");
  drawer.className = "local-episodes";
  drawer.hidden = true;
  drawer.innerHTML = `<div class="local-episodes-head"><span class="local-episodes-title">剧集</span><button type="button" class="local-episodes-close" aria-label="关闭剧集列表">${icons.x("local-icon-svg")}</button></div><ol class="local-episodes-list"></ol>`;

  const nextUp = document.createElement("div");
  nextUp.className = "local-nextup";
  nextUp.hidden = true;
  nextUp.innerHTML = `
    <p class="local-nextup-label">即将播放下一集</p>
    <p class="local-nextup-name"></p>
    <div class="local-nextup-actions">
      <button type="button" class="local-text-btn local-nextup-cancel">取消</button>
      <button type="button" class="local-text-btn local-nextup-now">立即播放</button>
    </div>
  `;

  shell.append(header, themePicker.panel, wrap);
  wrap.append(stage, status, codecNotice, drawer, nextUp);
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
      episodesBtn.disabled = siblings.length <= 1;
      renderEpisodes();
    } catch {
      // Episode navigation is optional; playback still works without it.
    }
  }

  /** Browser has no decoder for this codec; the stream endpoint serves H.264. */
  function showTranscodeNotice(label: string) {
    codecNotice.textContent = "转码模式";
    codecNotice.title = `视频轨是 ${label} 编码，浏览器无法直接解码。服务端正在提供 H.264 版本，首次播放需要等待转码完成。`;
    codecNotice.hidden = false;
  }

  type MediaInfo = Awaited<ReturnType<typeof localApi.mediaInfo>>;

  function renderMediaInfo(info: MediaInfo | null) {
    if (!metaLine) return;
    if (!info) {
      metaLine.textContent = "文件信息不可用";
      return;
    }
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
  }

  /**
   * Leaves the player without stacking a second history entry: when the list is
   * already behind us, go back to it (returning to `/search?q=…` intact); a
   * deep-linked player has nothing behind it, so opening the list is the only
   * way out that does not dump the viewer out of the app.
   */
  function goBack() {
    const idx = Number(window.history.state?.idx);
    if (Number.isFinite(idx) && idx > 0) {
      window.history.back();
      return;
    }
    navigate("/");
  }

  function goToEpisode(delta: number) {
    const target = siblings[currentIndex + delta];
    if (!target) return;
    saveCurrentProgress();
    // Replace, not push: hopping through a whole season must still be a single
    // history entry, so "back" returns to the list instead of episode N-1.
    navigate(localPlayerUrl(target), { replace: true });
  }

  const episodesList = drawer.querySelector<HTMLOListElement>(".local-episodes-list");

  function renderEpisodes() {
    if (!episodesList) return;
    const frag = document.createDocumentFragment();
    siblings.forEach((path, index) => {
      const name = path.split("/").pop() || path;
      const item = document.createElement("li");
      const row = document.createElement("button");
      row.type = "button";
      row.className = "local-episode-row";
      if (index === currentIndex) {
        row.classList.add("is-current");
        row.setAttribute("aria-current", "true");
      }
      row.innerHTML = `<span class="local-episode-index">${String(index + 1).padStart(2, "0")}</span><span class="local-episode-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>`;
      row.addEventListener(
        "click",
        () => {
          closeDrawer();
          if (index === currentIndex) return;
          saveCurrentProgress();
          navigate(localPlayerUrl(path), { replace: true });
        },
        { signal }
      );
      item.appendChild(row);
      frag.appendChild(item);
    });
    episodesList.replaceChildren(frag);
  }

  function openDrawer() {
    drawer.hidden = false;
    episodesBtn.setAttribute("aria-expanded", "true");
    episodesList
      ?.querySelector(".local-episode-row.is-current")
      ?.scrollIntoView({ block: "nearest" });
  }

  function closeDrawer() {
    drawer.hidden = true;
    episodesBtn.setAttribute("aria-expanded", "false");
  }

  let nextUpTimer: ReturnType<typeof setInterval> | null = null;
  const AUTOPLAY_SECONDS = 5;
  const nextUpLabel = nextUp.querySelector<HTMLParagraphElement>(".local-nextup-label");
  const nextUpName = nextUp.querySelector<HTMLParagraphElement>(".local-nextup-name");

  function cancelNextUp() {
    if (nextUpTimer) {
      clearInterval(nextUpTimer);
      nextUpTimer = null;
    }
    nextUp.hidden = true;
  }

  /** Shown when a file finishes and the folder has a following video. */
  function startNextUp() {
    const next = siblings[currentIndex + 1];
    if (!next || !nextUpLabel || !nextUpName) return;
    nextUpName.textContent = next.split("/").pop() || next;
    let remaining = AUTOPLAY_SECONDS;
    nextUpLabel.textContent = `即将播放下一集 · ${remaining} 秒`;
    nextUp.hidden = false;
    nextUpTimer = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        cancelNextUp();
        goToEpisode(1);
        return;
      }
      nextUpLabel.textContent = `即将播放下一集 · ${remaining} 秒`;
    }, 1000);
  }

  episodesBtn.addEventListener(
    "click",
    () => {
      if (drawer.hidden) openDrawer();
      else closeDrawer();
    },
    { signal }
  );
  drawer
    .querySelector(".local-episodes-close")
    ?.addEventListener("click", closeDrawer, { signal });
  nextUp
    .querySelector(".local-nextup-cancel")
    ?.addEventListener("click", cancelNextUp, { signal });
  nextUp.querySelector(".local-nextup-now")?.addEventListener(
    "click",
    () => {
      cancelNextUp();
      goToEpisode(1);
    },
    { signal }
  );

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

    // Once the picture is actually playing the explanation has served its
    // purpose; a small badge must not sit on top of the video indefinitely.
    media.addEventListener(
      "playing",
      () => {
        setTimeout(() => {
          if (!disposed) codecNotice.hidden = true;
        }, 3000);
      },
      { signal }
    );

    media.addEventListener("volumechange", queuePrefsSave, { signal });
    media.addEventListener("ratechange", queuePrefsSave, { signal });

    // Any deliberate playback (replay, seek back) drops the auto-advance offer.
    media.addEventListener("play", cancelNextUp, { signal });
    media.addEventListener("seeking", cancelNextUp, { signal });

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
        startNextUp();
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

  // Player shortcuts outrank spatial navigation. An open overlay (phone
  // dialog) outranks these, so Escape in the dialog won't navigate away.
  onGlobalKeydown(
    (e) => {
      if (document.fullscreenElement) return false;
      if (e.key === "Escape") {
        // Close the episode drawer before leaving the page.
        if (!drawer.hidden) {
          closeDrawer();
          return true;
        }
        goBack();
        return true;
      }
      const target = e.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA)$/.test(target.tagName)) return false;
      if (!video) return false;
      if (e.key === " " || e.key.toLowerCase() === "k") {
        if (video.paused) void video.play().catch(() => {});
        else video.pause();
        return true;
      } else if (e.key === "ArrowLeft" || e.key.toLowerCase() === "j") {
        if (Number.isFinite(video.duration)) {
          video.currentTime = Math.max(0, video.currentTime - 5);
        }
        return true;
      } else if (e.key === "ArrowRight" || e.key.toLowerCase() === "l") {
        if (Number.isFinite(video.duration)) {
          video.currentTime = Math.min(video.duration, video.currentTime + 5);
        }
        return true;
      } else if (e.key === "PageUp" || e.key.toLowerCase() === "p") {
        goToEpisode(-1);
        return true;
      } else if (e.key === "PageDown" || e.key.toLowerCase() === "n") {
        goToEpisode(1);
        return true;
      } else if (e.key.toLowerCase() === "f") {
        if (document.fullscreenElement) void document.exitFullscreen();
        else void wrap.requestFullscreen?.();
        return true;
      }
      return false;
    },
    KEY_PRIORITY.PLAYER,
    signal
  );

  void (async () => {
    // Resolve the resume point and the codec before the player loads: a codec
    // the browser cannot decode has to start on the transcoded URL directly,
    // otherwise it would show a black frame before the switch could happen.
    const [configResult, infoResult] = await Promise.allSettled([
      localApi.getConfig(),
      localApi.mediaInfo(relPath, signal),
    ]);
    if (configResult.status === "fulfilled") root = configResult.value.root;
    const mediaInfo = infoResult.status === "fulfilled" ? infoResult.value : null;
    if (disposed) return;
    savedTime = getProgress(root, relPath);

    const verdict = checkVideoCodec(mediaInfo?.videoCodec);
    const needsTranscode = verdict.unplayable;

    try {
      handle = await createPlayer({
        container: stage,
        url: localVideoStreamUrl(relPath, needsTranscode),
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
    renderMediaInfo(mediaInfo);
    if (needsTranscode) showTranscodeNotice(verdict.label);
  })();

  return {
    destroy() {
      disposed = true;
      cancelNextUp();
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
