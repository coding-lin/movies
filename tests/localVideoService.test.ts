import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  matchesQuery,
  paginate,
  parseRangeHeader,
  resolveLocalVideoPath,
  serveLocalMediaInfo,
  serveLocalThumbnail,
  thumbnailOffsets,
  type LocalVideoItem,
} from "../src/server/localVideoService";

const ROOT = path.resolve(os.tmpdir(), "movies-test-root");

function item(relPath: string): LocalVideoItem {
  return {
    id: relPath,
    path: relPath,
    name: relPath.slice(relPath.lastIndexOf("/") + 1),
    ext: "mp4",
    size: 1,
    mtime: 0,
  };
}

test("resolveLocalVideoPath maps plain relative paths into the root", () => {
  assert.equal(
    resolveLocalVideoPath("a/b.mp4", ROOT),
    path.join(ROOT, "a", "b.mp4")
  );
  assert.equal(
    resolveLocalVideoPath("a\\b.mp4", ROOT),
    path.join(ROOT, "a", "b.mp4")
  );
  assert.equal(
    resolveLocalVideoPath("动画/001 话.mp4", ROOT),
    path.join(ROOT, "动画", "001 话.mp4")
  );
  assert.equal(
    resolveLocalVideoPath("a/b/c/d.mkv", ROOT),
    path.join(ROOT, "a", "b", "c", "d.mkv")
  );
});

test("resolveLocalVideoPath refuses every escape shape", () => {
  const hostile = [
    "../a.mp4",
    "a/../../b.mp4",
    "../../../../etc/passwd",
    "..\\a.mp4",
    "a\\..\\..\\b.mp4",
    "./a.mp4",
    "a/./b.mp4",
    "a//b.mp4",
    "",
    "a/b.mp4\0.txt",
    // Absolute paths must be refused whatever OS the server runs on, so the
    // Windows-only shapes are asserted here instead of being skipped on CI.
    "/etc/passwd",
    "C:/Windows/win.ini",
    "c:/windows/win.ini",
    "C:\\Windows\\win.ini",
    "\\\\server\\share\\a.mp4",
    "//server/share/a.mp4",
  ];
  for (const candidate of hostile) {
    assert.equal(
      resolveLocalVideoPath(candidate, ROOT),
      null,
      `expected null for ${JSON.stringify(candidate)}`
    );
  }
});

test("parseRangeHeader treats a missing or empty header as a plain request", () => {
  assert.deepEqual(parseRangeHeader(undefined, 1000), { kind: "none" });
  assert.deepEqual(parseRangeHeader(null, 1000), { kind: "none" });
  assert.deepEqual(parseRangeHeader("", 1000), { kind: "none" });
});

test("parseRangeHeader resolves normal, open-ended and suffix ranges", () => {
  assert.deepEqual(parseRangeHeader("bytes=0-99", 1000), {
    kind: "partial",
    start: 0,
    end: 99,
  });
  assert.deepEqual(parseRangeHeader("bytes=100-", 1000), {
    kind: "partial",
    start: 100,
    end: 999,
  });
  assert.deepEqual(parseRangeHeader("bytes=0-", 1000), {
    kind: "partial",
    start: 0,
    end: 999,
  });
  assert.deepEqual(parseRangeHeader("bytes=-100", 1000), {
    kind: "partial",
    start: 900,
    end: 999,
  });
  // Whitespace from a sloppy client is tolerated.
  assert.deepEqual(parseRangeHeader("  bytes=0-9  ", 1000), {
    kind: "partial",
    start: 0,
    end: 9,
  });
});

test("parseRangeHeader clamps instead of over-reading the file", () => {
  // Suffix longer than the file: whole file.
  assert.deepEqual(parseRangeHeader("bytes=-5000", 1000), {
    kind: "partial",
    start: 0,
    end: 999,
  });
  // Players routinely ask for more than is left on the last chunk.
  assert.deepEqual(parseRangeHeader("bytes=0-5000", 1000), {
    kind: "partial",
    start: 0,
    end: 999,
  });
  assert.deepEqual(parseRangeHeader("bytes=900-2000", 1000), {
    kind: "partial",
    start: 900,
    end: 999,
  });
});

