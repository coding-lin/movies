import type { PlayerHandle, PlayerOptions } from "./types";

export type { PlayerHandle, PlayerOptions } from "./types";

/**
 * Loaded on demand so the list page never downloads a player bundle: the ~143 kB
 * Artplayer chunk is only fetched when a video is actually opened.
 */
export async function createPlayer(options: PlayerOptions): Promise<PlayerHandle> {
  const { createArtPlayer } = await import("./artPlayer");
  return createArtPlayer(options);
}
