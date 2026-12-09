import "dotenv/config";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as QRCode from "qrcode";
import { createLocalOnlyGuard, isLoopbackHost } from "./src/server/localGuard";
import { startCacheMaintenance } from "./src/server/cacheMaintenance";
import {
  getVideoRoot,
  headLocalVideo,
  listLocalVideos,
  listSiblingVideos,
  serveLocalMediaInfo,
  serveLocalThumbnail,
  serveLocalVideo,
  setVideoRoot,
} from "./src/server/localVideoService";

/**
 * Dev mode starts the Vite middleware; everything else serves the built dist.
 * Decided by `--dev` or NODE_ENV=development so that a plain `npm start`
 * (which sets neither) still runs in production instead of silently booting Vite.
 */
const isDev =
  process.env.NODE_ENV === "development" || process.argv.includes("--dev");

const PORT = Number(process.env.PORT) || 3000;
/** LAN mode is opt-in: default stays bound to loopback with no pairing token. */
const ALLOW_LAN = process.env.LAN === "1" || process.argv.includes("--lan");
const HOST = ALLOW_LAN ? "0.0.0.0" : "127.0.0.1";
const TOKEN_FILE = path.resolve(process.cwd(), ".local/lan-token");
const PAIR_COOKIE = "lm_key";
const PAIR_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * `'unsafe-inline'` is required by two things the app really does: the pre-paint
 * iOS-standalone snippet in index.html, and Artplayer injecting its own <style>.
 * Everything else is locked to same-origin, which is what stops an injected or
 * rebound page from pulling in remote code.
 */
const PROD_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  // The QR dialog paints its code as a data: URL.
  "img-src 'self' data:",
  "media-src 'self'",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/** Reused across restarts so a printed/scanned QR code keeps working. */
function loadLanToken(): string {
  try {
    const saved = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    if (/^[a-f0-9]{32}$/.test(saved)) return saved;
  } catch {
    // First run, or the file was removed deliberately.
  }
  const token = crypto.randomBytes(16).toString("hex");
  fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
  fs.writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
  return token;
}
const LAN_TOKEN = ALLOW_LAN ? loadLanToken() : "";

