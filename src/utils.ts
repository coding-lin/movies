export function cn(...inputs: (string | false | null | undefined)[]): string {
  return inputs.filter(Boolean).join(" ");
}

export function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Copies text to the clipboard. `navigator.clipboard` is only exposed in secure
 * contexts, so opening the app over plain http on a LAN address would otherwise
 * silently do nothing; the textarea + execCommand path covers that case.
 * Resolves to whether the copy actually happened.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied or the document lost focus; fall through.
  }
  try {
    const field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.position = "fixed";
    field.style.top = "-1000px";
    field.style.opacity = "0";
    document.body.append(field);
    field.select();
    field.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    field.remove();
    return ok;
  } catch {
    return false;
  }
}

export interface GridLayoutConfig {
  cols: number;
  rows: number;
  maxGridHeight?: number;
}
/**
 * Selects column/row counts and optional vertical max-height cap based on both
 * viewport width and height so poster grids maintain near-2:3 framing and
 * uniform vertical margins on both widescreen and tall displays.
 */

export function getGridLayout(
  width: number,
  height: number,
  twoRowMobileHeader = false
): GridLayoutConfig {
  const px = width >= 768 ? 64 : width >= 640 ? 48 : 32;
  const colGap = width >= 768 ? 28 : width >= 640 ? 20 : 12;
  const rowGap = width >= 768 ? 20 : width >= 640 ? 16 : 10;
  const textH = width >= 640 ? 48 : 38;
  const topBarH = width >= 640 ? 66 : twoRowMobileHeader ? 96 : 50;
  const botClear = width >= 768 ? 78 : width >= 640 ? 74 : 54;
  const py = width >= 768 ? 20 : width >= 640 ? 16 : 12;

  const availH = Math.max(160, height - topBarH - botClear - py * 2);
  const availW = Math.max(240, width - px);

  if (height < 500) {
    const cols = width >= 768 ? 6 : width >= 640 ? 3 : 2;
    return { cols, rows: 1 };
  }

  let candidates: [number, number][];
  if (width >= 1280) candidates = [[8, 2], [6, 2], [5, 2], [6, 3], [5, 3], [4, 3]];
  else if (width >= 768) candidates = [[6, 2], [5, 2], [4, 2], [4, 3], [6, 3], [5, 3]];
  else if (width >= 640) candidates = [[3, 2], [3, 3]];
  else candidates = [[2, 2], [2, 3]];

  let best: { cols: number; rows: number; gridH: number; score: number } | null = null;

  for (let i = 0; i < candidates.length; i++) {
    const [cols, rows] = candidates[i];
    const cardW = (availW - (cols - 1) * colGap) / cols;
    const rawPosterH = (availH - (rows - 1) * rowGap - rows * textH) / rows;
    if (rawPosterH < cardW * 1.15) continue;

    const maxPosterH = cardW * 1.75;
    const posterH = Math.min(maxPosterH, rawPosterH);
    const gridH = rows * (posterH + textH) + (rows - 1) * rowGap;
    const fill = gridH / availH;
    const ratio = posterH / cardW;
    const distortion = Math.abs(ratio - 1.5);
    const gapEach = py + (availH - gridH) / 2;
    const orderBonus =
      (candidates.length - i) * 0.04 + (i === 0 && gapEach <= 34 ? 0.55 : 0);
    const score = fill * 2.2 - distortion * 0.4 + orderBonus;

    if (!best || score > best.score) {
      best = { cols, rows, gridH: Math.round(gridH), score };
    }
  }

  if (!best) {
    const [cols, rows] = candidates[0];
    return { cols, rows };
  }

  return {
    cols: best.cols,
    rows: best.rows,
    maxGridHeight: best.gridH < availH - 2 ? best.gridH : undefined,
  };
}

export interface ResponsiveGridState {
  colsPerRow: number;
  rowsPerPage: number;
  maxGridHeight?: number;
  isMobileView: boolean;
}

