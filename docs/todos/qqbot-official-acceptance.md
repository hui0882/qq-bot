# 项目级 TODO：qqbot 官方 QQ 机器人通道配置、单测补齐与全链路自动化验收

- **目标分支**：`feat/qqbot-official`（待验收通过并经老大最终确认后合入 `main`）
- **关联决策（2026-12-26 老大拍板）**：
  1. 允许停掉本机全部 7 个残留 `steward serve` 进程，释放 QQ 机器人连接；
  2. 本次代码修改范围：补齐官方通道核心单测 + 修复 `GET /api/config` 的 `qqbot.clientSecret` 脱敏（旧 NapCat 脚本暂不管）；
  3. 本轮全链路验收先覆盖**自动化实测**（真实建连、管理 API、脱敏、定时推送与核心链路），真机手机 QQ 私聊实测列为后续补测项。

---

## 一、方案定稿与前置依赖
- [x] 只读摸底 `steward` 默认凭据路径与进程占用状态（确认存在非空 QQ 凭据与 7 个残留进程）
- [x] 只读摸底 `qqbot` `feat/qqbot-official` 配置字段、单测缺口与全链路约束
- [x] 老大拍板定稿范围与执行策略（2026-12-26）

## 二、阶段一：环境准备、脱敏修复与单测补齐（负责：`codex · deepseek-v4.1-flash`）

### 2.1 前置环境与静默配置
- [x] 停掉本机全部残留的 `dist/bin/steward.js serve` 进程并核实无残留连接占用 QQ 机器人
- [x] 基于 `data/config.template.json` 生成被 `.gitignore` 保护的 `data/config.json`，通过脚本静默读取 `~/.steward/credentials.json` 的 `QQBOT_APP_ID` 与 `QQBOT_APP_SECRET` 写入 `qqbot.appId` / `qqbot.clientSecret`，确认 `channel.active = "qqbot"`（全程零明文输出，确认 `git status` 不会跟踪 `data/config.json`）

### 2.2 代码修复（仅限已拍板范围）
- [x] 修复 `GET /api/config`（及 `configManager.getMaskedConfig()` 等配置脱敏路径），确保 `qqbot.clientSecret` 返回脱敏掩码而非明文；同时保证 `POST /api/config` 收到脱敏占位符时不覆盖已保存的真实 `clientSecret`（且 `POST /api/config` 提交新明文值时可正常更新）

### 2.3 官方通道核心模块单元测试补齐
- [x] 补齐 `QQBotClient` 单元测试（配置校验、启动/停止生命周期、`sendText`/`sendVoice`、同 `msg_id` 连续被动回复的 `msg_seq` 递增逻辑及异常路径）
- [x] 补齐 `ChannelManager` 单元测试（按配置启动 `qqbot` / `napcat`、配置热更新重载、切换策略拦截）
- [x] 补齐 `channel/sender` 与 `voice-reply` 官方通道分支单元测试（私聊文本/语音发送分发、未配置或失败降级处理）
- [x] 补齐 `/api/channel` 与 `/api/config` 路由单元测试（鉴权、状态查询、通道切换权限限制、`GET /api/config` 对 `qqbot.clientSecret` 脱敏及 `POST /api/config` 掩码保底不覆盖）

### 2.4 开发侧单测与构建验收（由 `codex` 在本会话完成并填写真实命令与结果摘要）
- [x] 运行全量单元测试 `bun run test` 全部通过（记录命令与测试文件数/用例数）
- [x] 运行类型检查 `bunx tsc --noEmit` 通过（记录命令与结果）
- [x] 运行生产构建 `bun run build` 通过（记录命令与结果）

