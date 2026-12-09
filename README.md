# LocalMovies · 本地视频播放器

一个只读取电脑本地视频的轻量播放器。由 101Movies 改造而来，已移除 TMDB、VOD、HLS、弹幕、同步等所有联网功能；默认只监听 `127.0.0.1:3000`，显式开启局域网模式后可供同一 Wi-Fi 下的手机扫码观看。

## 功能

- **本地目录扫描**：递归扫描指定目录，自动索引视频文件；目录变更时增量更新
- **本地播放**：HTTP Range 流式读取，支持拖动进度条、全屏、音量、倍速；读取块 1MB、`preload="auto"`
- **播放器皮肤**：界面用 Artplayer（倍速、画面比例、镜像、关灯、画中画、网页全屏、移动端手势），按路由懒加载，首页不下载播放器代码
- **视频缩略图**：用 ffmpeg 抽取约 10% 时长处的画面（避开片头卡），960px 宽 JPEG 并缓存；失败时回退到图标
- **继续观看**：记录播放进度，首页显示续播卡片；列表卡片底部显示观看进度条；播放结束自动清除记录
- **播放偏好**：音量、静音、倍速会保存并在下次打开视频时恢复
- **上下集切换**：按文件名自然排序定位同目录视频，支持按钮和快捷键；播放页可展开剧集抽屉直接跳到任意一集；播完弹出 5 秒倒计时自动连播（可取消或立即播放）
- **文件信息**：通过 ffprobe 显示分辨率、视频/音频编码、码率、时长和文件大小
- **本地搜索**：按文件名或路径搜索，多关键词空格分隔
- **主题配色**：内置 6 套深色主题（暖炭灰 / 蓝灰 / 深藏青 / 深墨绿 / 深紫 / 中性灰），首页、搜索页、播放页顶栏都能切换，选择记在 `localStorage`，全站共享
- **界面**：视频列表左上角起排，宽屏每行约 6 个，分页固定在底部居中

## 环境要求

- Node.js 22+（`.nvmrc` / `.node-version` 与 `engines` 已对齐）
- ffmpeg / ffprobe：用于生成缩略图和读取媒体信息，可选但推荐
  - 不在 `PATH` 中时，可通过环境变量指定：`FFMPEG_PATH`、`FFPROBE_PATH`
  - Windows PowerShell 示例：`$env:FFMPEG_PATH = "D:\ytdlp\ffmpeg.exe"`
- 浏览器：推荐 Chrome / Edge。MP4（H.264 + AAC）兼容性最好；MKV / AVI 中的 H.265、AC3、DTS 等编码能否播放取决于浏览器解码能力，无法解码的编码由服务端按需转码（见下）

## 快速开始

```bash
npm install
npm run dev
```

打开 <http://localhost:3000>。

生产模式：

```bash
npm run build:server
npm start
```

`npm start` 直接按生产方式运行（不加载 Vite 中间件）；只有 `npm run dev` 才走开发模式。

构建产物分两处：`dist/` 是前端静态文件（由服务端对外提供），`dist-server/` 是服务端 bundle（不通过 HTTP 暴露，`.cjs`/`.map` 一律 404）。`npm run clean` 会同时清掉两者。

默认端口 3000，可用 `PORT` 覆盖（如 `PORT=3001 npm start`）。端口被占用时启动会直接报错并提示如何换端口或结束旧进程，不会抛一串裸堆栈。

没有 `preview` 脚本：`vite preview` 只服务 `dist`，`/api/*` 会全部 404，用 `npm start` 才是完整服务。

## 手机扫码观看

默认服务只监听本机。要让手机观看电脑里的视频（手机无需保存文件），先停掉当前服务，再用局域网模式启动：

```bash
npm run dev:lan          # 开发模式
npm run build:server && npm run start:lan   # 生产模式
```

启动日志会打印局域网地址。在电脑页面点击顶栏「手机观看」，用手机相机或微信扫描弹窗里的二维码即可；手机需与电脑在同一个 Wi-Fi 下。

配对链接带一次性令牌，首次打开后写入 `HttpOnly` Cookie，30 天内无需重复扫码；本机地址访问不需要令牌。令牌保存在 `.local/lan-token`，重启服务后旧二维码仍然有效，删除该文件可让旧扫码链接立即失效。若手机打不开，请检查 Windows 防火墙是否允许 Node.js 通过专用网络。

不兼容浏览器解码的视频（如 MPEG-4 Part 2）仍会由服务端按需转成 H.264 后播放，首次打开需要等待转码完成。转码在后台进行且同时最多两个：中途关掉页面或切集会让会话脱离，10 秒内没有新的请求接手就终止转码并删除临时文件；已经转好并缓存的文件不受影响。

## 测试

```bash
npm test
```

使用 `node:test`，覆盖路径穿越、Range 解析、分页夹取、搜索匹配、缩略图取帧位置、媒体信息条件请求与本机访问守卫。

## 持续集成

`.github/workflows/ci.yml` 在每次 push 到 `main` 和每个 PR 上跑同一套校验：`npm ci` → `lint` → `test` → `build:server` → 断言产物存在。本地跑同样四步即可复现。

## 设置视频目录

有三种方式，优先级从高到低：