let safeAreaProbeEl: HTMLDivElement | null = null;
let iosTopShieldEl: HTMLElement | null = null;
let iosTopShieldRaf = 0;

export function isIosStandalone(): boolean {
  if (typeof window === "undefined") return false;
  return (window.navigator as { standalone?: boolean }).standalone === true;
}
function measureSafeAreaTopInset(): number {
  if (typeof document === "undefined" || !document.body) return 0;
  try {
    if (!safeAreaProbeEl || !document.body.contains(safeAreaProbeEl)) {
      safeAreaProbeEl = document.createElement("div");
      safeAreaProbeEl.className = "safe-area-probe";
      safeAreaProbeEl.setAttribute("aria-hidden", "true");
      document.body.appendChild(safeAreaProbeEl);
    }
    const cs = window.getComputedStyle(safeAreaProbeEl);
    return parseFloat(cs.paddingTop) || 0;
  } catch {
    return 0;
  }
}

/**
 * Suppress iOS 26/27 top progressive blur (`WKUIScrollEdgeEffect`) on installed standalone PWAs
 * by keeping a solid `#000000` fixed shield pinned at `top: 0` (11px tall, high z-index, zero paint
 * via `background-clip: text`), and nudging `paddingBottom` (`1px` -> `0px`) across animation frames
 * to trigger `setNeedsFixedContainerEdgesUpdate()` on navigation/visibility changes.
 */

export function kickIosStandaloneBlurFix(): void {
  if (
    typeof document === "undefined" ||
    !document.body ||
    !isIosStandalone()
  ) {
    return;
  }
  if (!iosTopShieldEl || !document.body.contains(iosTopShieldEl)) {
    const existing = document.getElementById("ios-top-edge-shield");
    if (existing) {
      iosTopShieldEl = existing;
    } else {
      const created = document.createElement("div");
      created.id = "ios-top-edge-shield";
      created.className = "top-edge-shield";
      created.setAttribute("aria-hidden", "true");
      document.body.insertBefore(created, document.body.firstChild);
      iosTopShieldEl = created;
    }
  }
  const el = iosTopShieldEl;
  if (iosTopShieldRaf && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(iosTopShieldRaf);
    iosTopShieldRaf = 0;
  }
  el.style.paddingBottom = "1px";
  const settle = () => {
    el.style.paddingBottom = "0px";
  };
  if (typeof requestAnimationFrame === "function") {
    iosTopShieldRaf = requestAnimationFrame(() => {
      iosTopShieldRaf = requestAnimationFrame(() => {
        iosTopShieldRaf = 0;
        settle();
      });
    });
  } else {
    settle();
  }
}

/** Sync `--app-height` and `html.ios-standalone` for standalone PWAs (without touching iOS Safari). */

export function syncIosStandaloneViewport(): number | null {
  if (typeof document === "undefined") return null;
  const docEl = document.documentElement;
  if (!isIosStandalone()) {
    docEl.classList.remove("ios-standalone", "ios-standalone-legacy");
    docEl.style.removeProperty("--app-height");
    return null;
  }

  docEl.classList.add("ios-standalone");
  kickIosStandaloneBlurFix();
  const topInset = measureSafeAreaTopInset();
  if (topInset <= 1) {
    // Installed without black-translucent: status bar is outside the layout viewport (_obscuredInsets.top > 0),
    // while CSS 100vh/100dvh has WebKit Bug 316008 (includes status bar height). Use visualViewport/innerHeight.
    docEl.classList.remove("ios-standalone-legacy");
    const vvH = window.visualViewport?.height;
    const visibleH = Math.round(
      vvH && vvH > 0 ? vvH : window.innerHeight
    );
    if (visibleH > 0 && Number.isFinite(visibleH)) {
      docEl.style.setProperty("--app-height", `${visibleH}px`);
      return visibleH;
    }
    docEl.style.removeProperty("--app-height");
    return null;
  }

  // Legacy cached black-translucent WebClip (env(safe-area-inset-top) > 1): recover bottom truncation via screen dimension.
  docEl.classList.add("ios-standalone-legacy");
  const sw = window.screen?.width ?? 0;
  const sh = window.screen?.height ?? 0;
  const iw = window.innerWidth;
  const minDim = Math.min(sw, sh);
  const maxDim = Math.max(sw, sh);

  let expectedH: number | null = null;
  if (minDim > 0 && Math.abs(iw - minDim) <= 4) {
    expectedH = maxDim;
  } else if (maxDim > 0 && Math.abs(iw - maxDim) <= 4) {
    expectedH = minDim;
  }

  if (!expectedH || !Number.isFinite(expectedH)) {
    docEl.style.removeProperty("--app-height");
    return null;
  }

  docEl.style.setProperty("--app-height", `${expectedH}px`);
  return expectedH;
}

