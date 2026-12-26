# 项目级 TODO：qqbot 首期前端重构（HeroUI v3 柔和现代工作台 + 核心 4 页 + 登录/导航 + 暗色模式）

- **工作分支**：`hui0882/frontend-heroui-v3`（独立子工作树，待阶段二验收通过并经老大确认后再合并 `main`）
- **关联定稿（2026-12-26 老大已批准）**：将 `qqbot` 前端从手写原生 HTML + Emoji 全面升级为 **HeroUI v3（柔和圆角渐变卡片 · 个人智能助手工作台风）+ `lucide-react` 图标 + `next-themes` 浅/暗/跟随系统双主题**，严格保持既有后端 `/api/*` 契约不变。
- **红线**：不读取/打印本机 `data/config.json` 或密钥凭据；不改后端 API 业务逻辑；不擅自提交、推送或合并。

---

## 一、方案定稿与前置依赖（已勾选）
- [x] 定稿视觉方向与范围：HeroUI v3 柔和圆角渐变卡片 · 个人智能助手工作台风格 + `lucide-react` 图标 + `next-themes` 三态主题（浅 / 暗 / 跟随系统）
- [x] 确认依赖版本基线：Next 15.5.19 / React 19.2.7 / Tailwind CSS 4.3.1 / `lucide-react` 0.460.0，满足 HeroUI v3 前置要求（React 19 + Tailwind CSS v4）
- [x] 确认安装 `@heroui/react`、`@heroui/styles`、`next-themes`（实测版本：`@heroui/react@3.2.9`、`@heroui/styles@3.2.9`、`next-themes@0.4.6`），写组件前已核对 `node_modules/@heroui/react/dist/**/*.d.ts` 真实导出与 compound component 语法
- [x] 逐一只读核对既有页面与接口契约：`src/app/layout.tsx`、`globals.css`、`login/page.tsx`、`(authenticated)/layout.tsx`、`dashboard/cron/logs/settings/contacts` 及 `src/components/*`、`src/app/api/*`，确保不丢失接口调用与交互

## 二、阶段一开发与单测（负责：`codex · deepseek-v4.1-flash`）

### 2.1 依赖与主题底座
- [x] 安装 `@heroui/react`、`@heroui/styles`、`next-themes` 并写入 `package.json` / `bun.lock`
- [x] `src/app/globals.css` 严格保持 `@import "tailwindcss";` 在前、`@import "@heroui/styles";` 在后，并补充柔和渐变卡片 / 工作台辅助样式（`.light` 与 `.dark` 双主题高可读）
- [x] `src/app/layout.tsx` 为 `<html>` 添加 `suppressHydrationWarning`，接入客户端 `ThemeProvider`（`next-themes`：`attribute="class"`、`defaultTheme="system"`、`enableSystem`）与 Toast Provider，`<body>` 使用 `bg-background text-foreground` 与柔和背景层次

### 2.2 全局导航壳与登录页
- [x] 重构 `src/app/(authenticated)/layout.tsx` 与导航壳：HeroUI v3 柔和圆角顶栏胶囊导航 + `lucide-react` 图标 + 主题切换按钮（浅 / 暗 / 跟随系统）
- [x] 导航壳请求 `/api/channel`，展示官方 QQ 通道在线状态芯片（`qqbotStatus` 映射），按 `switcherEnabled` 控制「联系人」导航显隐（`false` 时隐藏）
- [x] 重构 `src/app/login/page.tsx`：HeroUI v3 柔和渐变登录卡片 + 图标，保留 `POST /api/auth`、错误提示、`from` 跳转与加载态
- [x] `src/app/(authenticated)/contacts/page.tsx`：直访且 `switcherEnabled === false` 时在顶部给出柔和提示（官方单聊模式，联系人/群为旧 NapCat 通道功能），完整保留旧逻辑

