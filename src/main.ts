import "./polyfills";
import "./index.css";
import { initRouter } from "./router";
import {
  kickIosStandaloneBlurFix,
  syncIosStandaloneViewport,
} from "./utils";

// Polyfill smooth-scroll options API on older Smart TV Chromium engines (WebOS / Tizen)
if (typeof window !== "undefined") {
  (window as any).__APP_BUILD__ = "2026-12-07-local-video";
  const proto = Element.prototype;
  const origElScrollTo = proto.scrollTo;
  if (typeof origElScrollTo === "function") {
    proto.scrollTo = function (
      optionsOrX?: ScrollToOptions | number,
      y?: number
    ) {
      try {
        if (typeof optionsOrX === "object" && optionsOrX !== null) {
          origElScrollTo.call(this, optionsOrX);
        } else {
          origElScrollTo.call(this, optionsOrX as number, y as number);
        }
      } catch {
        if (typeof optionsOrX === "object" && optionsOrX !== null) {
          if (typeof optionsOrX.left === "number")
            this.scrollLeft = optionsOrX.left;
          if (typeof optionsOrX.top === "number") this.scrollTop = optionsOrX.top;
        }
      }
    };
  } else {
    proto.scrollTo = function (
      optionsOrX?: ScrollToOptions | number,
      y?: number
    ) {
      if (typeof optionsOrX === "object" && optionsOrX !== null) {
        if (typeof optionsOrX.left === "number") this.scrollLeft = optionsOrX.left;
        if (typeof optionsOrX.top === "number") this.scrollTop = optionsOrX.top;
      } else {
        if (typeof optionsOrX === "number") this.scrollLeft = optionsOrX;
        if (typeof y === "number") this.scrollTop = y;
      }
    };
  }
}

type Direction = "up" | "down" | "left" | "right";

function isVisibleFocusable(el: HTMLElement): boolean {
  if ((el as HTMLButtonElement | HTMLInputElement).disabled) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const style = window.getComputedStyle(el);
  if (
    style.display === "none" ||
    style.visibility === "hidden" ||
    style.pointerEvents === "none" ||
    style.opacity === "0"
  ) {
    return false;
  }
  return true;
}

function getSpatialCandidates(): HTMLElement[] {
  const scope: ParentNode =
    document.querySelector(".modal-backdrop") ||
    document.querySelector(".episodes-popover") ||
    document.querySelector(".pctrl-menu:not([hidden])") ||
    document;

  const nodes = scope.querySelectorAll<HTMLElement>(
    'a[href], button:not(:disabled):not(.media-card-remove), input:not(:disabled), [tabindex="0"]'
  );
  const result: HTMLElement[] = [];
  nodes.forEach((el) => {
    if (isVisibleFocusable(el)) result.push(el);
  });
  return result;
}