function getSafeAreaVerticalInset(viewportWidth: number): number {
  if (typeof document === "undefined" || !document.body) return 0;
  try {
    if (!safeAreaProbeEl || !document.body.contains(safeAreaProbeEl)) {
      safeAreaProbeEl = document.createElement("div");
      safeAreaProbeEl.className = "safe-area-probe";
      safeAreaProbeEl.setAttribute("aria-hidden", "true");
      document.body.appendChild(safeAreaProbeEl);
    }
    const cs = window.getComputedStyle(safeAreaProbeEl);
    const top = parseFloat(cs.paddingTop) || 0;
    const bottom = parseFloat(cs.paddingBottom) || 0;
    const extraTop = top;
    const bottomThreshold =
      viewportWidth >= 768 ? 30 : viewportWidth >= 640 ? 26 : 22;
    const extraBottom = Math.max(0, bottom - bottomThreshold);
    const total = extraTop + extraBottom;
    return Number.isFinite(total) && total > 0 ? total : 0;
  } catch {
    return 0;
  }
}

export function getResponsiveGridState(twoRowMobileHeader = false): ResponsiveGridState {
  const w = typeof window !== "undefined" ? window.innerWidth : 1280;
  const standaloneH = syncIosStandaloneViewport();
  const rawH =
    standaloneH ?? (typeof window !== "undefined" ? window.innerHeight : 720);
  const h = Math.max(320, rawH - getSafeAreaVerticalInset(w));
  const layout = getGridLayout(w, h, twoRowMobileHeader);
  return {
    colsPerRow: layout.cols,
    rowsPerPage: layout.rows,
    maxGridHeight: layout.maxGridHeight,
    isMobileView: w < 640,
  };
}

export function observeResponsiveGrid(
  twoRowMobileHeader: boolean,
  onChange: (state: ResponsiveGridState) => void,
  signal: AbortSignal
): ResponsiveGridState {
  let current = getResponsiveGridState(twoRowMobileHeader);
  let orientTimer: ReturnType<typeof setTimeout> | null = null;
  let rafId: number | null = null;
  const applyResize = () => {
    rafId = null;
    if (signal.aborted) return;
    const next = getResponsiveGridState(twoRowMobileHeader);
    if (
      next.colsPerRow !== current.colsPerRow ||
      next.rowsPerPage !== current.rowsPerPage ||
      next.maxGridHeight !== current.maxGridHeight ||
      next.isMobileView !== current.isMobileView
    ) {
      current = next;
      onChange(next);
    }
  };
  const onResize = () => {
    if (rafId !== null) return;
    rafId = requestAnimationFrame(applyResize);
  };
  const onOrient = () => {
    onResize();
    if (orientTimer !== null) clearTimeout(orientTimer);
    orientTimer = setTimeout(onResize, 150);
  };
  window.addEventListener("resize", onResize, { signal });
  window.addEventListener("orientationchange", onOrient, { signal });
  signal.addEventListener(
    "abort",
    () => {
      if (orientTimer !== null) {
        clearTimeout(orientTimer);
        orientTimer = null;
      }
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    },
    { once: true }
  );
  return current;
}
