import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import test from "node:test";
import { Writable } from "node:stream";
import { headLocalVideo, serveLocalVideo } from "../src/server/localVideoService";

const SIZE = 1000;

/** Minimal stand-in for Express's Response that collects the piped bytes. */
class FakeResponse extends Writable {
  statusCode = 200;
  jsonBody: unknown = undefined;
  headersSent = false;
  private headers = new Map<string, string>();
  private chunks: Buffer[] = [];

  setHeader(name: string, value: string): this {
    this.headers.set(name.toLowerCase(), String(value));
    return this;
  }
  getHeader(name: string): string | undefined {
    return this.headers.get(name.toLowerCase());
  }
  status(code: number): this {
    this.statusCode = code;
    return this;
  }
  json(body: unknown): this {
    this.jsonBody = body;
    this.headersSent = true;
    this.end();
    return this;
  }
  _write(chunk: Buffer, _enc: string, done: () => void): void {
    this.chunks.push(Buffer.from(chunk));
    done();
  }
  get body(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

function fakeRequest(headers: Record<string, string> = {}) {
  return {
    get: (name: string) => headers[name.toLowerCase()],
    on: () => {},
  } as never;
}

async function withTempVideo(
  run: (root: string, relPath: string, bytes: Buffer) => Promise<void>
): Promise<void> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "movies-stream-"));
  const bytes = Buffer.alloc(SIZE, 42);
  try {
    await fsp.writeFile(path.join(root, "clip.mp4"), bytes);
    await run(root, "clip.mp4", bytes);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

async function stream(
  root: string,
  relPath: string,
  headers: Record<string, string> = {}
): Promise<FakeResponse> {
  const res = new FakeResponse();
  await serveLocalVideo(fakeRequest(headers), res as never, relPath, false, root);
  if (!res.writableEnded) await once(res, "finish");
  return res;
}

test("serveLocalVideo serves the whole file with 200 and a length", async () => {
  await withTempVideo(async (root, relPath, bytes) => {
    const res = await stream(root, relPath);
    assert.equal(res.statusCode, 200);
    assert.equal(res.getHeader("content-length"), String(SIZE));
    assert.equal(res.getHeader("accept-ranges"), "bytes");
    assert.equal(res.getHeader("content-type"), "video/mp4");
    assert.deepEqual(res.body, bytes);
  });
});

test("serveLocalVideo answers a byte range with 206 and only those bytes", async () => {
  await withTempVideo(async (root, relPath, bytes) => {
    const res = await stream(root, relPath, { range: "bytes=100-199" });
    assert.equal(res.statusCode, 206);
    assert.equal(res.getHeader("content-range"), `bytes 100-199/${SIZE}`);
    assert.equal(res.getHeader("content-length"), "100");
    assert.deepEqual(res.body, bytes.subarray(100, 200));
  });
});

test("serveLocalVideo clamps an over-long range to the end of the file", async () => {
  await withTempVideo(async (root, relPath, bytes) => {
    const res = await stream(root, relPath, { range: "bytes=900-999999" });
    assert.equal(res.statusCode, 206);
    assert.equal(res.getHeader("content-range"), `bytes 900-999/${SIZE}`);
    assert.deepEqual(res.body, bytes.subarray(900));
  });
});

test("serveLocalVideo answers an unsatisfiable range with 416", async () => {
  await withTempVideo(async (root, relPath) => {
    const res = await stream(root, relPath, { range: "bytes=5000-6000" });
    assert.equal(res.statusCode, 416);
    assert.equal(res.getHeader("content-range"), `bytes */${SIZE}`);
    assert.equal(res.body.length, 0);
  });
});

test("serveLocalVideo revalidates a finished download with 304", async () => {
  await withTempVideo(async (root, relPath) => {
    const first = await stream(root, relPath);
    const etag = first.getHeader("etag");
    assert.ok(etag, "expected an ETag");

    const second = await stream(root, relPath, { "if-none-match": etag });
    assert.equal(second.statusCode, 304);
    assert.equal(second.body.length, 0);
  });
});

test("serveLocalVideo refuses a path that escapes the root", async () => {
  await withTempVideo(async (root) => {
    const res = new FakeResponse();
    await serveLocalVideo(fakeRequest(), res as never, "../outside.mp4", false, root);
    if (!res.writableEnded) await once(res, "finish");
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.jsonBody, { error: "无效的视频路径" });
  });
});

test("headLocalVideo reports the same validators without a body", async () => {
  await withTempVideo(async (root, relPath) => {
    const res = new FakeResponse();
    await headLocalVideo(fakeRequest(), res as never, relPath, false, root);
    if (!res.writableEnded) await once(res, "finish");
    assert.equal(res.statusCode, 200);
    assert.equal(res.getHeader("content-length"), String(SIZE));
    assert.ok(res.getHeader("etag"));
    assert.equal(res.body.length, 0);
  });
});