function findBestSpatialCandidate(
  current: HTMLElement,
  dir: Direction,
  candidates: HTMLElement[]
): HTMLElement | null {
  const curRect = current.getBoundingClientRect();
  const curCx = curRect.left + curRect.width / 2;
  const curCy = curRect.top + curRect.height / 2;

  let best: HTMLElement | null = null;
  let bestScore = Infinity;

  for (const cand of candidates) {
    if (cand === current) continue;
    const r = cand.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const dx = cx - curCx;
    const dy = cy - curCy;

    let valid = false;
    let primaryDist = 0;
    let orthoDist = 0;
    let sameBandOverlap = 0;

    if (dir === "right") {
      valid = dx > 4;
      primaryDist = dx;
      orthoDist = Math.abs(dy);
      sameBandOverlap = Math.max(
        0,
        Math.min(curRect.bottom, r.bottom) - Math.max(curRect.top, r.top)
      );
    } else if (dir === "left") {
      valid = dx < -4;
      primaryDist = -dx;
      orthoDist = Math.abs(dy);
      sameBandOverlap = Math.max(
        0,
        Math.min(curRect.bottom, r.bottom) - Math.max(curRect.top, r.top)
      );
    } else if (dir === "down") {
      valid = dy > 4;
      primaryDist = dy;
      orthoDist = Math.abs(dx);
      sameBandOverlap = Math.max(
        0,
        Math.min(curRect.right, r.right) - Math.max(curRect.left, r.left)
      );
    } else {
      valid = dy < -4;
      primaryDist = -dy;
      orthoDist = Math.abs(dx);
      sameBandOverlap = Math.max(
        0,
        Math.min(curRect.right, r.right) - Math.max(curRect.left, r.left)
      );
    }

    if (!valid) continue;
    const bandPenalty = sameBandOverlap > 0 ? 0 : 1000;
    const orthoWeight = dir === "left" || dir === "right" ? 3.5 : 2.5;
    const score = bandPenalty + primaryDist + orthoDist * orthoWeight;
    if (score < bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  return best;
}

function scrollFocusTargetWithinTrack(el: HTMLElement) {
  const scroller = el.closest(".pill-track, .season-bar, .episodes-grid") as
    | HTMLElement
    | null;
  if (!scroller) return;
  const scrollerRect = scroller.getBoundingClientRect();
  const elRect = el.getBoundingClientRect();
  if (
    scroller.classList.contains("episodes-grid") ||
    scroller.classList.contains("season-bar")
  ) {
    const offsetTop = elRect.top - scrollerRect.top + scroller.scrollTop;
    const targetTop = offsetTop - scrollerRect.height / 2 + elRect.height / 2;
    scroller.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
  } else {
    const offsetLeft = elRect.left - scrollerRect.left + scroller.scrollLeft;
    const targetLeft = offsetLeft - scrollerRect.width / 2 + elRect.width / 2;
    scroller.scrollTo({ left: Math.max(0, targetLeft), behavior: "smooth" });
  }
}

function attachSpatialNavigation() {
  window.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const active = document.activeElement as HTMLElement | null;

    if (
      document.fullscreenElement ||
      (document as any).webkitFullscreenElement ||
      active instanceof HTMLVideoElement
    ) {
      return;
    }

    if (e.key === "Select" || e.key === "OK") {
      if (active && active !== document.body && !(active instanceof HTMLInputElement)) {
        e.preventDefault();
        active.click();
      }
      return;
    }

    const dirMap: Record<string, Direction | undefined> = {
      ArrowUp: "up",
      ArrowDown: "down",
      ArrowLeft: "left",
      ArrowRight: "right",
    };
    const dir = dirMap[e.key];
    if (!dir) return;

    if (
      active instanceof HTMLInputElement ||
      active instanceof HTMLTextAreaElement
    ) {
      if (dir === "left" || dir === "right" || dir === "up") return;
    }

    const candidates = getSpatialCandidates();
    if (candidates.length === 0) return;

    if (!active || active === document.body || !candidates.includes(active)) {
      e.preventDefault();
      const initial =
        document.querySelector<HTMLElement>(".local-card") || candidates[0];
      initial?.focus({ preventScroll: true });
      return;
    }

    const next = findBestSpatialCandidate(active, dir, candidates);
    if (next) {
      e.preventDefault();
      next.focus({ preventScroll: true });
      scrollFocusTargetWithinTrack(next);
    }
  });
}

function bootstrap() {
  const rootEl = document.getElementById("root");
  if (!rootEl) return;

  syncIosStandaloneViewport();

  const shell = document.createElement("div");
  shell.className = "app-shell";
  const mainStage = document.createElement("main");
  mainStage.className = "main-stage";
  shell.append(mainStage);
  rootEl.replaceChildren(shell);

  const handleViewportSync = () => syncIosStandaloneViewport();
  window.addEventListener("resize", handleViewportSync);
  window.addEventListener("orientationchange", () => {
    handleViewportSync();
    setTimeout(handleViewportSync, 150);
  });
  window.addEventListener("pageshow", handleViewportSync);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      kickIosStandaloneBlurFix();
    }
  });

  attachSpatialNavigation();
  initRouter(mainStage, () => {});
}

bootstrap();
