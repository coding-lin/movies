import { mountLocalBrowse } from "./LocalBrowse";

export interface ViewCleanup {
  destroy: () => void;
}

/** Home page now shows videos stored on this computer. */
export function mount(container: HTMLElement): ViewCleanup {
  return mountLocalBrowse(container);
}