### 2.3 运行概览（`/dashboard`）
- [x] 重构 `src/app/(authenticated)/dashboard/page.tsx`：柔和渐变 Hero 状态卡 + 健康快照网格 + 模块能力卡片
- [x] 保留 `/api/channel`、`/api/ws`（`get_login_info` / `get_status` / `get_version_info`）与 `/api/events` SSE 逻辑；旧 NapCat 面板仅在 `active === 'napcat'` 时展示

### 2.4 定时任务（`/cron`）
- [x] 重构 `src/app/(authenticated)/cron/page.tsx`：HeroUI v3 柔和卡片/列表、状态芯片、Switch 启停、立即试跑 + Toast 反馈
- [x] 新建 / 编辑 / 执行历史弹窗完整可用；完整保留 `/api/cron-engine/status`、`/tasks`（GET/POST）、`/tasks/:id`（GET/PUT/DELETE）、`/toggle`、`/run` 交互与字段

### 2.5 实时日志（`/logs`）
- [x] 重构 `src/app/(authenticated)/logs/page.tsx`、`src/components/log-viewer.tsx`、`src/components/log-exporter.tsx`：对接既有 `/api/logs` 与 `/api/events` SSE 实时流
- [x] 柔和胶囊级别筛选、搜索、自动滚动、清空视图、导出（`/api/logs/export`），暗色模式高对比可读

### 2.6 通道与系统设置（`/settings`）
- [x] 重构 `src/app/(authenticated)/settings/page.tsx`：分区卡片布局（消息通道 / 语音回复 / AI / 命令 / 好友请求 / 认证 / 日志）
- [x] 官方 QQ 通道脱敏密码框与掩码防误覆盖提示（留空或保持掩码不覆盖真实 `qqbot.clientSecret`）
- [x] 未开启切换器时折叠/隐藏旧 NapCat WS 区域；保存 / 重置 / 切换 / 重启反馈 Toast；保留 `/api/config`、`/api/config/reset`、`/api/channel`、`/api/system/restart`、`/api/ws` 既有交互

### 2.7 前端单元测试与构建验收
- [x] 抽取并测试纯逻辑：导航可见性与通道状态映射（`src/lib/ui/channel.ts`）、主题选择（`src/lib/ui/theme.ts`）、日志级别过滤/格式化（`src/lib/ui/logs.ts`）、Cron 格式化与状态映射（`src/lib/ui/cron.ts`）、配置脱敏判定与保存负载（`src/lib/ui/config.ts`）
- [x] 运行 `bun run test` 全部通过（记录文件数 / 用例数）
- [x] 运行 `bunx tsc --noEmit` 通过（退出码 0）
- [x] 运行 `bun run build` 生产构建通过（退出码 0）

**阶段一实测记录（2026-12-26）**

- **实际安装版本**：`@heroui/react@3.2.9`、`@heroui/styles@3.2.9`、`next-themes@0.4.6`（已写入 `package.json` / `bun.lock`）；运行环境实测 Next.js 15.5.19、React 19.2.7、Tailwind CSS 4.3.1、`lucide-react@0.460.0`。写组件前已逐项核对 `node_modules/@heroui/react/dist/index.d.ts` 与 `Button` / `Card` / `Chip` / `Input` / `TextArea` / `Switch` / `Modal` / `Alert` / `Toast` / `Skeleton` / `Spinner` / `Checkbox` 的真实导出与 compound component `.d.ts`。
- **`bun run test`** → 退出码 0：`Test Files 55 passed (55)`、`Tests 773 passed (773)`；其中原有基线 50 文件 / 711 条全部通过，本次新增 5 个纯逻辑测试文件 / 62 条用例全部通过（`channel.test.ts` 12、`theme.test.ts` 4、`logs.test.ts` 10、`cron.test.ts` 22、`config.test.ts` 14）。
- **`bunx tsc --noEmit`** → 退出码 0，无类型错误（零输出）。
- **`bun run build`** → 退出码 0：Next.js 15.5.19 `✓ Compiled successfully`，`Linting and checking validity of types` 通过，`✓ Generating static pages (26/26)`，29 条路由（6 个页面 + 根路由 + not-found + 21 个 API 路由）全部编译完成，零 lint warning / build error。
- **红线自查**：未读取或打印 `data/config.json` 或任何密钥凭据；未改动后端 `/api/*` 业务逻辑；未启动 8090 服务、未执行 ego-browser 阶段二 E2E；未执行 `git commit` / `git push` / `git merge`。

