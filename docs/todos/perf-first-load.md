# qqbot 全套首开与启动性能优化

> 工作树：`perf-first-load`（基于含 HeroUI v3 前端重构的最新 `qqbot` `main`）

## 一、方案定稿与前置依赖

- [x] 方案定稿：移除 Google Fonts 外网阻塞、默认预构建生产启动、登录直达、SSE 按需收敛、日志尾部按块读取。
- [x] 前置依赖：独立工作树已创建，依赖已安装，可在不触碰真实配置与密钥的前提下开发验证。

## 二、阶段一：全套性能优化实现与单测

> 负责：`codex · deepseek-v4.1-flash`

### 2.1 移除 `next/font/google` 外网字体阻塞

- [x] 移除 `src/app/layout.tsx` 中的 `Inter` / `next/font/google`。
- [x] 在 `src/app/globals.css` 配置现代系统无衬线字体栈与等宽字体栈，保持浅/暗主题和 HeroUI v3 排版一致。
- [x] 验证生产构建构建阶段不发起 Google Fonts 外网拉取（源码与 `.next` 产物均无 Google Fonts 引用）。

### 2.2 生产启动脚本与 `dev` 提速评估

- [x] 在 `package.json` 提供一键预构建生产启动脚本 `start:prod`，保留 `dev` / `build` / `start` 原脚本名。
- [x] 将 `restart.sh` 默认切为预构建生产模式，支持 `--dev` 开发模式，精准停止 8090 端口旧进程并给出清晰提示。
- [x] 评估 `next dev --turbopack` 与当前 `next.config.ts` 的兼容性并记录结论：Next.js 15.5.19 短时探测（8092 端口）虽 937ms Ready，但输出 `Webpack is configured while Turbopack is not, which may cause problems.`，且 instrumentation 阶段出现 `getCronEngine is not a function` 启动失败；默认 webpack dev 对照探测 3.7s Ready 且定时任务引擎正常启动。另当前 `webpack.watchOptions.ignored` 无 Turbopack 等价配置项。存在明确兼容风险，故不提供 `dev:turbo`，保持原 `dev`（webpack）不变。

### 2.3 消除登录后 `/` → `/dashboard` 多余整页重定向

- [x] 未登录访问 `/` 时直接进入 `/login`，登录后可一步直达 `/dashboard`。
- [x] 登录页将空值、`/` 或非法外部路径安全规范化为 `/dashboard`，仅允许站内相对路径，防止开放重定向。
- [x] 为登录回跳路径规范化补充单元测试。

### 2.4 收敛 `qqbot` 模式下的 SSE 与重复广播请求

- [x] 仅在 `/logs` 实时日志页或 NapCat（`active === 'napcat'`）实时状态场景建立 `/api/events` SSE 连接；`app-shell` 已核验无 SSE，`qqbot` 的 `/dashboard`、`/cron`、`/settings` 均不建连。
- [x] `/api/events` 增加 `topics` / `channel` 订阅过滤与 15s keep-alive 心跳，并保持无参数调用向后兼容。
- [x] 修复 NapCat 模式下初始 `loadData()` 与 SSE 首次 `connection_status` 导致的重复 `/api/ws` 并发请求。
- [x] 为 SSE 过滤与客户端订阅策略补充单元测试。

### 2.5 日志启动加载改为尾部按块读取

- [x] `src/lib/logger.ts` 的 `loadRecentLogs()` 改为从文件末尾按 64KB 固定块逆序读取，凑齐最近 100 条（受 `maxEntries` 上限约束）有效日志后停止。
- [x] 正确处理多字节 UTF-8 跨块截断、不完整首行、损坏 JSON 行（容错跳过）及跨日期文件补齐。
- [x] 补充尾部读取单元测试：小文件、跨日期文件、多块大文件与中文 UTF-8 跨块边界、损坏 JSON 容错。

### 2.6 全量验收记录

- [x] `bun run test` 全量通过：60 个测试文件、811 条测试全部通过（较基线 55 文件 / 773 条新增 5 文件 / 38 条）。
- [x] `bunx tsc --noEmit` 通过（退出码 0）。
- [x] `bun run build` 通过（退出码 0，编译 6.0s，26 个页面生成完成，零 lint / build error），且源码与 `.next` 产物均无 Google Fonts 引用；构建期日志尾部加载实测为 `100 条 / 23017 字节 / 1 块`。
- [x] `bash -n restart.sh` 与 `./restart.sh --help` 校验通过；`start:prod` 已确认为 `bun run build && bun run start`。

## 三、阶段二：真浏览器首开性能实测与功能回归

> 负责：`claude` + `ego-browser`（留空，待阶段一完成后执行）

- [x] **E2E-1 生产模式启动与首开耗时实测**：验证无 Google Fonts 外网请求，记录启动与首屏渲染耗时（毫秒级）。
  - 实测证据（2026-12-26，Chrome DevTools Protocol，禁用浏览器缓存）：`next start -p 8091` 服务端 `Ready in 240ms`（进程启动至 Ready 日志墙钟 374ms；补建生产构建 `bun run build` 编译 5.5s / 总 11.51s）。
  - 新页面首次打开 `http://localhost:8091/` 到登录页表单渲染完成（含字体就绪与双 rAF）：**墙钟 185ms**；Navigation Timing：responseStart 4.3ms、loadEventEnd 39.3ms、FCP 40ms，redirectCount 1（`/` 307 → `/login` 200）。
  - CDP Network 共 14 个请求，全部为 `localhost:8091` 同源：**Google Fonts（fonts.googleapis.com / fonts.gstatic.com）请求 0 个**、外网请求 0 个；11 个生产 Hash JS Chunk 共传输 205,625 字节（主要 Chunk `content-encoding: gzip`），CSS `2d894a38ba7097b4.css` 传输 50,339 字节（gzip）。
  - `console.error` 0、`pageerror` 0、`HTTP >= 400` 0、SSE 请求 0。