**2.4 实测记录（2026-12-26）**
- `bun run test` → `Test Files 50 passed (50)`，`Tests 711 passed (711)`；本次新增 7 个测试文件、89 条用例（`QQBotClient` 19、`ChannelManager` 14、`channel/sender` 14、`voice-reply` 14、`ConfigManager` 脱敏 4、`/api/config` 路由 16、`/api/channel` 路由 8），全部离线 mock，不读写真实 `data/config.json` 或 `~/.steward/credentials.json`。
- `bunx tsc --noEmit` → 退出码 0，无类型错误。
- `bun run build` → 退出码 0，Next.js 15.5.19 `Compiled successfully`，26/26 静态页面生成成功（仅保留项目原有 `contacts` / `dashboard` 的 `useEffect` 依赖 lint warning）。
- 前置环境核实：已停止 7 个残留 `dist/bin/steward.js serve` 进程，`pgrep -fl 'steward.js serve'` 输出为空；`data/config.json` 已按模板静默生成（`qqbot.appId` / `qqbot.clientSecret` 非空、`channel.active="qqbot"`、`channel.switcherEnabled=false`，权限 600），`git check-ignore` 命中 `.gitignore:90`，未被 git 跟踪。

## 三、阶段二：全链路自动化测试（负责：`claude`，跳过已勾选通过的单元测试）
> **不重复单测铁律**：凡第二节已勾选通过的单元测试、类型检查与构建，本阶段一律不再重复跑。
> **执行结论（2026-12-26）**：E2E-1 ~ E2E-5 全部实测 **PASS**。E2E-5 先验证未启 AI 时的预期拦截，随后经协调者批准采用本地 mock OpenAI 兼容服务走完 `cron → executor → channel/sender → QQ 官方主动私聊发送` 全链路；全程未修改任何仓库代码，测试后已清理临时任务/进程/文件并还原 `data/config.json`。