## 三、阶段二全链路页面与交互验收（负责：`claude` + `ego-browser`）
- [x] **E2E-1** 服务启动与登录页 HeroUI v3 渲染及登录跳转
- [x] **E2E-2** 导航栏验证（官方在线状态芯片、`switcherEnabled=false` 时「联系人」菜单隐藏、直访 `/contacts` 显示友好提示）
- [x] **E2E-3** 浅色 / 暗色主题切换全页面视觉与无闪烁验证
- [x] **E2E-4** 核心 4 页（`/dashboard`、`/cron`、`/logs`、`/settings`）真实交互、数据加载、配置脱敏保存与零 Console/Page Error 截图留证

**阶段二实测记录（2026-12-26，验收结论：4/4 PASS）**

- **测试环境**：独立端口 `8091` 启动已构建生产服务（`next start -p 8091`，Next.js 15.5.19，约 389ms 就绪）；基于 `data/config.template.json` 生成临时 `data/config.json`（`channel.active="qqbot"`、`switcherEnabled=false`、`qqbot.appId="e2e-dummy-appid"`、`qqbot.clientSecret="e2e-dummy-secret-value"`、`auth.token="e2e-test-token-2026"`）；测试前对既有 `data/` 运行产物原样备份（未读取内容），测试结束后清理临时产物并还原备份；未读取任何真实凭据。
- **E2E-1 PASS**：`GET /` 返回 `307 → /login?from=%2F`；`ego-browser` 打开 `/login` 后 HeroUI v3 柔和渐变登录卡片、图标、密码框与「登录控制台」按钮完整渲染（`html.light`，背景 `oklch(0.9702 0 0)` / 文字 `oklch(0.2103 ...)` 对比清晰）；输入测试 token 登录成功跳转 `/dashboard`；全流程零报错。截图：`heroui-e2e-login.png`。
- **E2E-2 PASS**：`/dashboard` 顶栏胶囊导航仅显示「运行概览 / 实时日志 / 定时任务 / 系统设置」，`switcherEnabled=false` 时无「联系人」入口；官方通道状态芯片渲染为「QQ 官方 · 连接异常」（dummy 凭证被 QQ 服务端拒绝，`title` 为「QQ 官方机器人连接异常，请检查凭证与网络」，符合预期）；「浅色 / 暗色 / 跟随系统」主题切换按钮齐全；直访 `/contacts` 返回 HTTP 200，顶部展示 `alert--warning` 友好提示「当前处于 QQ 官方机器人单聊模式…联系人 / 群管理为旧 NapCat 通道功能…」，无 500、白屏或控制台报错。
- **E2E-3 PASS**：点击「浅色」→ `html.class="light"`、`colorScheme=light`、`localStorage.theme=light`，背景/文字/卡片可读性清晰，截图 `heroui-e2e-dashboard-light.png`；点击「暗色」→ `html.class="dark"`、`colorScheme=dark`，背景 `oklch(0.12 0.005 285.823)`、前景 `oklch(0.9911 0 0)`，扫描无浅色大块白块，截图 `heroui-e2e-dashboard-dark.png`；刷新后 DOMContentLoaded 阶段即保持 `html.class="dark"`（`next-themes` 内联脚本生效，无闪白），持久化生效；切换与刷新零报错。
- **E2E-4 PASS**：
  - `/dashboard`：Hero 状态卡、健康快照（4 卡片）、模块能力（3 卡片）渲染正常；点击「刷新状态」完成且无报错；非 `napcat` 模式下未出现「NapCat 连接面板 / NapCat 兼容接入通道 / 登录信息 / 版本信息 / 连接状态 / 运行状态」等旧 NapCat 专属信息；`/api/channel` 返回 `active=qqbot`、`qqbotStatus=error`（dummy 凭证预期）。
  - `/cron`：`/api/cron-engine/status` 与 `/api/cron-engine/tasks` 均 HTTP 200；「新建任务」弹窗表单（名称/调度规则/提示词/截止时间/静默模式）渲染正常；创建临时任务 `E2E-临时验收任务-20261226`（`every 5m`）成功，列表出现且 Toast「任务创建成功」；Switch 原生点击可双向启停（`已启用 ↔ 已暂停`，`POST /api/cron-engine/tasks/:id/toggle` 200，Toast 同步）；删除时 `window.confirm` 确认框正常弹出并确认，列表恢复 0 个任务、`/api/cron-engine/tasks` 返回空数组。
  - `/logs`：级别筛选胶囊（全部/请求/事件/系统/AI/工具）、搜索框、自动滚动 Switch、清空视图、导出日志按钮均正常渲染；筛选/搜索生效（显示「当前筛选自 N 条」）；自动滚动 Switch 原生点击可开/关；清空视图出现 Toast「已清空当前日志视图」并归零列表；导出面板（数据源/日志类型/日期范围/格式）正常展开；`/api/logs` 返回 HTTP 200，SSE 实时流持续追加日志；无报错。
  - `/settings`：官方 QQ 通道区域 `ClientSecret` 在页面 DOM 与 `GET /api/config` 中均仅展示掩码 `••••••••`，页面 HTML 与响应原文均不含 `e2e-dummy-secret-value` 明文；展示「已脱敏显示…不会覆盖服务端真实密钥」提示；`switcherEnabled=false` 时无 `#cfg-ws-url` / `#cfg-ws-token` 控件，展示「通道切换器未开启…旧 NapCat WebSocket 区域已折叠隐藏」；修改 `log.maxEntries` 5000→4321 并点击「保存配置」，出现 Toast「配置已保存 / Config updated, hot-reload triggered」，`/api/config` 返回 `maxEntries=4321` 且 `clientSecret` 仍为 `••••••••`，磁盘 `data/config.json` 中 `qqbot.clientSecret` 仍保持 `e2e-dummy-secret-value` 未被掩码覆盖；截图 `heroui-e2e-settings.png`（深色主题 + 保存成功 Toast）。