function tokenMatches(candidate: string): boolean {
  const a = Buffer.from(candidate);
  const b = Buffer.from(LAN_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function cookieValue(header: string | undefined, name: string): string {
  for (const part of (header || "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return "";
}

function lanAddresses(): string[] {
  const addresses = new Set<string>();
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    // WSL / Hyper-V adapters are not reachable from a phone on the Wi-Fi.
    if (/vEthernet|WSL|Docker|Hyper-V|Virtual|VMware|Loopback/i.test(name)) continue;
    for (const entry of entries || []) {
      if (entry.family === "IPv4" && !entry.internal) addresses.add(entry.address);
    }
  }
  return [...addresses].sort();
}

/** Pairing URL embedded in the QR code; no token is minted in loopback mode. */
function pairingUrl(): string | null {
  const address = lanAddresses()[0];
  return address ? `http://${address}:${PORT}/?k=${LAN_TOKEN}` : null;
}

/** `transcode=1` opts a stream into the on-demand H.264 conversion. */
function wantsTranscode(value: unknown): boolean {
  return value === "1" || value === "true";
}

/** Turns a listen failure into one actionable line instead of a raw stack. */
function reportListenError(err: NodeJS.ErrnoException): never {
  if (err.code === "EADDRINUSE") {
    console.error(
      [
        `启动失败：端口 ${PORT} 已被占用。`,
        "多半是上一个服务没有退出（例如关掉终端窗口时进程仍在后台）。",
        "处理方式：",
        "  - 直接换端口：PORT=3001 npm start",
        `  - 或结束占用进程：Windows 用 netstat -ano | findstr :${PORT} 查到 PID 后 taskkill /PID <PID> /F`,
        "                   macOS / Linux 用 lsof -i :" + PORT + " 后 kill <PID>",
      ].join("\n")
    );
    process.exit(1);
  }
  if (err.code === "EACCES") {
    console.error(
      `启动失败：没有权限绑定端口 ${PORT}（1024 以下端口通常需要管理员权限）。用 PORT=3001 npm start 换一个高位端口。`
    );
    process.exit(1);
  }
  console.error(`启动失败：${err.code || err.name} ${err.message}`);
  process.exit(1);
}

/**
 * Local-only server. No remote APIs, no TMDB/VOD/danmu/sync endpoints.
 * It only serves the app shell and streams video files from this computer.
 */
async function startServer() {
  const app = express();

  app.disable("x-powered-by");

  // Defence in depth behind the Host/Origin guard. `nosniff` matters most here:
  // the stream and thumbnail endpoints derive Content-Type from a file extension,
  // so a mislabelled file must never be sniffed into something executable. The
  // CSP is production-only — Vite's dev client needs inline scripts and a
  // websocket, and the dev server is a developer-only surface anyway.
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=()"
    );
    if (!isDev) res.setHeader("Content-Security-Policy", PROD_CSP);
    next();
  });

  // Runs before every route so a rebound page cannot read the shell or the media.
  app.use(createLocalOnlyGuard(PORT, ALLOW_LAN));

  // A LAN request must first present the token printed in the phone QR code.
  // The token is exchanged for an HttpOnly cookie, so subsequent video fetches
  // (including <video src>) are authenticated without touching the front end.
  if (ALLOW_LAN) {
    app.use((req, res, next) => {
      const loopback = isLoopbackHost(req.get("host"), PORT);
      if (loopback) {
        next();
        return;
      }
      const supplied =
        req.method === "GET" && typeof req.query.k === "string" ? req.query.k : "";
      if (supplied && tokenMatches(supplied)) {
        res.cookie(PAIR_COOKIE, LAN_TOKEN, {
          httpOnly: true,
          sameSite: "lax",
          path: "/",
          maxAge: PAIR_MAX_AGE_MS,
        });
        const rest = { ...req.query };
        delete rest.k;
        const query = new URLSearchParams();
        for (const [key, value] of Object.entries(rest)) {
          if (typeof value === "string") query.set(key, value);
        }
        const suffix = query.toString();
        res.redirect(302, req.path + (suffix ? `?${suffix}` : ""));
        return;
      }
      if (cookieValue(req.get("cookie"), PAIR_COOKIE) === LAN_TOKEN) {
        next();
        return;
      }
      res
        .status(401)
        .type("text/plain; charset=utf-8")
        .send("请先在电脑上点击「手机观看」，用手机扫码获取访问链接。");
    });
  }
  app.use(express.json());

  app.get("/api/local/config", (_req, res) => {
    res.json({ root: getVideoRoot() });
  });

  app.get("/api/local/lan", (_req, res) => {
    const addresses = lanAddresses();
    res.json({
      enabled: ALLOW_LAN,
      port: PORT,
      addresses: ALLOW_LAN ? addresses : [],
    });
  });

  app.get("/api/local/qr", async (_req, res) => {
    if (!ALLOW_LAN) {
      res.status(400).json({ error: "未开启局域网模式，请运行 npm run dev:lan 或 npm start:lan" });
      return;
    }
    const url = pairingUrl();
    if (!url) {
      res.status(503).json({ error: "未检测到局域网地址，请检查网络连接" });
      return;
    }
    try {
      const dataUrl = await QRCode.toDataURL(url, {
        width: 320,
        margin: 1,
        errorCorrectionLevel: "M",
        color: { dark: "#111827", light: "#ffffff" },
      });
      res.json({ dataUrl, url });
    } catch (err) {
      res.status(500).json({ error: `二维码生成失败：${String(err)}` });
    }
  });

  app.post("/api/local/config", (req, res) => {
    try {
      const root = setVideoRoot(req.body?.dir);
      res.json({ root, ok: true });
    } catch (err: any) {
      res.status(400).json({ ok: false, error: err?.message || "无法设置目录" });
    }
  });

  app.get("/api/local/videos", async (req, res) => {
    try {
      const q = typeof req.query.q === "string" ? req.query.q : "";
      const page = parseInt(String(req.query.page || "0"), 10) || 0;
      const pageSize = parseInt(String(req.query.pageSize || "24"), 10) || 24;
      const data = await listLocalVideos({ q, page, pageSize });
      res.setHeader("Cache-Control", "no-store");
      res.json(data);
    } catch (err) {
      console.error("Failed to scan local videos:", err);
      res.status(500).json({ error: "扫描本地视频失败" });
    }
  });

  app.get("/api/local/siblings", async (req, res) => {
    const relPath = typeof req.query.path === "string" ? req.query.path : "";
    try {
      res.setHeader("Cache-Control", "no-store");
      res.json(await listSiblingVideos(relPath));
    } catch {
      res.status(400).json({ error: "无效的视频路径" });
    }
  });

  app.get("/api/local/media-info", async (req, res) => {
    const relPath = typeof req.query.path === "string" ? req.query.path : "";
    try {
      await serveLocalMediaInfo(req, res, relPath);
    } catch {
      res.status(500).json({ error: "读取视频信息失败" });
    }
  });

  app.head("/api/local/stream", (req, res) => {
    const relPath = typeof req.query.path === "string" ? req.query.path : "";
    void headLocalVideo(req, res, relPath, wantsTranscode(req.query.transcode));
  });

  app.get("/api/local/stream", (req, res) => {
    const relPath = typeof req.query.path === "string" ? req.query.path : "";
    void serveLocalVideo(req, res, relPath, wantsTranscode(req.query.transcode));
  });

  app.get("/api/local/thumb", (req, res) => {
    const relPath = typeof req.query.path === "string" ? req.query.path : "";
    void serveLocalThumbnail(req, res, relPath);
  });

  // Must run before both branches below: in dev the Vite middleware, in
  // production the SPA fallback, would otherwise answer a typo'd endpoint with
  // 200 + the app shell, and the client would fail on "<" instead of "404".
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "接口不存在" });
  });

  // A malformed request body fails inside express.json(), which would otherwise
  // reach Express's default handler and come back as an HTML stack trace — the
  // exact shape the JSON 404 above exists to avoid.
  app.use(
    "/api",
    (err: any, _req: Request, res: Response, _next: NextFunction) => {
      if (res.headersSent) return;
      const status = Number(err?.status ?? err?.statusCode) || 500;
      const error =
        err?.type === "entity.parse.failed"
          ? "请求体不是合法 JSON"
          : err?.type === "entity.too.large"
            ? "请求体超过 100 KB 限制"
            : status >= 500
              ? "服务器内部错误"
              : String(err?.message || "请求无效");
      res.status(status).json({ error });
    }
  );

  if (isDev) {
    // Imported lazily so a production install never needs vite on disk.
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      // The local-only guard already restricts Host headers; Vite's own dev
      // host check must not reject a phone browsing via the LAN IP.
      server: { middlewareMode: true, allowedHosts: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    // Vite puts content-hashed bundles in dist/assets, so those can be cached
    // forever; everything else keeps the default revalidating behaviour because
    // index.html must pick up a new hashed name after every build.
    const assetDir = path.join(distPath, "assets") + path.sep;
    // The server bundle is built into dist-server/ precisely so it never lands
    // here, but a stale build or a manual `esbuild --outfile=dist/...` must not
    // be downloadable either: the app shell has no business serving code.
    app.use((req, res, next) => {
      if (/\.(?:cjs|mjs|map)$/i.test(req.path)) {
        res.status(404).end();
        return;
      }
      next();
    });
    app.use(
      express.static(distPath, {
        setHeaders(res, filePath) {
          if (filePath.startsWith(assetDir)) {
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          }
        },
      })
    );
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  const server = app.listen(PORT, HOST, () => {
    console.log(`本地视频服务已启动: http://localhost:${PORT}`);
    if (ALLOW_LAN) {
      const url = pairingUrl();
      for (const address of lanAddresses()) {
        console.log(`局域网地址: http://${address}:${PORT}`);
      }
      console.log(url ? `手机扫码链接: ${url}` : "未检测到局域网地址");
    }
  });
  server.on("error", reportListenError);

  // Posters and converted files are derived data with no upper bound otherwise:
  // start a sweep now (a crashed run may have left `.tmp-*` files behind) and
  // every six hours after that.
  startCacheMaintenance();
}

startServer().catch((err) => {
  console.error(`启动失败：${err?.message || err}`);
  process.exit(1);
});
