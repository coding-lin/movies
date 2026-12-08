/**
 * Centralised global keyboard dispatch.
 *
 * Pages and overlays register window-level keydown handlers here instead of
 * calling window.addEventListener directly. Handlers run in priority order and
 * the first one that returns `true` consumes the key: dispatch stops and marks
 * the event as handled, so lower-priority listeners never act on the same key.
 *
 * This removes the old class of bugs where, for example, Escape in the phone
 * dialog both closed the dialog *and* navigated back from the player, because
 * two unrelated window listeners each saw the same event.
 */

export type KeyHandler = (event: KeyboardEvent) => boolean;

interface Subscription {
  handler: KeyHandler;
  priority: number;
  order: number;
  signal?: AbortSignal;
}

/** Well-known tiers. Higher values run first. */
export const KEY_PRIORITY = {
  /** Transient dialogs and popovers: they must win over the page beneath. */
  OVERLAY: 100,
  /** Media player shortcuts (seek, play/pause, episode navigation). */
  PLAYER: 50,
  /** Global directional focus navigation — the fallback tier. */
  NAVIGATION: 10,
} as const;

export interface KeyDispatcher {
  /** Register a handler; returns an unregister function. */
  add(handler: KeyHandler, priority: number, signal?: AbortSignal): () => void;
  /** Run handlers in priority order until one consumes the event. */
  handle(event: KeyboardEvent): void;
}

/** Standalone dispatcher — usable in tests without a DOM `window`. */
export function createKeyDispatcher(): KeyDispatcher {
  let subscriptions: Subscription[] = [];
  let sequence = 0;

  return {
    add(handler, priority, signal) {
      if (signal?.aborted) return () => {};
      const sub: Subscription = { handler, priority, order: ++sequence, signal };
      subscriptions.push(sub);
      // Stable ordering: highest priority first, registration order as tie-break.
      subscriptions.sort((a, b) => b.priority - a.priority || a.order - b.order);

      let removed = false;
      const remove = () => {
        if (removed) return;
        removed = true;
        subscriptions = subscriptions.filter((entry) => entry !== sub);
      };
      signal?.addEventListener("abort", remove, { once: true });
      return remove;
    },

    handle(event) {
      // Respect anything already handled by a capture-phase listener.
      if (event.defaultPrevented) return;
      for (const sub of subscriptions) {
        if (sub.signal?.aborted) continue;
        let consumed = false;
        try {
          consumed = sub.handler(event) === true;
        } catch {
          // A faulty handler must not block the rest of the keyboard pipeline.
          consumed = false;
        }
        if (consumed) {
          event.preventDefault();
          return;
        }
      }
    },
  };
}

const globalDispatcher = createKeyDispatcher();
let installed = false;

/**
 * Register a handler on the app-wide window keydown dispatcher.
 *
 * @returns a function that unregisters this handler. When `signal` aborts
 *   (page navigation, dialog teardown) the handler is removed automatically.
 */
export function onGlobalKeydown(
  handler: KeyHandler,
  priority: number,
  signal?: AbortSignal
): () => void {
  if (!installed) {
    installed = true;
    window.addEventListener("keydown", (event) => globalDispatcher.handle(event));
  }
  return globalDispatcher.add(handler, priority, signal);
}
