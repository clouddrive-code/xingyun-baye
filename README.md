<div align="center">

# 星云霸业 · 星海觉醒

![星云霸业](docs/social-preview.png)

**深空舰队策略游戏 — 指挥舰队占领空间站，扩张你的星域。**

[![在线游玩](https://img.shields.io/badge/▶_在线游玩-xingyun--baye.pages.dev-2ea44f?style=for-the-badge)](https://xingyun-baye.pages.dev/)

[![Cloudflare Pages](https://img.shields.io/badge/Cloudflare-Pages-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/pages/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)
[![Durable Objects](https://img.shields.io/badge/Durable_Objects-SQLite-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/durable-objects/)
[![JavaScript](https://img.shields.io/badge/JavaScript-ES_Modules-F7DF1E?logo=javascript&logoColor=black)](https://developer.mozilla.org/docs/Web/JavaScript)
[![PWA](https://img.shields.io/badge/PWA-离线可玩-5A0FC8?logo=pwa&logoColor=white)](https://web.dev/progressive-web-apps/)

</div>

## 游戏特色

- **主线战役**：单机推进星域征服，32 位指挥官各有技能与养成线
- **每日信号竞速（signal）**：每天固定种子、限时 3 分钟清场打 AI，和全服比速度
- **真人对决（duel）**：房间码 / 快速匹配、镜像地图公平对局、段位积分与排行榜
- **权威实时模拟**：服务端 50ms tick 推进战场，SSE 推送状态，防作弊结算
- **云存档与账号**：进度、勋章、排行榜全部存服务端，换设备接着打
- **PWA 离线缓存**：装到主屏幕，断网也能打开单机内容
- **全 Cloudflare 部署**：Pages 静态前端 + Worker + Durable Object，零服务器运维

## 游戏画面

| 战役指挥 | 联机竞技场 |
|---|---|
| ![战役指挥](https://xingyun-baye.pages.dev/assets/art/hero/campaign-command.webp) | ![联机竞技场](https://xingyun-baye.pages.dev/assets/art/hero/online-arena.webp) |
| ![战场](https://xingyun-baye.pages.dev/assets/art/hero/battle-backdrop-hd.webp) | ![指挥中心](https://xingyun-baye.pages.dev/assets/art/hero/command-center.webp) |

## 玩法模式

| 模式 | 说明 |
|---|---|
| 主线战役 | 单机星域征服，解锁指挥官与空间站 |
| 每日信号竞速 | 每日固定种子，3 分钟限时清场，竞速榜 |
| 真人对决 | 房间码 / 快速匹配，镜像地图，段位与排行榜 |

线上游玩：<https://xingyun-baye.pages.dev/>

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

## Star 历史

[![Star History Chart](https://api.star-history.com/svg?repos=clouddrive-code/xingyun-baye&type=Date)](https://star-history.com/#clouddrive-code/xingyun-baye&Date)