1. 页面右上角点击「视频目录」选择文件夹
2. 设置环境变量 `LOCAL_VIDEO_DIR`
3. 修改 `.local/video-dir.json`

默认目录查找顺序：`LOCAL_VIDEO_DIR` → `~/Videos` → `./local-videos`。

目录变更会通过 `fs.watch` 自动刷新索引。`.local/` 下保存运行时配置与缩略图缓存，不需要提交。

## 播放器快捷键

| 按键 | 功能 |
|---|---|
| `Space` / `K` | 播放 / 暂停 |
| `←` / `J` | 快退 5 秒 |
| `→` / `L` | 快进 5 秒 |
| `PageUp` / `P` | 上一集 |
| `PageDown` / `N` | 下一集 |
| `F` | 全屏 / 退出全屏 |
| `Esc` | 返回列表 |

Artplayer 自带的快捷键已关闭（`hotkey: false`），键盘只由页面这一套处理，避免一次按键触发两次。

## 本地接口

| 接口 | 说明 |
|---|---|
| `GET/POST /api/local/config` | 读取 / 设置视频目录 |
| `GET /api/local/videos` | 视频列表，支持 `q`、`dir`、`page`、`pageSize` |
| `GET /api/local/siblings` | 同目录完整视频列表，用于上下集切换 |
| `GET /api/local/media-info` | ffprobe 读取的媒体信息，带 ETag / Last-Modified，未变更时返回 304 |
| `GET/HEAD /api/local/stream` | 视频流，支持 Range、ETag、304 |
| `GET /api/local/thumb` | 缓存的视频缩略图 |

## 访问限制

服务只监听 `127.0.0.1`，但这并不足以挡住浏览器：DNS rebinding 可以让任意网站在浏览器里以「同源」的身份访问本机服务。因此所有请求都会在进入路由前校验：

- `Host` 必须是 `localhost` / `127.0.0.1` / `[::1]`，且端口与实际监听端口一致（默认 3000）
- 若带 `Origin`，必须是应用自身的源（含端口）；`null` 源一律拒绝
- `Sec-Fetch-Site: cross-site` 一律拒绝

不满足时返回 403，接口与视频字节都不会下发。这也意味着：不要用端口转发、内网穿透或反向代理暴露这个服务——它按「只给本机用」设计。

所有响应还带一组安全头：`X-Content-Type-Options: nosniff`（视频流与缩略图的 Content-Type 由扩展名决定，禁止浏览器嗅探）、`Referrer-Policy: no-referrer`、`X-Frame-Options: DENY`、`Permissions-Policy` 关闭摄像头/麦克风/定位。生产模式另有 CSP（`default-src 'self'`、`frame-ancestors 'none'` 等），开发模式不加，因为 Vite 的客户端需要内联脚本与 websocket。

`/api` 下的未知路径返回 `404 {"error":"接口不存在"}`；请求体不是合法 JSON 时返回 `400 {"error":"请求体不是合法 JSON"}`，两者都不会落到 SPA 回退或 Express 默认的 HTML 错误页。

## 项目结构

```text
server.ts                         Express 入口，仅注册本地接口
src/server/localGuard.ts          Host / Origin 守卫，拦截 DNS rebinding 与跨站请求
src/server/localVideoService.ts   扫描索引、流媒体、缩略图、媒体信息
src/server/cachePaths.ts          缩略图 / 转码缓存的落盘位置
src/server/cacheMaintenance.ts    缓存清理：临时文件与容量上限
src/pages/LocalBrowse.ts          本地视频列表与继续观看
src/pages/Search.ts               本地文件名 / 路径搜索
src/pages/LocalPlayer.ts          播放器页面、进度、偏好、上下集
src/players/                      Artplayer 适配层，只暴露原生 video 元素
src/router.ts                     前端路由与历史栈管理
src/keyboard.ts                   全局键盘事件优先级分发
src/mobileWatch.ts                手机扫码观看弹窗
src/codecSupport.ts               浏览器解码能力判断
src/theme.ts                      主题清单、localStorage 记忆、写 <html data-theme>
src/themePicker.ts                顶栏的配色切换按钮与面板（各页复用）
src/localApi.ts                   前端本地 API 封装
src/localPlayback.ts              播放进度与偏好存储
tests/                            node:test 单元测试
.local/                           运行时配置、缩略图与转码缓存
```

## 缓存

`.local/thumbs` 存缩略图、`.local/transcoded` 存按需转出的 H.264 文件，两者都是可再生的派生数据：删掉只会让下一次播放多花几秒，不影响视频本身。

服务启动时和每隔 6 小时清理一次：先删超过 1 小时的 `.tmp-*` 残留（上一次进程崩了才会留下），再按"最久未写入"顺序删到容量上限——缩略图默认 200 MB、转码缓存默认 2048 MB，可用 `THUMB_CACHE_MAX_MB` / `TRANSCODE_CACHE_MAX_MB` 调整。正在被播放的文件在 Windows 上删不掉（EBUSY），会被自动跳过。

## 说明

- 应用不上传、不复制视频文件，只读取本地目录并通过本机 HTTP 流式传输
- 服务只监听 `127.0.0.1`，无需账号，无外部网络请求、统计或追踪
- 该文件已不包含任何 TMDB / VOD / 远程同步配置

## 许可

沿用上游项目的 [MIT License](LICENSE)。
