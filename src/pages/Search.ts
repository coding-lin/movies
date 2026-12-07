import { mountLocalBrowse } from "./LocalBrowse";

export type { ViewCleanup } from "./LocalBrowse";

/** Search page only searches local video files by name/path. */
export function mount(container: HTMLElement) {
  return mountLocalBrowse(container, { searchMode: true });
}