test("parseRangeHeader reports unsatisfiable requests", () => {
  const unsatisfiable = [
    "bytes=1000-",
    "bytes=1000-2000",
    "bytes=500-100",
    "bytes=abc",
    "bytes=0-99,200-299",
    "bytes=-",
    "bytes=-0",
    "bytes=",
    "items=0-99",
  ];
  for (const header of unsatisfiable) {
    assert.deepEqual(
      parseRangeHeader(header, 1000),
      { kind: "unsatisfiable" },
      `expected unsatisfiable for ${JSON.stringify(header)}`
    );
  }
  // An empty file cannot satisfy any range.
  assert.deepEqual(parseRangeHeader("bytes=0-", 0), { kind: "unsatisfiable" });
});

test("paginate keeps pages inside the data set", () => {
  const items = Array.from({ length: 50 }, (_, i) => i);

  const first = paginate(items, 0, 10);
  assert.equal(first.items.length, 10);
  assert.equal(first.items[0], 0);
  assert.equal(first.total, 50);
  assert.equal(first.totalPages, 5);
  assert.equal(first.page, 0);

  const last = paginate(items, 4, 10);
  assert.equal(last.items[0], 40);
  assert.equal(last.page, 4);

  // Past the end clamps to the last page rather than returning nothing.
  const beyond = paginate(items, 99, 10);
  assert.equal(beyond.page, 4);
  assert.equal(beyond.items[0], 40);

  // Negative and fractional pages clamp to the first.
  assert.equal(paginate(items, -3, 10).page, 0);
  assert.equal(paginate(items, 1.7, 10).page, 1);
});

test("paginate clamps pageSize to 1..200", () => {
  const items = Array.from({ length: 500 }, (_, i) => i);
  const big = paginate(items, 0, 1000);
  assert.equal(big.pageSize, 200);
  assert.equal(big.items.length, 200);

  // 0 and NaN fall back to the default 24.
  assert.equal(paginate(items, 0, 0).pageSize, 24);
  assert.equal(paginate(items, 0, Number.NaN).pageSize, 24);
  assert.equal(paginate(items, 0, -5).pageSize, 1);
});

test("paginate copes with an empty library", () => {
  const empty = paginate([], 0, 24);
  assert.deepEqual(empty.items, []);
  assert.equal(empty.total, 0);
  assert.equal(empty.totalPages, 1);
  assert.equal(empty.page, 0);
});

test("matchesQuery requires every token and ignores case", () => {
  const naruto = item("动画/Naruto Shippuden/Naruto_001.mp4");

  assert.equal(matchesQuery(naruto, ""), true);
  assert.equal(matchesQuery(naruto, "   "), true);
  assert.equal(matchesQuery(naruto, "naruto"), true);
  assert.equal(matchesQuery(naruto, "NARUTO"), true);
  assert.equal(matchesQuery(naruto, "naruto 001"), true);
  // Tokens may be satisfied by different fields (path and file name).
  assert.equal(matchesQuery(naruto, "动画 mp4"), true);
  assert.equal(matchesQuery(naruto, "naruto 999"), false);
  assert.equal(matchesQuery(naruto, "bleach"), false);
  // Extra whitespace between tokens is collapsed.
  assert.equal(matchesQuery(naruto, "  naruto   001  "), true);
});

test("thumbnailOffsets finds a frame past the title card", () => {
  // Short clips cannot honour the 10% seek, so they fall back progressively.
  assert.deepEqual(thumbnailOffsets(null), ["10", "3", "0"]);
  assert.deepEqual(thumbnailOffsets(0), ["10", "3", "0"]);
  assert.deepEqual(thumbnailOffsets(100), ["10", "3", "0"]);
  assert.deepEqual(thumbnailOffsets(300), ["30", "10", "3", "0"]);
  // The ~10% seek is capped at 90s so long films still sample near the start.
  assert.deepEqual(thumbnailOffsets(2000), ["90", "10", "3", "0"]);
});