- [x] **E2E-2 登录一步直达 `/dashboard`**：访问 `/` → `/login` → 登录后直接进入 `/dashboard`，确认无 `/` 二次跳转。
  - 实测证据：未登录访问 `http://localhost:8091/` 返回 `HTTP/1.1 307 Temporary Redirect`，`location: /login`（无 `?from=/`）；浏览器网络事件同样记录 `/` 307 → `/login` 200，`redirectCount=1`。
  - 输入测试 Token 点击登录后的 CDP 文档跳转链：`POST /api/auth 200` → `Document GET /dashboard 200`；文档导航数 1，登录后 `GET /` 307 二次跳转次数 0。
  - 登录点击到 `/dashboard` 渲染出「运行概览」与「QQ 官方机器人通道」：**墙钟 134ms**（FCP 48ms、DOMContentLoaded 24.1ms、load 24.9ms）；`console.error` 0、`pageerror` 0、`HTTP >= 400` 0。
- [x] **E2E-3 `qqbot` 模式 SSE 收敛**：`/dashboard`、`/cron`、`/settings` 无常驻无用 `/api/events`；`/logs` 正常建立连接并接收日志流。
  - 实测证据（`channel.active="qqbot"`、`switcherEnabled=false`）：依次访问 `/dashboard`、`/cron`、`/settings`，每页停留 1.6s，CDP Network 与 Performance Resource Timing 均记录 **`/api/events` 请求 0 个**；三页仅有 `/api/channel`、`/api/cron-engine/tasks|status`、`/api/config` 等常规 200 请求，无任何 console/page/HTTP 错误。
  - 进入 `/logs`：建立 `GET /api/events?topics=logs`，状态 200、`mimeType`/`content-type` 均为 `text/event-stream`、`cache-control: no-cache, no-transform`；初始 `/api/logs?limit=200` 200 载入 35 条日志。
  - 实时流验证：通过真实 `POST /api/ws`（`send_msg`，200）触发探针日志 `sse-e2e-894053`，SSE 实时将日志行追加至顶部（35 → 36 条），DOM 命中探针内容「事件 / message / 发送」。
  - 搜索输入 `sse-e2e-894053` 后精确收敛为 1 条（匹配行 1）；点击「事件」筛选后仅显示 1 条且级别徽章唯一为「事件」；恢复「全部」后回到 36 条。全程 `console.error` 0、`pageerror` 0、`HTTP >= 400` 0（筛选切换重订阅时旧 EventSource 关闭产生的 `canceled: true` 中止属预期行为）。
- [x] **E2E-4 HeroUI v3 核心页面与暗色模式零回归**：截图留证，并确认后台预览就绪。
  - 浅色 `/dashboard`：`html.class="light"`、`localStorage.theme="light"`；`getComputedStyle(document.body).fontFamily` 为 `-apple-system, "system-ui", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", Roboto, sans-serif`（**不含 Google Inter**）；中文标题 `h1` 30px/600，Hero 卡片圆角 32px，健康快照与能力卡片层次清晰，无横向溢出（viewport 1694px = scrollWidth 1694px）；`console.error`/`pageerror`/`HTTP >= 400` 均为 0。
  - 截图：`/Users/makabaka/Library/Application Support/orca/chat-scratch/62704caab2162e4d9e6613fd8732e157/perf-e2e-dashboard-light.png`（387,406 字节，全页）。
  - 切换暗色并进入 `/logs`：`html.class="dark"`、`localStorage.theme="dark"`；`/api/events?topics=logs` 200 `text/event-stream`，暗色下正常渲染 42 条日志并实时接收探针 `sse-dark-944003`（置顶行显示「事件 / message / 发送」）。
  - 暗色对比度实测（WCAG）：正文 19.74:1、h1 19.74:1、表头 6.75:1、日志数据 6.75:1、次要文本 7.72:1、当前导航 17.94:1、非当前导航 7.02:1，均高于 AA 4.5:1；无横向溢出；`console.error`/`pageerror`/`HTTP >= 400` 均为 0。
  - 截图：`/Users/makabaka/Library/Application Support/orca/chat-scratch/62704caab2162e4d9e6613fd8732e157/perf-e2e-logs-dark.png`（226,406 字节，全页）。
  - 后台预览就绪：生产 `.next` 构建产物已保留（`BUILD_ID=pcF9B1N9uJmOnbchwubs5`），可直接 `./node_modules/.bin/next start -p 8091` 预览；本阶段收尾已停止 8091 并还原测试前 `data/`。

## 四、验收汇总与待合并 `main`

- [x] 汇总阶段一自动验收与阶段二真浏览器实测证据（2026-12-26）。
- [x] 经用户确认后合并至 `main`：2026-12-27 经老大 8091 实机预览验收通过并合入本地 main（暂不 push）。
