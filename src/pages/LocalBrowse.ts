import { icons } from "../icons";
import {
  formatFileDate,
  formatFileSize,
  localApi,
  localPlayerUrl,
  localVideoThumbUrl,
  type LocalVideoItem,
} from "../localApi";
import {
  clearProgress,
  formatPlaybackTime,
  getProgressSnapshot,
  listContinueWatching,
} from "../localPlayback";
import { createPhoneWatchButton } from "../mobileWatch";
import { navigate } from "../router";
import { createThemePicker } from "../themePicker";
import { cn, escapeHtml, observeResponsiveGrid } from "../utils";

export interface ViewCleanup {
  destroy: () => void;
}

interface BrowseOptions {
  searchMode?: boolean;
}

export function mountLocalBrowse(
  container: HTMLElement,
  options: BrowseOptions = {}
): ViewCleanup {
  const ac = new AbortController();
  const { signal } = ac;
  const searchMode = Boolean(options.searchMode);

  let query = searchMode
    ? (new URLSearchParams(window.location.search).get("q") || "").trim()
    : "";
  let page = 0;
  let totalPages = 1;
  let total = 0;
  let truncated = false;
  let scanLimit = 0;
  let root = "";
  let items: LocalVideoItem[] = [];
  let loading = true;
  let error = "";
  let requestId = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let dirPanelOpen = false;

  let resizeRequestTimer: ReturnType<typeof setTimeout> | null = null;
  let gridState = observeResponsiveGrid(
    false,
    (next) => {
      gridState = next;
      renderGrid();
      if (resizeRequestTimer) clearTimeout(resizeRequestTimer);
      resizeRequestTimer = setTimeout(() => {
        resizeRequestTimer = null;
        void loadVideos();
      }, 150);
    },
    signal
  );

  function getLocalCols(): number {
    const w = typeof window === "undefined" ? 1280 : window.innerWidth;
    const cap = w >= 1280 ? 6 : w >= 768 ? 5 : w >= 640 ? 3 : 2;
    return Math.max(1, Math.min(cap, gridState.colsPerRow));
  }

  const shell = document.createElement("div");
  shell.className = "browse-page browse-page--local";

  const topBar = document.createElement("div");
  topBar.className = "local-topbar";

  const leftGroup = document.createElement("div");
  leftGroup.className = "local-topbar-left";

  if (searchMode) {
    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "local-icon-btn";
    backBtn.setAttribute("aria-label", "返回");
    backBtn.innerHTML = icons.arrowLeft("local-icon-svg");
    backBtn.addEventListener("click", () => navigate("/"), { signal });
    leftGroup.appendChild(backBtn);
  } else {
    const brand = document.createElement("div");
    brand.className = "local-brand";
    brand.innerHTML = `${icons.film("local-brand-icon")}<span>本地视频</span>`;
    leftGroup.appendChild(brand);
  }

  let input: HTMLInputElement | null = null;
  if (searchMode) {
    const searchBox = document.createElement("div");
    searchBox.className = "local-search-box";
    searchBox.innerHTML = icons.search("local-search-icon");
    input = document.createElement("input");
    input.type = "search";
    input.className = "local-search-input";
    input.placeholder = "搜索电脑中的视频文件名";
    input.setAttribute("aria-label", "搜索本地视频");
    input.value = query;
    searchBox.appendChild(input);
    leftGroup.appendChild(searchBox);
  }

  const rightGroup = document.createElement("div");
  rightGroup.className = "local-topbar-right";

  if (!searchMode) {
    const searchBtn = document.createElement("button");
    searchBtn.type = "button";
    searchBtn.className = "local-text-btn";
    searchBtn.innerHTML = `${icons.search("local-icon-svg")}<span>搜索</span>`;
    searchBtn.addEventListener("click", () => navigate("/search"), { signal });
    rightGroup.appendChild(searchBtn);
  }

  rightGroup.appendChild(createPhoneWatchButton(signal));

  const dirBtn = document.createElement("button");
  dirBtn.type = "button";
  dirBtn.className = "local-text-btn local-dir-btn";
  dirBtn.innerHTML = `<span class="local-dir-btn-icon">⌂</span><span>视频目录</span>`;
  dirBtn.setAttribute("aria-expanded", "false");
  rightGroup.appendChild(dirBtn);

  const themePicker = createThemePicker(signal);
  rightGroup.appendChild(themePicker.button);
  topBar.append(leftGroup, rightGroup);

  const dirPanel = document.createElement("div");
  dirPanel.className = "local-dir-panel";
  dirPanel.hidden = true;
  const dirLabel = document.createElement("span");
  dirLabel.className = "local-dir-label";
  dirLabel.textContent = "当前目录";
  const dirPath = document.createElement("span");
  dirPath.className = "local-dir-path";
  dirPath.textContent = "正在读取…";
  const dirInput = document.createElement("input");
  dirInput.type = "text";
  dirInput.className = "local-dir-input";
  dirInput.placeholder = "输入电脑上的视频文件夹路径，例如 D:\\Movies";
  dirInput.setAttribute("aria-label", "视频文件夹路径");
  const dirSave = document.createElement("button");
  dirSave.type = "button";
  dirSave.className = "local-save-btn";
  dirSave.textContent = "应用";
  const dirMessage = document.createElement("span");
  dirMessage.className = "local-dir-message";
  dirPanel.append(dirLabel, dirPath, dirInput, dirSave, dirMessage);

  dirBtn.addEventListener(
    "click",
    () => {
      dirPanelOpen = !dirPanelOpen;
      dirPanel.hidden = !dirPanelOpen;
      dirBtn.setAttribute("aria-expanded", String(dirPanelOpen));
      if (dirPanelOpen) {
        dirInput.value = root;
        dirInput.focus();
      }
    },
    { signal }
  );

  async function applyDirectory() {
    const value = dirInput.value.trim();
    if (!value) return;
    dirSave.disabled = true;
    dirMessage.textContent = "正在应用…";
    dirMessage.className = "local-dir-message";
    try {
      const result = await localApi.setConfig(value);
      root = result.root;
      dirPath.textContent = root;
      dirMessage.textContent = "已更新";
      dirMessage.className = "local-dir-message is-ok";
      page = 0;
      await loadVideos();
    } catch (err: any) {
      dirMessage.textContent = err?.message || "设置失败";
      dirMessage.className = "local-dir-message is-error";
    } finally {
      dirSave.disabled = false;
    }
  }
  dirSave.addEventListener("click", () => void applyDirectory(), { signal });
  dirInput.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void applyDirectory();
      }
    },
    { signal }
  );

  const stage = document.createElement("div");
  stage.className = "browse-stage local-stage";
  const scanNote = document.createElement("p");
  scanNote.className = "local-scan-note";
  scanNote.setAttribute("role", "status");
  scanNote.hidden = true;
  const continueSection = document.createElement("section");
  continueSection.className = "local-continue";
  continueSection.hidden = true;
  const grid = document.createElement("div");
  grid.className = "local-grid";
  stage.append(continueSection, grid);

  const pagination = document.createElement("div");
  pagination.className = "local-pagination";
  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.className = "local-page-btn";
  prevBtn.innerHTML = icons.chevronLeft("local-icon-svg");
  prevBtn.setAttribute("aria-label", "上一页");
  const pageLabel = document.createElement("span");
  pageLabel.className = "local-page-label";
  pageLabel.textContent = "第 1 / 1 页";
  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "local-page-btn";
  nextBtn.innerHTML = icons.chevronRight("local-icon-svg");
  nextBtn.setAttribute("aria-label", "下一页");
  const countLabel = document.createElement("span");
  countLabel.className = "local-count-label";
  pagination.append(prevBtn, pageLabel, nextBtn, countLabel);

  shell.append(topBar, themePicker.panel, scanNote, dirPanel, stage, pagination);
  container.replaceChildren(shell);

  function renderContinueWatching() {
    if (searchMode) return;
    // Only the two most recently watched files get a card, on phone and desktop alike.
    const items = listContinueWatching(root, 2);
    if (items.length === 0) {
      continueSection.hidden = true;
      continueSection.replaceChildren();
      return;
    }

    continueSection.hidden = false;
    const heading = document.createElement("div");
    heading.className = "local-continue-heading";
    heading.textContent = "继续观看";
    const row = document.createElement("div");
    row.className = "local-continue-row";

    items.forEach((item) => {
      const card = document.createElement("a");
      card.className = "local-continue-card";
      card.href = localPlayerUrl(item.path);
      const percent = Math.round(item.progress);
      const timeLabel = item.duration > 0
        ? `已看 ${formatPlaybackTime(item.time)} / ${formatPlaybackTime(item.duration)}`
        : `已看 ${formatPlaybackTime(item.time)}`;
      card.innerHTML = `
        <div class="local-continue-poster">
          <img src="${escapeHtml(localVideoThumbUrl(item.path))}" alt="" loading="lazy" decoding="async" />
        </div>
        <div class="local-continue-info">
          <span class="local-continue-title" title="${escapeHtml(item.path)}">${escapeHtml(item.name)}</span>
          <span class="local-continue-time">${escapeHtml(timeLabel)}</span>
          <div class="local-continue-bar"><i style="width:${percent}%"></i></div>
        </div>
        <button type="button" class="local-continue-remove" aria-label="从继续观看中移除">×</button>
      `;
      const removeBtn = card.querySelector<HTMLButtonElement>(".local-continue-remove");
      removeBtn?.addEventListener(
        "click",
        (e) => {
          e.preventDefault();
          e.stopPropagation();
          clearProgress(root, item.path);
          renderContinueWatching();
        },
        { signal }
      );
      row.appendChild(card);
    });

    continueSection.replaceChildren(heading, row);
  }

  function renderGrid() {
    const cols = getLocalCols();
    grid.style.setProperty("--local-cols", String(cols));

    if (loading) {
      grid.replaceChildren();
      for (let i = 0; i < cols * 2; i++) {
        const skeleton = document.createElement("div");
        skeleton.className = "local-card local-card--skeleton";
        skeleton.innerHTML = `<div class="local-card-poster"></div><div class="local-card-meta"></div>`;
        grid.appendChild(skeleton);
      }
      return;
    }

    if (error) {
      const empty = document.createElement("div");
      empty.className = "local-empty";
      empty.innerHTML = `<p class="local-empty-title">无法读取视频</p><p class="local-empty-desc">${escapeHtml(error)}</p>`;
      grid.replaceChildren(empty);
      return;
    }

    if (items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "local-empty";
      empty.innerHTML = query
        ? `<p class="local-empty-title">没有找到匹配的视频</p><p class="local-empty-desc">试试其他关键词，或检查视频目录设置</p>`
        : `<p class="local-empty-title">这个目录里还没有视频</p><p class="local-empty-desc">可在电脑上通过“视频目录”切换到存放视频的文件夹</p>`;
      grid.replaceChildren(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    items.forEach((item) => {
      const card = document.createElement("a");
      card.className = "local-card";
      card.href = localPlayerUrl(item.path);
      card.tabIndex = 0;
      card.innerHTML = `
        <div class="local-card-poster">
          <div class="local-card-fallback">${icons.film("local-card-icon")}</div>
          <img class="local-card-img" src="${escapeHtml(localVideoThumbUrl(item.path))}" alt="" loading="lazy" decoding="async" />
          <span class="local-card-ext">${escapeHtml(item.ext.toUpperCase())}</span>
          <span class="local-card-play">${icons.play("local-card-play-icon")}</span>
        </div>
        <div class="local-card-meta">
          <h3 class="local-card-title" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</h3>
          <p class="local-card-info">${escapeHtml(formatFileSize(item.size))} · ${escapeHtml(formatFileDate(item.mtime))}</p>
          <p class="local-card-path" title="${escapeHtml(item.path)}">${escapeHtml(item.path)}</p>
        </div>
      `;
      const thumb = card.querySelector<HTMLImageElement>(".local-card-img");
      if (thumb) {
        thumb.addEventListener("load", () => thumb.classList.add("is-loaded"), {
          signal,
        });
        thumb.addEventListener("error", () => thumb.remove(), { signal });
      }
      const snapshot = getProgressSnapshot(root, item.path);
      const poster = card.querySelector(".local-card-poster");
      if (snapshot && poster && snapshot.percent >= 1) {
        const bar = document.createElement("div");
        bar.className = "local-card-progress";
        bar.title = `已观看 ${Math.round(snapshot.percent)}%`;
        const fill = document.createElement("span");
        // Keep a sliver visible so 1% does not render as an empty track.
        fill.style.width = `${Math.max(2, snapshot.percent).toFixed(1)}%`;
        bar.appendChild(fill);
        poster.appendChild(bar);
      }
      frag.appendChild(card);
    });
    grid.replaceChildren(frag);
  }

  function renderPagination() {
    prevBtn.disabled = loading || page <= 0;
    nextBtn.disabled = loading || page >= totalPages - 1;
    pageLabel.textContent = `第 ${page + 1} / ${totalPages} 页`;
    // Never claim a total we did not actually index.
    countLabel.textContent =
      total <= 0
        ? ""
        : truncated && !query
          ? `已索引 ${total} 个视频`
          : `共 ${total} 个视频`;
    if (truncated && !loading) {
      const cap = scanLimit || 20000;
      scanNote.textContent =
        `列表只包含最新的 ${cap} 个视频。视频目录里的文件数超过单次扫描上限，` +
        `更早的文件没有被索引。把「视频目录」指向更具体的子文件夹，就能完整浏览这一部分。`;
    }
    scanNote.hidden = loading || !truncated;
  }

  async function loadVideos() {
    const currentRequest = ++requestId;
    loading = true;
    error = "";
    renderGrid();
    renderPagination();
    if (!root) {
      try {
        const config = await localApi.getConfig();
        if (signal.aborted) return;
        root = config.root;
        dirPath.textContent = root;
        renderContinueWatching();
      } catch (err: any) {
        if (signal.aborted) return;
        error = err?.message || "无法读取目录配置";
      }
    }
    try {
      const pageSize = getLocalCols() * Math.max(1, gridState.rowsPerPage);
      const data = await localApi.listVideos({ q: query, page, pageSize }, signal);
      if (signal.aborted || currentRequest !== requestId) return;
      root = data.root;
      dirPath.textContent = root;
      renderContinueWatching();
      items = data.items;
      total = data.total;
      totalPages = data.totalPages;
      page = data.page;
      truncated = Boolean(data.truncated);
      scanLimit = data.limit || 0;
    } catch (err: any) {
      if (signal.aborted || currentRequest !== requestId) return;
      if (err?.name === "AbortError") return;
      items = [];
      total = 0;
      totalPages = 1;
      truncated = false;
      error = err?.message || "扫描本地视频失败";
    } finally {
      if (!signal.aborted && currentRequest === requestId) {
        loading = false;
        renderGrid();
        renderPagination();
      }
    }
  }

  function goToPage(next: number) {
    if (next < 0 || next >= totalPages || next === page) return;
    page = next;
    void loadVideos();
  }

  prevBtn.addEventListener("click", () => goToPage(page - 1), { signal });
  nextBtn.addEventListener("click", () => goToPage(page + 1), { signal });

  if (input) {
    input.addEventListener(
      "input",
      () => {
        query = input!.value.trim();
        page = 0;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          const url = new URL(window.location.href);
          if (query) url.searchParams.set("q", query);
          else url.searchParams.delete("q");
          window.history.replaceState(window.history.state || {}, "", url);
          void loadVideos();
        }, 250);
      },
      { signal }
    );
  }

  renderGrid();
  renderPagination();
  void loadVideos();

  return {
    destroy() {
      ac.abort();
      if (debounceTimer) clearTimeout(debounceTimer);
      if (resizeRequestTimer) clearTimeout(resizeRequestTimer);
      container.replaceChildren();
    },
  };
}
