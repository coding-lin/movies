import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { THEMES } from "../src/theme";

/**
 * `theme.ts` decides which `<html data-theme>` value is written; the palette
 * itself lives in index.css. Neither side can see the other, so a theme added in
 * one place and forgotten in the other silently falls back to the default
 * colours. These checks are the only thing tying them together.
 */
const css = fs.readFileSync("src/index.css", "utf8");
const DEFAULT_THEME = "warm";

function blockBody(pattern: RegExp): string | null {
  return pattern.exec(css)?.[1] ?? null;
}

function variableNames(body: string): string[] {
  return [...body.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]).sort();
}

const baseBody = blockBody(/(?:^|\n)html\s*\{([^}]*)\}/);
const baseVars = baseBody ? variableNames(baseBody) : [];

test("the base palette defines the surface variables", () => {
  assert.ok(baseVars.length > 0, "expected an html { … } palette block");
  assert.ok(baseVars.includes("--surface-page"));
  assert.ok(baseVars.includes("--surface-raised"));
});

test("every non-default theme has a palette block", () => {
  for (const theme of THEMES) {
    const body = blockBody(
      new RegExp(`\\[data-theme="${theme.id}"\\]\\s*\\{([^}]*)\\}`, "i")
    );
    if (theme.id === DEFAULT_THEME) {
      assert.equal(body, null, "the default theme must stay attribute-less");
      continue;
    }
    assert.ok(body, `missing a CSS block for theme "${theme.id}"`);
  }
});

test("every palette block overrides exactly the same variables", () => {
  // --accent is constant across palettes, so it stays in the base block only.
  const expected = baseVars.filter((name) => name !== "--accent");
  for (const theme of THEMES) {
    if (theme.id === DEFAULT_THEME) continue;
    const body = blockBody(
      new RegExp(`\\[data-theme="${theme.id}"\\]\\s*\\{([^}]*)\\}`, "i")
    );
    assert.ok(body, `missing a CSS block for theme "${theme.id}"`);
    assert.deepEqual(
      variableNames(body),
      expected,
      `theme "${theme.id}" does not override the same variables as the base`
    );
  }
});

test("no CSS palette block is left without a matching theme", () => {
  const ids = new Set(THEMES.map((theme) => theme.id));
  for (const match of css.matchAll(/\[data-theme="([^"]+)"\]/g)) {
    assert.ok(ids.has(match[1]), `CSS defines a theme "${match[1]}" that theme.ts cannot pick`);
  }
});
