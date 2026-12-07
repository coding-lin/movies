import Artplayer from "artplayer";
import type { PlayerHandle, PlayerOptions } from "./types";

/** Matches the accent already used by the app's error and delete states. */
const ACCENT = "#f87171";

export function createArtPlayer({
  container,
  url,
  poster,
  prefs,
}: PlayerOptions): PlayerHandle {
  const art = new Artplayer({
    container,
    url,
    poster,
    autoplay: false,
    volume: prefs.volume,
    muted: prefs.muted,
    // Shows the speed menu inside the settings panel.
    playbackRate: true,
    setting: true,
    // main.ts already owns Space/arrows/F; a second binding would double-fire.
    hotkey: false,
    pip: true,
    fullscreen: true,
    fullscreenWeb: true,
    lock: true,
    playsInline: true,
    lang: "zh-cn",
    theme: ACCENT,
    // Let the page's flex layout size the player instead of the video ratio.
    autoSize: false,
    moreVideoAttr: { preload: "auto" },
  });

  // The option above only enables the menu entry, it does not pick a rate.
  art.playbackRate = prefs.playbackRate;

  return {
    video: art.video,
    destroy() {
      art.destroy(false);
    },
  };
}