- **零报错汇总**：全流程（登录页 + 5 个页面交互 + 最终逐页巡检）通过 CDP 采集 `Runtime.exceptionThrown`、`Runtime.consoleAPICalled(error)`、`Log.entryAdded(error/warning)`、`Network.responseReceived(HTTP>=400)` 均为 **0 条**；页面无 `Application error` / Hydration 错误。服务端日志仅 3 条预期内的 `QQBot:e2e-dummy-appid [AUTH] appid invalid` 重试记录（dummy 凭证，无真实连接）。
- **清理核实**：4 张截图已生成于 `/Users/makabaka/Library/Application Support/orca/chat-scratch/62704caab2162e4d9e6613fd8732e157/`（`heroui-e2e-login.png`、`heroui-e2e-dashboard-light.png`、`heroui-e2e-dashboard-dark.png`、`heroui-e2e-settings.png`）；ego-browser 任务空间 `heroui-e2e-stage2` 已 `finish({ keep: [] })` 关闭；8091 服务已停止且端口空闲（未触碰 8090）；本次临时 `data/config.json` / `napcat.db*` / `data/logs` 已清理，测试前既有 `data/` 产物已原样还原；`/tmp` 临时文件已删除；`git status --short` 与测试前一致，未修改任何业务代码或配置文件。

## 四、验收汇总与待合并 `main`
- [x] 2026-12-26 经老大 8091 实机预览验收通过并确认合入本地 main（暂不 push）
