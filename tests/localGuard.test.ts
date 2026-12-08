import assert from "node:assert/strict";
import test from "node:test";
import {
  createLocalOnlyGuard,
  isAppOrigin,
  isLanHost,
  isLoopbackHost,
  isPrivateIPv4,
} from "../src/server/localGuard";

const PORT = 3000;

function req(headers: Record<string, string>) {
  const lowered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    lowered[key.toLowerCase()] = value;
  }
  return { get: (name: string) => lowered[name.toLowerCase()] } as never;
}

function res() {
  const state = { status: 0, body: undefined as unknown };
  const fake = {
    status(code: number) {
      state.status = code;
      return fake;
    },
    json(body: unknown) {
      state.body = body;
      return fake;
    },
  };
  return { fake: fake as never, state };
}

/**
 * Runs the middleware and reports what it decided: "next" or the status it wrote.
 */
function run(headers: Record<string, string>): { next: boolean; status: number } {
  const guard = createLocalOnlyGuard(PORT);
  const { fake, state } = res();
  let passed = false;
  guard(req(headers), fake, () => {
    passed = true;
  });
  return { next: passed, status: state.status };
}

test("isLoopbackHost accepts loopback names on the server port", () => {
  assert.equal(isLoopbackHost("localhost:3000", PORT), true);
  assert.equal(isLoopbackHost("127.0.0.1:3000", PORT), true);
  assert.equal(isLoopbackHost("[::1]:3000", PORT), true);
  assert.equal(isLoopbackHost("LOCALHOST:3000", PORT), true);
  // FQDN form "localhost." still resolves to loopback.
  assert.equal(isLoopbackHost("localhost.:3000", PORT), true);
  // Port may be omitted by proxies / HTTP1.0 clients.
  assert.equal(isLoopbackHost("localhost", PORT), true);
});

test("isLoopbackHost rejects foreign, lookalike and wrong-port hosts", () => {
  assert.equal(isLoopbackHost("attacker.com:3000", PORT), false);
  assert.equal(isLoopbackHost("attacker.com", PORT), false);
  assert.equal(isLoopbackHost("localhost.attacker.com:3000", PORT), false);
  assert.equal(isLoopbackHost("localhost:8080", PORT), false);
  assert.equal(isLoopbackHost("127.0.0.1:8080", PORT), false);
  // DNS rebinding target that also smuggles credentials.
  assert.equal(isLoopbackHost("user@localhost:3000", PORT), false);
  assert.equal(isLoopbackHost("", PORT), false);
  assert.equal(isLoopbackHost(undefined, PORT), false);
  assert.equal(isLoopbackHost("[::1]:8080", PORT), false);
  assert.equal(isLoopbackHost("[::1", PORT), false);
});

test("isAppOrigin allows the app's own origin and absent origins", () => {
  assert.equal(isAppOrigin(undefined, PORT), true);
  assert.equal(isAppOrigin("http://localhost:3000", PORT), true);
  assert.equal(isAppOrigin("http://127.0.0.1:3000", PORT), true);
  assert.equal(isAppOrigin("http://[::1]:3000", PORT), true);
});

test("isAppOrigin rejects foreign, null and wrong-port origins", () => {
  assert.equal(isAppOrigin("https://attacker.com", PORT), false);
  assert.equal(isAppOrigin("http://localhost.attacker.com:3000", PORT), false);
  // Another loopback service on a different port is still a different origin.
  assert.equal(isAppOrigin("http://localhost:8080", PORT), false);
  // Sandboxed iframe / file:// serialise as "null".
  assert.equal(isAppOrigin("null", PORT), false);
  assert.equal(isAppOrigin("not a url", PORT), false);
  assert.equal(isAppOrigin("ftp://localhost:3000", PORT), false);
  assert.equal(isAppOrigin("http://localhost", PORT), false);
});

test("guard lets real app requests through", () => {
  const sameOrigin = run({ host: "localhost:3000" });
  assert.deepEqual(sameOrigin, { next: true, status: 0 });

  const postedFromApp = run({
    host: "127.0.0.1:3000",
    origin: "http://127.0.0.1:3000",
    "sec-fetch-site": "same-origin",
  });
  assert.deepEqual(postedFromApp, { next: true, status: 0 });

  const navigation = run({ host: "localhost:3000", "sec-fetch-site": "none" });
  assert.deepEqual(navigation, { next: true, status: 0 });
});

test("guard blocks a rebound request carrying a foreign Host", () => {
  const blocked = run({ host: "attacker.com:3000" });
  assert.equal(blocked.next, false);
  assert.equal(blocked.status, 403);
});

test("guard blocks a foreign Origin even with an acceptable Host", () => {
  const blocked = run({
    host: "localhost:3000",
    origin: "https://attacker.com",
  });
  assert.equal(blocked.next, false);
  assert.equal(blocked.status, 403);
});

test("guard blocks cross-site initiations reported by the browser", () => {
  const blocked = run({ host: "localhost:3000", "sec-fetch-site": "cross-site" });
  assert.equal(blocked.next, false);
  assert.equal(blocked.status, 403);
});

test("private IPv4 detection covers Wi-Fi ranges but not public addresses", () => {
  assert.equal(isPrivateIPv4("192.168.1.23"), true);
  assert.equal(isPrivateIPv4("10.0.0.5"), true);
  assert.equal(isPrivateIPv4("172.20.10.2"), true);
  assert.equal(isPrivateIPv4("172.32.0.1"), false);
  assert.equal(isPrivateIPv4("8.8.8.8"), false);
  assert.equal(isPrivateIPv4("192.168.1.999"), false);
});

test("LAN Hosts are accepted only in explicit LAN mode", () => {
  assert.equal(isLanHost("192.168.1.23:3000", PORT), true);
  assert.equal(isLanHost("192.168.1.23:8080", PORT), false);
  assert.equal(isLanHost("evil.example:3000", PORT), false);

  const guard = createLocalOnlyGuard(PORT, true);
  const { fake, state } = res();
  let passed = false;
  guard(
    req({ host: "192.168.1.23:3000", origin: "http://192.168.1.23:3000" }),
    fake,
    () => {
      passed = true;
    }
  );
  assert.equal(passed, true);
  assert.equal(state.status, 0);

  assert.equal(isAppOrigin("http://192.168.1.23:3000", PORT, false), false);
  assert.equal(isAppOrigin("http://192.168.1.23:3000", PORT, true), true);
});
