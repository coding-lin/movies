import type { PlaybackPrefs } from "../localPlayback";

export interface PlayerOptions {
  /** Artplayer overwrites its mount point, so the page passes a dedicated div. */
  container: HTMLDivElement;
  url: string;
  poster: string;
  prefs: PlaybackPrefs;
}

/**
 * The adapter hands back the raw <video>, so progress, shortcuts and preference
 * persistence keep working on that element instead of on player-specific APIs.
 */
export interface PlayerHandle {
  readonly video: HTMLVideoElement;
  destroy(): void;
}