test("thumbnailOffsets never seeks past the end of a short clip", () => {
  assert.deepEqual(thumbnailOffsets(5), ["2", "3", "0"]);
  assert.deepEqual(thumbnailOffsets(3), ["2", "0"]);
  // Degenerate durations collapse to the very first frame.
  assert.deepEqual(thumbnailOffsets(1), ["0"]);
});

/** Minimal stand-ins for the Express req/res pairs the handlers touch. */
function fakeReq(headers: Record<string, string> = {}) {
  return {
    get(name: string) {
      return headers[name.toLowerCase()];
    },
  } as never;
}

function fakeRes() {
  const headers = new Map<string, string>();
  const res = {
    statusCode: 200,
    payload: undefined as unknown,
    finished: false,
    setHeader(key: string, value: string) {
      headers.set(key.toLowerCase(), value);
      return res;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.payload = body;
      res.finished = true;
      return res;
    },
    end() {
      res.finished = true;
      return res;
    },
    sendFile(_file: string, _options?: unknown) {
      res.finished = true;
      return res;
    },
    header: (key: string) => headers.get(key.toLowerCase()),
  };
  return res;
}

test("serveLocalThumbnail revalidates with validators instead of an immutable cache", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "movies-thumb-"));
  try {
    const file = path.join(root, "clip.mp4");
    await fsp.writeFile(file, Buffer.alloc(1024));

    const first = fakeRes();
    await serveLocalThumbnail(fakeReq(), first as never, "clip.mp4", root);
    // The dummy file has no decodable frames, so generation fails with 404 —
    // but validators must still be set so a real thumbnail can revalidate.
    assert.equal(first.statusCode, 404);
    assert.equal(first.header("cache-control"), "no-cache");
    const etag = first.header("etag");
    assert.ok(etag, "expected an ETag so the browser can revalidate");
    assert.ok(first.header("last-modified"));

    const revalidated = fakeRes();
    await serveLocalThumbnail(
      fakeReq({ "if-none-match": etag }),
      revalidated as never,
      "clip.mp4",
      root
    );
    assert.equal(revalidated.statusCode, 304);
    assert.equal(revalidated.payload, undefined);

    // Replacing the file in place must produce a different validator.
    await fsp.writeFile(file, Buffer.alloc(4096));
    await fsp.utimes(file, new Date(), new Date(Date.now() + 2000));
    const replaced = fakeRes();
    await serveLocalThumbnail(fakeReq(), replaced as never, "clip.mp4", root);
    assert.notEqual(replaced.header("etag"), etag);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("serveLocalMediaInfo revalidates with validators instead of trusting max-age", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "movies-media-"));
  try {
    const file = path.join(root, "clip.mp4");
    await fsp.writeFile(file, Buffer.alloc(1024));

    const first = fakeRes();
    await serveLocalMediaInfo(fakeReq(), first as never, "clip.mp4", root);
    assert.equal(first.statusCode, 200);
    assert.equal(first.header("cache-control"), "public, max-age=86400");
    const etag = first.header("etag");
    assert.ok(etag, "expected an ETag so the day-long cache can be revalidated");
    assert.ok(first.header("last-modified"));

    const revalidated = fakeRes();
    await serveLocalMediaInfo(
      fakeReq({ "if-none-match": etag }),
      revalidated as never,
      "clip.mp4",
      root
    );
    assert.equal(revalidated.statusCode, 304);
    assert.equal(revalidated.payload, undefined);

    // Replacing the file in place must produce a different validator.
    await fsp.writeFile(file, Buffer.alloc(4096));
    await fsp.utimes(file, new Date(), new Date(Date.now() + 2000));
    const replaced = fakeRes();
    await serveLocalMediaInfo(fakeReq(), replaced as never, "clip.mp4", root);
    assert.notEqual(replaced.header("etag"), etag);

    const missing = fakeRes();
    await serveLocalMediaInfo(fakeReq(), missing as never, "nope.mp4", root);
    assert.equal(missing.statusCode, 404);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
