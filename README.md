# 星云霸业 · 星海觉醒

深空舰队策略游戏：指挥舰队占领空间站、扩张星域。单机有主线战役与每日竞速（signal，每天固定种子、限时 3 分钟清场打 AI），联机有真人对决房间（duel，房间码/快速匹配、镜像地图、段位积分与排行榜）。

线上站点：<https://xingyun-baye.pages.dev/>（自定义域名 xingyun.skir.eu.cc）

## 架构

```
浏览器 ── Pages (xingyun-baye) ──静态前端 frontend/
              │
              └─ Pages Function functions/api/[[path]].js
                    │  service binding ARENA_API
                    ▼
              Worker (xingyun-baye-api，无公开网址)
                    │
                    └─ Durable Object ArenaState（SQLite 存储）
                         账号 / 会话 / 对局结算 / 排行榜 / 云存档
                         权威实时模拟（50ms tick，SSE 推送战场状态）
```

- 前端是纯静态站（PWA，含 service worker 离线缓存），游戏逻辑在 `assets/app/` 的打包 JS 里，美术资源在 `assets/art/`。
- 后端是单个 Worker + 一个 Durable Object（`ArenaState`），所有联机状态与账号数据都在 DO 的 SQLite 里；Worker 不开 workers.dev，只能经 Pages 的 service binding 访问。
- 预览环境有一套平行的后端 `xingyun-baye-api-preview`，Pages 的 preview 环境绑定它，数据与正式环境隔离。

## 目录结构

```
backend/rules.json          游戏规则数据：32 位指挥官、空间站类型、单机布局、4 张对决地图
worker/engine.mjs           权威模拟引擎（Match / Arena、AI、技能、结算触发）
worker/storage.mjs          DO SQLite 存储（账号、会话、对局、分数、勋章、云存档）
worker/index.mjs            Worker 入口 + ArenaState DO（HTTP API、SSE、限流）
functions/api/[[path]].js   Pages Function：/api/* 代理到 ARENA_API binding
frontend/                   Pages 静态站（见下方“前端文件”说明）
scripts/download-assets.mjs 从线上站下载完整前端文件到 frontend/
wrangler.toml               后端 Worker 配置（含 preview 环境）
wrangler.pages.toml         前端 Pages 配置与 service binding 说明
```

## 部署

先补齐前端文件（仓库里只有可忠实恢复的文本文件，二进制美术/图标/字体和打包 JS/CSS 需从线上站下载）：

```bash
node scripts/download-assets.mjs
```

部署后端 Worker（正式 + 预览）：

```bash
npx wrangler deploy              # xingyun-baye-api
npx wrangler deploy --env preview  # xingyun-baye-api-preview
```

部署前端 Pages（在仓库根目录执行，`functions/` 会一并上传）：

```bash
npx wrangler pages deploy frontend --project-name xingyun-baye
```

确认 Pages 绑定（Dashboard → Pages → xingyun-baye → Settings → Bindings）：

- Production：service binding `ARENA_API` → Worker `xingyun-baye-api`
- Preview：service binding `ARENA_API` → Worker `xingyun-baye-api-preview`

后端只有一个环境变量 `STAGE`（`production` / `preview`，已写在 wrangler.toml），没有密钥类配置。

## 本地开发

```bash
npx wrangler dev                 # 后端 Worker（DO 本地模拟）
npx wrangler pages dev frontend  # 前端 + Functions（需另开终端跑 Worker 并配置 binding）
```

后端代码可直接用 esbuild 打包验证：

```bash
npx esbuild worker/index.mjs --bundle --format=esm --outfile=/tmp/bundle.mjs
```

## 源码恢复说明（2026-12-29）

原项目文件已遗失，本仓库于 2026-12-29 从线上部署恢复整理：

- **后端**：从 Worker 的 esbuild 打包产物按模块注释拆分还原为 `backend/rules.json`、`worker/engine.mjs`、`worker/storage.mjs`、`worker/index.mjs`，去除了打包辅助代码（`__name`/`__defProp` 包装），逻辑与线上一致；已通过语法检查、esbuild 打包和引擎冒烟测试。
- **前端文本文件**：`assets/art/manifest.json`、`manifest.webmanifest` 为线上原文；`sw.js`、`index.html`、`offline.html` 按线上内容重构（逻辑/文案一致，格式恢复）；`robots.txt` 线上返回的是 Cloudflare 注入的 content-signal 文本，仓库里放的是标准 Allow 版本，原文件内容未知。
- **前端其余文件不在仓库内**：打包 JS/CSS（`assets/app/app.85789d9c8f58.js/.css`）、字体、图标和 190 个美术文件无法从渲染后的页面文本忠实恢复，运行 `scripts/download-assets.mjs` 可从线上站把完整 201 个部署文件下载到 `frontend/`（含指挥官头像与地图缩略图；brand 目录线上比 manifest 多 1 个文件，文件名未知，脚本未包含）。
- **Pages Function 为重构**：`functions/api/[[path]].js` 的线上源码后台不提供，现按 Worker 期望的请求头（`X-Arena-Origin` / `X-Arena-Client-IP` / `X-Arena-Secure` / `X-Arena-Preview`）重写代理逻辑，行为与线上一致但非原始代码。
