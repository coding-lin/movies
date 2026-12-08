import assert from "node:assert/strict";
import test from "node:test";
import {
  createKeyDispatcher,
  KEY_PRIORITY,
  type KeyHandler,
} from "../src/keyboard";

/** Minimal KeyboardEvent stand-in with preventDefault tracking. */
interface FakeKeyEvent {
  key: string;
  defaultPrevented: boolean;
  preventDefault(): void;
}

function keyEvent(key: string): KeyboardEvent {
  const event: FakeKeyEvent = {
    key,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
  return event as unknown as KeyboardEvent;
}

function recorder(name: string, calls: string[], consume: boolean): KeyHandler {
  return () => {
    calls.push(name);
    return consume;
  };
}

test("handlers run in priority order regardless of registration order", () => {
  const dispatcher = createKeyDispatcher();
  const calls: string[] = [];
  dispatcher.add(recorder("nav", calls, false), KEY_PRIORITY.NAVIGATION);
  dispatcher.add(recorder("player", calls, false), KEY_PRIORITY.PLAYER);
  dispatcher.add(recorder("overlay", calls, false), KEY_PRIORITY.OVERLAY);

  dispatcher.handle(keyEvent("ArrowLeft"));
  assert.deepEqual(calls, ["overlay", "player", "nav"]);
});

test("first consuming handler stops dispatch and prevents default", () => {
  const dispatcher = createKeyDispatcher();
  const calls: string[] = [];
  dispatcher.add(recorder("nav", calls, true), KEY_PRIORITY.NAVIGATION);
  dispatcher.add(recorder("player", calls, true), KEY_PRIORITY.PLAYER);

  const event = keyEvent("Escape");
  dispatcher.handle(event);
  // The overlay tier isn't registered here; the highest registered one (player)
  // must consume, so the lower nav handler is never reached.
  assert.deepEqual(calls, ["player"]);
  assert.equal(event.defaultPrevented, true);
});

test("overlay Escape is consumed so the player never navigates away", () => {
  const dispatcher = createKeyDispatcher();
  const calls: string[] = [];
  // Simulate the real bug: player registered first, dialog opens later.
  dispatcher.add((e) => {
    calls.push("player");
    if (e.key === "Escape") {
      calls.push("navigate-home");
      return true;
    }
    return false;
  }, KEY_PRIORITY.PLAYER);
  dispatcher.add((e) => {
    calls.push("overlay");
    return e.key === "Escape";
  }, KEY_PRIORITY.OVERLAY);

  dispatcher.handle(keyEvent("Escape"));
  assert.deepEqual(calls, ["overlay"]);
});

test("non-consumed keys fall through to lower-priority handlers", () => {
  const dispatcher = createKeyDispatcher();
  const calls: string[] = [];
  dispatcher.add((e) => {
    calls.push("overlay");
    return e.key === "Escape";
  }, KEY_PRIORITY.OVERLAY);
  dispatcher.add((e) => {
    calls.push("player");
    return e.key === " ";
  }, KEY_PRIORITY.PLAYER);

  dispatcher.handle(keyEvent(" "));
  assert.deepEqual(calls, ["overlay", "player"]);
});

test("aborting a signal unregisters that handler", () => {
  const dispatcher = createKeyDispatcher();
  const calls: string[] = [];
  const controller = new AbortController();
  dispatcher.add(recorder("overlay", calls, false), KEY_PRIORITY.OVERLAY, controller.signal);
  dispatcher.add(recorder("player", calls, false), KEY_PRIORITY.PLAYER);

  controller.abort();
  dispatcher.handle(keyEvent("x"));
  assert.deepEqual(calls, ["player"]);
});

test("explicit unregister removes only its own handler", () => {
  const dispatcher = createKeyDispatcher();
  const calls: string[] = [];
  const remove = dispatcher.add(recorder("overlay", calls, false), KEY_PRIORITY.OVERLAY);
  dispatcher.add(recorder("player", calls, false), KEY_PRIORITY.PLAYER);

  remove();
  remove(); // idempotent
  dispatcher.handle(keyEvent("x"));
  assert.deepEqual(calls, ["player"]);
});

test("a throwing handler does not block lower-priority handlers", () => {
  const dispatcher = createKeyDispatcher();
  const calls: string[] = [];
  dispatcher.add(() => {
    throw new Error("boom");
  }, KEY_PRIORITY.OVERLAY);
  dispatcher.add(recorder("nav", calls, true), KEY_PRIORITY.NAVIGATION);

  const event = keyEvent("ArrowRight");
  dispatcher.handle(event);
  assert.deepEqual(calls, ["nav"]);
  assert.equal(event.defaultPrevented, true);
});

test("an already-defaultPrevented event is ignored", () => {
  const dispatcher = createKeyDispatcher();
  const calls: string[] = [];
  dispatcher.add(recorder("player", calls, true), KEY_PRIORITY.PLAYER);

  const event = keyEvent("Escape");
  event.preventDefault();
  dispatcher.handle(event);
  assert.deepEqual(calls, []);
});
