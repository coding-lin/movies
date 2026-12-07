import "dotenv/config";
import express from "express";
import path from "node:path";
import { createLocalOnlyGuard } from "./src/server/localGuard";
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

/**
 * Local-only server. No remote APIs, no TMDB/VOD/danmu/sync endpoints.
 * It only serves the app shell and streams video files from this computer.
 */
async function startServer() {
  const app = express();
  const PORT = 3000;

  app.disable("x-powered-by");
  // Runs before every route so a rebound page cannot read the shell or the media.
  app.use(createLocalOnlyGuard(PORT));
  app.use(express.json());

  app.get("/api/local/config", (_req, res) => {
    res.json({ root: getVideoRoot() });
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
      const dir = typeof req.query.dir === "string" ? req.query.dir : "";
      const page = parseInt(String(req.query.page || "0"), 10) || 0;
      const pageSize = parseInt(String(req.query.pageSize || "24"), 10) || 24;
      const data = await listLocalVideos({ q, dir, page, pageSize });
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
      await serveLocalMediaInfo(res, relPath);
    } catch {
      res.status(500).json({ error: "读取视频信息失败" });
    }
  });

  app.head("/api/local/stream", (req, res) => {
    const relPath = typeof req.query.path === "string" ? req.query.path : "";
    void headLocalVideo(req, res, relPath);
  });

  app.get("/api/local/stream", (req, res) => {
    const relPath = typeof req.query.path === "string" ? req.query.path : "";
    void serveLocalVideo(req, res, relPath);
  });

  app.get("/api/local/thumb", (req, res) => {
    const relPath = typeof req.query.path === "string" ? req.query.path : "";
    void serveLocalThumbnail(req, res, relPath);
  });

  if (isDev) {
    // Imported lazily so a production install never needs vite on disk.
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    // Vite puts content-hashed bundles in dist/assets, so those can be cached
    // forever; everything else keeps the default revalidating behaviour because
    // index.html must pick up a new hashed name after every build.
    const assetDir = path.join(distPath, "assets") + path.sep;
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

  app.listen(PORT, "127.0.0.1", () => {
    console.log(`本地视频服务已启动: http://localhost:${PORT}`);
  });
}

startServer();