- [x] **E2E-1 服务启动与官方 QQ 机器人真实建连（PASS）**：启动前确认 8090 空闲且无残留 `steward serve` 进程；`bun run start` 启动成功（Next.js 15.5.19，Ready in 306ms，node 进程监听 `*:8090`）。启动日志显示 QQ SDK `[AUTH] 访问令牌已设置` 与 `[WebSocketReceiver]` 收到欢迎消息（建连成功）；`GET /api/channel` 返回 `qqbotStatus:"connected"`、`qqbotConfigured:true`、`active:"qqbot"`、`napcatStatus:"disconnected"`；全过程无鉴权报错、无互踢/断连日志。
- [x] **E2E-2 登录鉴权与通道管理 API 链路（PASS）**：不带 Cookie 访问 `GET /api/channel`、`GET /api/config` 均返回 `307` 重定向至 `/login?from=...`；静默读取 `data/config.json` 的 `auth.token` 调用 `POST /api/auth` 返回 `200 {"success":true}` 并保存 Cookie（未输出 token/Cookie）；带 Cookie `GET /api/channel` 返回 `200`：`active:"qqbot"`、`configured:"qqbot"`、`switcherEnabled:false`、`qqbotStatus:"connected"`；带 Cookie `POST /api/channel` 提交 `{"channel":"napcat"}` 返回 `403`（`NapCat 通道切换未启用（需在配置文件中将 channel.switcherEnabled 设为 true）`），随后再次查询 `GET /api/channel` 仍为 `connected`。
- [x] **E2E-3 配置接口脱敏与持久化链路（PASS）**：带 Cookie `GET /api/config` 返回 `200`，`qqbot.clientSecret` 为圆点掩码且与真实值不同（脚本仅输出布尔结论，未打印明文）；提交包含原掩码 `clientSecret` 与 `log.maxEntries: 5000→5001` 的 `POST /api/config` 返回 `200 {"success":true}`；核实磁盘 `data/config.json`：真实 `clientSecret` 与 `appId` 保持不变、`log.maxEntries` 更新为 5001、通道保持 `connected`；随后以 `POST /api/config` 恢复 `log.maxEntries=5000` 并再次核实磁盘真实密钥仍未受损。（观察：`auth.token` 不在本轮约定脱敏范围，`GET /api/config` 仍按既有行为返回。）
- [x] **E2E-4 日志与看板/管理接口联动（PASS）**：带 Cookie `GET /api/logs?limit=200` 返回 `200`（`success:true`，含 `QQBot: 已启动连接`、`CronEngine: started` 等启动/建连日志），响应及磁盘 `data/logs/2026-12-26.jsonl` 均不含 `clientSecret` 明文；带 Cookie `GET /api/events` 返回 `200 text/event-stream`，首个事件为 `connection_status`（含 `status`/`connectedAt`/`reconnectCount`），2 秒后主动断开；页面 `/login` 返回 200，`/dashboard` 未鉴权 307→`/login`、带 Cookie 200，`/logs` 带 Cookie 200；受保护只读接口 `/api/users`、`/api/user-configs`、`/api/friend-requests` 均返回 200（`/api/ws` GET 返回 405，该接口仅支持 POST，符合预期）；全程无 500 报错。（观察项：`QQBot: 已启动连接` 系统日志条目 `data` 中含 `appId` 字段，值未记录，非本次硬性拦截项。）
- [x] **E2E-5 定时任务引擎与官方主动推送链路（PASS）**：`GET /api/cron-engine/status` 返回 `200`（`running:true`、`buffered:0`、`totalTasks:0`、`enabledTasks:0`），`GET /api/cron-engine/tasks` 返回 `200` 空列表。**未启 AI 时预期拦截**：创建临时私聊任务（接收方 `userId` 静默读取 `QQBOT_OWNER_OPEN_ID`，`prompt` 为 `[qqbot-e2e] 官方通道主动推送自动化验收测试`，`schedule="at 23:59"`）并 `POST /api/cron-engine/tasks/:id/run`，返回 `200`、`data.status:"failed"`、`error:"AI 未启用，请在配置中启用 AI"`（duration 7ms），日志记录 `CronEngine.Executor: failed` / `cron.execution_failed`，未进入通道发送环节，符合预期。**本地 mock AI 验证真实发送链路（经协调者批准方案 B，不改仓库代码）**：本地启动 mock OpenAI 兼容服务（`127.0.0.1:18099`），通过 `POST /api/config` 临时启用 `ai.enabled=true` 并指向该 mock；创建同内容临时任务并手动触发，返回 `200`、`data.status:"success"`、`data.result:"[qqbot-e2e] 官方通道主动推送自动化验收测试"`（duration 425ms），mock 服务收到 1 次请求；任务详情显示 2 条执行记录（1 条 `pending` 计划 23:59 + 1 条 `success` 手动执行），`lastRunStatus:"success"`、`runCount:1`；日志记录 `CronEngine.Executor: start/success`、`cron.execution_success`；通道状态保持 `connected`，服务端日志无 `QQBot: 发送文本失败` 或 SDK 错误/WARN。QQ SDK 响应拦截器会对官方非 2xx/错误码抛错并使任务失败，本次未触发任何错误码，判定 QQ 官方 `/v2/users/{openid}/messages` 返回 2xx 接收（SDK 未输出原始响应体，未出现官方错误码）。**清理**：临时任务已删除，`cron_tasks`/`task_executions`/`cron_logs` 计数均为 0；`data/config.json` 已按 E2E-5 测试前备份逐字节还原（`clientSecret` 与 `appId` 未受损、`ai.enabled:false`、无 mock 地址残留；注：E2E-3 的 `POST /api/config` 曾由配置管理器规范化写入默认 `ai`/`school` 配置块，值均为默认关闭/空值）；mock 服务与 8090 服务均已停止，`8090`/`18099` 端口已释放，`/tmp` 临时文件（Cookie/日志/mock/备份）已全部删除。

## 四、后续预留项（不阻塞本轮合入验收）
- [ ] 真机手机 QQ 私聊端到端实测（由老大后续配合发私聊消息验证：普通私聊回复、`/help` 与 `/cron` 等原有命令、连续回复 `msg_seq` 递增）

## 五、验收汇总与合并 `main`
- [x] 研发秘书核验项目级 TODO 与两层测试实测证据，向老大统一汇报（2026-12-26）
- [x] 获老大最终确认后，将 `feat/qqbot-official` 合入 `main` 并清理临时状态（2026-12-26 经老大确认合入本地 main（暂不 push））
