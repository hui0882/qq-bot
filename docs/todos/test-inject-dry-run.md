# 测试注入与出站 dry-run 修复

- 分支：`hui0882/feat-test-inject-dry-run`
- 基线：本地 `main`，`962ac80e5d19dcd4ef6a0b3070da0e535e58a409`
- 阶段一执行者：codex（独立工作树）
- 阶段二执行者：claude（本阶段仅预留清单，全部不勾选）

## 一、阶段一：实现与离线验证（codex）

### 1. 基线与安全边界

- [x] 开始开发前确认工作区干净，并 `git reset --hard refs/heads/main` 对齐本地最新 `main`（`962ac80`）。
- [x] 所有新增/更新单测均为离线测试：mock 发送器、mock QQBot/NapCat 客户端、不读取真实 `data/config.json`/`.env`、不连接真实 QQ 通道、不执行带真实 openid 的脚本发送。
- [x] 未执行 `git commit`、`git push`、`git merge`；未在本工作树启动 8090/8091/8092 常驻服务。

### 2. 统一出站 dry-run 与投递追踪

- [x] 新增 `src/lib/channel/outbound-context.ts`：基于 `AsyncLocalStorage` 维护请求级 `dryRun`、`deliveries`、`bypassCooldown`。
- [x] `isOutboundDryRunActive()` 支持请求级 `dryRun:true` 与全局 `NAPCAT_OUTBOUND_DRY_RUN=1/true`（大小写不敏感、允许首尾空白）。
- [x] `src/lib/channel/types.ts`：`SendOptions` 增加 `transcript`，`SendResult`/`SendOutcome` 增加 `dryRun`。
- [x] `src/lib/channel/sender.ts`：`sendText`/`sendVoice` 在参数校验后、任何通道连接/SDK 调用/语音文件读取前拦截 dry-run；返回 `{ ok:true, dryRun:true }`。
- [x] dry-run 通过新增 `logger.logDryRunOutbound` 写结构化 `system/outgoing/dry_run` 日志，包含 `channel`、`scene`、`userId/groupId`、`contentType`、完整 `text` 或 `transcript`、`audioPath`、`replyToMessageId`、`simulated:true`、`dryRun:true`；经 `logger.add` 正常落盘 JSONL、可被 `/api/logs` 查询并通过 SSE 实时推送。
- [x] 非 dry-run 路径将真实发送结果（`ok`、`error`、目标、内容、`dryRun:false`、时间戳）写入当前请求的 `deliveries`。
- [x] `src/lib/voice-reply.ts` 与 `src/lib/cron/engine/executor.ts` 调用 `sendVoice` 时透传完整语音正文 `transcript`。
- [x] `src/lib/friend-request.ts` 好友欢迎语统一改走 `sendText`，dry-run 下不触达 NapCat、不写会话记忆副作用。
- [x] `src/app/api/ws/route.ts` 对 `action === 'send_msg'` 在 dry-run 下直接记录模拟日志并返回模拟成功。
- [x] `src/lib/napcat-ws.ts` 的 `sendAction('send_msg', ...)` 增加最顶层防御性 dry-run 兜底，返回模拟成功，绝不调用底层 WebSocket `send`。

### 3. `/api/test/inject` 与鉴权

- [x] `src/middleware.ts` 保持 `PUBLIC_PATHS` 包含 `/api/test`，Bearer 脚本不被 Cookie 中间件 307 重定向。
- [x] `GET` 与 `POST` 均强制校验 `Authorization: Bearer <config.auth.token>`；缺失/错误返回 `401`。
- [x] `GET` 返回 `activeChannel`、`qqbotStatus`、`qqbotConfigured`、`napcatStatus`、`dryRunGlobal`、`ready` 与兼容字段 `wsStatus`（当前有效通道状态）。
- [x] `POST` 校验必填非空 `text`、可选 `channel`/`scene`/`dryRun`/`bypassCooldown`；`qqbot` 必须提供安全字符串 `openid`（或字符串 `userId`），不再回退 `999999`，缺失返回 `400` 并提示 `--openid`；`napcat` 保持数字 `userId`/`selfId` 兼容。
- [x] `messageId` 仅在显式传入时写入模拟事件；默认省略，使官方通道走主动推送分支，不伪造随机 `message_id`。
- [x] 构造 `qqbot` 归一化事件与 OneBot 11 `napcat` 事件，并在 `AsyncLocalStorage` 上下文中执行 `handleIncomingMessage`（命令/AI/长记忆/定时任务链路）。
- [x] 返回 `{ success, mode, channel, target, handled, deliveries, error }`；处理抛错或全部投递失败返回 `success:false` 与 HTTP `502`；无出站时如实返回 `deliveries:[]` 与说明。
- [x] 测试注入上下文默认 `bypassCooldown:true`，仅绕过 `voice-reply.ts` 的 3 秒同用户防抖；真实 QQ 入站无上下文，防抖不受影响。

### 4. `scripts/send-test-message.sh` 升级

- [x] 支持 `-c/--check`、`--channel`、`--openid`/`-u`、`--message-id`、`--dry-run`、`-s`、`-v`、`-h`。
- [x] `--check` 使用 Bearer 请求 `GET /api/test/inject`，按 `activeChannel`/`ready` 判断就绪，不再写死 NapCat `wsStatus=connected`。
- [x] `qqbot` 未提供 openid 时回退 `QQBOT_TEST_OPENID`，仍缺失则给出 `--openid` 用法并退出非 0；不再硬塞 `999999`。
- [x] `--dry-run` 不要求通道已连接，只要服务与鉴权 HTTP 可达即可执行。
- [x] 使用 `jq -n --arg/--argjson` 生成 JSON 请求体，安全处理引号/换行/特殊字符。
- [x] 根据 HTTP 状态、`success` 与 `deliveries[].ok` 决定退出码；中文输出 `DRY-RUN 仅记日志` / `LIVE 真实发送` 与每条投递摘要；`-v` 打印响应 JSON 且不打印 `auth.token`。
- [x] 保持可执行权限。

### 5. 离线单测

- [x] `src/lib/channel/__tests__/dry-run.test.ts`：全局/请求级 dry-run、文本与语音 `transcript`、不调用底层发送器、结构化日志、并发请求隔离、`friend-request` 欢迎语、`napcat-ws.sendAction` 与 `/api/ws send_msg` 兜底。
- [x] `src/app/api/test/inject/__tests__/route.test.ts`：GET/POST Bearer 鉴权、GET 通道状态、qqbot 缺 openid 400、默认无 `message_id`、显式 `messageId`、mock AI 回复 dry-run deliveries、NapCat 兼容、真实发送失败 502、连续两次注入不被冷却吞掉。
- [x] `src/__tests__/middleware.test.ts`：断言 `/api/test/inject` 无 Cookie 不被 307 重定向。
- [x] `src/lib/__tests__/logger.test.ts`：断言 `logDryRunOutbound` 写入结构化日志并触发实时监听器。
- [x] `src/lib/__tests__/voice-reply.test.ts`：更新语音 `transcript` 断言，并覆盖 `bypassCooldown` 连续注入场景。

### 6. 实测证据

- [x] `bash -n scripts/send-test-message.sh`：PASS（退出码 0，权限 `-rwxr-xr-x`）。
- [x] `bun run test`：PASS（75 个测试文件、944 个用例全部通过，退出码 0）。
- [x] `bunx tsc --noEmit`：PASS（退出码 0，无类型错误）。
- [x] `bun run build`：PASS（退出码 0；`/api/test/inject`、`/api/ws` 与 Middleware 均完成构建，`.next` 已保留供阶段二复用）。
- [x] 清理验证：构建/测试生成的临时 `data/config.json`、`data/napcat.db`、`data/logs/*.jsonl` 已移除，`data/` 仅保留原始 `config.template.json`；`.next` 保留。

### 7. D1 修复记录（默认 macOS bash 3.2 + UTF-8，本轮）

- [x] 根因：macOS `/bin/bash` 3.2 在 UTF-8 locale 下会将紧邻 `$var` 的全角中文标点首字节（如 `（`、`）`）误判为变量名的一部分，触发 `set -u` 的 `unbound variable`。
- [x] 修复：全面审计 `scripts/send-test-message.sh`，将全部 shell 变量/位置参数展开统一改为 `${var}` 形式（含 `qqbot_status`、`qqbot_configured`、`channel`、`target_desc`、`HTTP_STATUS`、`1`-`8`、`#` 等）；jq 程序内部 `$text`/`$channel` 等 jq 变量保持原样（非 shell 展开）。脚本末尾改用 `if [[ ${#} -gt 0 ]]; then main "${@}"; else main; fi`，兼顾花括号规范与 bash 3.2 无参时不触发 `${@}` unbound。
- [x] 验证（显式 `env -u LC_ALL LANG=C.UTF-8 /bin/bash`）：
  - `bash -n scripts/send-test-message.sh`：PASS（exit 0）。
  - `env -u LC_ALL LANG=C.UTF-8 /bin/bash -n scripts/send-test-message.sh`：PASS（exit 0）。
  - `env -u LC_ALL LANG=C.UTF-8 /bin/bash scripts/send-test-message.sh -h`：exit 0，输出正常帮助，无 `unbound variable`。
  - 缺消息内容：exit 1，输出 `✗ 请提供消息内容`，无 `unbound variable`。
  - 缺选项参数 `--channel`：exit 1，输出 `✗ 选项 --channel 需要一个参数`，无 `unbound variable`。
  - 离线函数级复现（不连接网络/真实通道）：在 `/bin/bash 3.2.57 + LANG=C.UTF-8` 下调用 `check_server` 与 `send_message`，成功输出 `qqbot 状态: error（已配置: true）`、`注入通道: qqbot（官方 qqbot 目标）`、`消息注入完成（HTTP 200）`，无 `unbound variable`。
- [x] 权限保持 `-rwxr-xr-x`；未修改 TypeScript/JS 业务代码，未重跑 `bun run build`，`.next` 保持阶段二复用产物；未执行 `git commit`/`git push`/`git merge`。

## 二、阶段二：全链路验收（claude）

> 阶段二在隔离 `/tmp/test-inject-e2e` 工作目录 + 独立端口 8092 / mock OpenAI 18192 执行，复用阶段一 `.next` 构建，未读取任何真实配置/密钥，未触碰 8090，未向真实 QQ 发送消息。
> **✅ D1 已修复并复测通过（2026-12-28）：阶段一 codex 已将 `scripts/send-test-message.sh` 所有 shell 变量展开统一为 `${var}`；阶段二已使用默认 macOS `/bin/bash`（`env -u LC_ALL LANG=C.UTF-8 /bin/bash`）完成针对性复测，详见文末「D1 复测记录（2026-12-28，默认 macOS /bin/bash）」。**

- [x] 启动最新 `.next` 生产构建与所需服务端口，确认使用本阶段一的构建产物，且日志中不泄露密钥。（隔离目录符号链接 `.next`/`node_modules`/`package.json`/`next.config.ts`；`next start -p 8092` 首次 Ready in 240ms，全局 dry-run 重启 Ready in 224ms；dummy `auth.token`/`clientSecret` 在脚本输出、服务日志、`data/logs` 全量扫描 0 命中。）
- [x] `scripts/send-test-message.sh -c` 按当前有效通道验证 `activeChannel`、`qqbotStatus`、`napcatStatus`、`dryRunGlobal`、`ready`。（D1 修复后默认 `/bin/bash` 实测通过：无 `unbound variable`，正常输出 `activeChannel=qqbot`、`qqbotStatus=error（已配置: true）`、`napcatStatus=disconnected`、`dryRunGlobal=false`、`ready=false`，`GET /api/test/inject` 字段完整；因 dummy 凭据未真实建连 `ready=false`，`-c` 按设计退出 1；输出中无 token 明文。）
- [x] 官方 `qqbot` 请求级 dry-run：使用专用测试 openid 执行脚本 `--dry-run`，确认 QQ 账号未收到消息，`/api/logs` 与 SSE 均出现 `action:"dry_run"`、`simulated:true`、`dryRun:true` 及完整正文。（D1 修复后默认 `/bin/bash` 复测通过：连续两次发送退出码均为 0（63ms / 86ms，间隔 15ms）、无 L301/L348 `unbound variable`，`deliveries` 各 1 条且 `dryRun:true`、`ok:true`、无 `replyToMessageId`；mock OpenAI 收到第 2 条特殊字符消息；隔离目录生成 `data/memories/e2e_qq_user_001/MEMORY.md`；JSONL 与脚本响应含完整正文；阶段二首轮已验证 `GET /api/logs?action=dry_run` 与 SSE 实时流同样捕获完整正文；未发起任何真实 QQ 外发。）
- [x] 全局 `NAPCAT_OUTBOUND_DRY_RUN=1`：不带 `--dry-run` 执行注入，确认所有出站（含 AI/命令、好友欢迎语、`/api/ws send_msg`、定时任务 v2）均只记日志、零真实发送。（D1 修复后默认 `/bin/bash` 复测通过：带 `NAPCAT_OUTBOUND_DRY_RUN=1` 重启 8092（Ready in 347ms），`GET` 返回 `dryRunGlobal:true`；不带 `--dry-run` 脚本退出 0、`mode:"dry-run"`、`deliveries[0].dryRun:true/ok:true`；首轮已验证 AI 非命令消息同样拦截并写 `dry_run` 日志、`/api/ws send_msg` 返回 `status:"ok", data:{dryRun:true,simulated:true}` 并落 `channel:"napcat"` dry-run 日志、reminder 定时任务手动执行 `status:"success"` 且 dry-run 日志含完整 prompt；好友欢迎语无 HTTP 触发入口，仅阶段一单测覆盖。）
- [ ] 官方主动推送分支：不传 `--message-id` 注入，返回 delivery 无 `replyToMessageId`，真实测试账号可收到官方主动推送消息。（待合入后由老大本人持真实 openid 手工体验（阶段二按安全红线未向真实 QQ 发消息）；本地 dry-run 已验证不传 `--message-id` 时 `deliveries[0]` 不含 `replyToMessageId` 字段。）
- [ ] 官方被动回复分支：传真实 `--message-id` 注入，返回 delivery 携带 `replyToMessageId`，同一 `message_id` 多次回复 `msg_seq` 递增。（待合入后由老大本人持真实 openid 手工体验（阶段二按安全红线未向真实 QQ 发消息）；本地 dry-run 已验证 `--message-id real_msg_123` 返回 `deliveries[0].replyToMessageId === "real_msg_123"`，`msg_seq` 递增由阶段一单测覆盖。）
- [ ] 真实 `LIVE` 投递：在测试账号收到回复后，确认响应 `success:true`、`deliveries[].ok:true`、`dryRun:false`；断连/失败场景返回 502 且脚本退出非 0。（失败语义已验收：非 dry-run 下 `POST /api/test/inject` 返回 HTTP 502、`success:false`、`error:"QQBot 未连接"`、`deliveries[0].ok:false`、`dryRun:false`、无 `replyToMessageId`；脚本同步输出 `LIVE 真实发送`/`FAILED: QQBot 未连接` 并以非 0 退出码退出；真实账号收消息待合入后由老大本人持真实配置手工体验。）
- [ ] AI、长记忆方案 A 与定时任务 v2 联调：确认 `sendText`/`sendVoice` 投递追踪贯穿真实回复链路，语音 dry-run 日志包含完整 `transcript` 与 `audioPath`。（文本链路已通过且 D1 修复后默认 `/bin/bash` 复测确认：mock OpenAI 收到消息并返回含引号/换行的回复、退出码 0，长记忆 `MEMORY.md` 生成，首轮已验证 reminder 定时任务 dry-run 写入完整正文；语音 TTS 关闭未做 E2E，`transcript`/`audioPath` 由阶段一单测覆盖。）
- [x] 旧 `napcat` 通道兼容：注入数字 `userId`/`selfId`，确认事件构造与回复链路正常。（隔离服务全局 dry-run 下 `POST /api/test/inject` `channel=napcat, userId=123456, selfId=654321` 返回 HTTP 200、`handled:true`、`deliveries[0].channel:"napcat"`、`userId:"123456"`、`dryRun:true`、`ok:true`，并落盘 `action:"dry_run"` 日志。）
- [x] 连续两次注入同一测试用户不被 3 秒冷却吞掉；真实线上同用户入站仍保持 3 秒防抖。（D1 修复后默认 `/bin/bash` 复测通过：两次相邻脚本注入间隔 15ms，均未被 3 秒冷却丢弃并各产生 1 条 dry-run 投递；真实线上入站无 outbound 上下文，防抖逻辑未改且由阶段一单测覆盖。）
- [x] 特殊字符/引号/换行消息经脚本 `jq -n` 注入不破坏 JSON。（D1 修复后默认 `/bin/bash` 复测通过：发送 `测试"双引号"与'单引号'\反斜杠\n以及长记忆联调`（含双引号、单引号、反斜杠与真实换行），退出码 0，mock OpenAI 收到的 user content 与原消息逐字节一致，`jq -n` 生成的请求体正常。）
- [x] 验收结束后恢复配置、清理临时数据库/日志/测试任务并记录阶段二证据。（已停止 8092 与 mock 18192，端口均空闲；`/tmp/test-inject-e2e` 已删除；测试定时任务已删除并 `GET` 返回 404、任务列表 `count:0`；8090 原常驻进程 PID 61020 仍正常监听未受影响；`git status --short` 除本文件外无新增改动；阶段一未重跑任何测试/类型检查/构建。）

## 阶段二实测记录（2026-12-28，独立 `claude` E2E）

### 环境与安全边界
- 隔离目录：`/tmp/test-inject-e2e`（符号链接阶段一 `.next`、`node_modules`、`package.json`、`next.config.ts`），`data/config.json` 为临时 dummy 配置（`auth.token=e2e-dummy-token-20261228`、dummy `qqbot.appId/clientSecret`、`channel.active=qqbot`、`channel.switcherEnabled=false`、`ai.enabled=true` 指向本地 mock `http://127.0.0.1:18192/v1`、`ai.model=mock-model`）。
- 未运行 `bun run test` / `vitest` / `tsc --noEmit` / `bun run build`；未修改任何源码、脚本或单测；未读取真实 `data/config.json`/`.env`/凭据；未触碰 8090（PID 61020）。
- `LC_ALL=C bash` 为首轮绕过 D1 的等价运行环境（仅影响 shell 多字节变量名解析，不改变脚本逻辑）；所有功能断言均在真实 8092 生产服务 + 真实脚本上完成。dummy QQBot 在新版 SDK 启动时仅发生一次鉴权失败（`appid invalid`），未建立连接、未发送任何 QQ 消息。（D1 已由阶段一 codex 修复，默认 `/bin/bash` 复测见文末。）

### 缺陷 D1（首轮阻塞默认 bash 验收，已修复并复测通过）
- 环境：macOS `/bin/bash` GNU bash 3.2.57(1)-release，`LANG=C.UTF-8`，`LC_ALL` 未设置。
- 复现 1：`SERVER_URL=http://127.0.0.1:8092 CONFIG_FILE=/tmp/test-inject-e2e/data/config.json bash scripts/send-test-message.sh -c`
  - 实际输出（退出码 1）：
    ```
    ℹ 服务可达: http://127.0.0.1:8092
    ℹ 当前有效通道: qqbot
    scripts/send-test-message.sh: line 176: qqbot_status�: unbound variable
    ```
- 复现 2：`SERVER_URL=http://127.0.0.1:8092 CONFIG_FILE=/tmp/test-inject-e2e/data/config.json bash scripts/send-test-message.sh --dry-run --openid e2e_qq_user_001 "/help"`
  - 实际输出（退出码 1，未发出 POST，服务端日志总数保持不变为 9）：
    ```
    ℹ 当前有效通道未连接；--dry-run 仅记日志，不要求通道就绪，继续执行
    scripts/send-test-message.sh: line 301: channel�: unbound variable
    ```
- 根因定位：bash 3.2 在 UTF-8 locale 下将紧邻 `$var` 的全角标点（如 `（`、`）`）首字节并入变量名；涉及脚本 L176、L301、L348（`$qqbot_status（`、`$qqbot_configured）`、`$channel（`、`$target_desc）`、`$HTTP_STATUS）`）。建议改为 `${var}` 花括号形式或拆分字符串；脚本未做任何改动，等待修复后以默认 `bash` 复验。（阶段一 codex 已修复为 `${var}`，复测结果见文末「D1 复测记录」。）

### 各 E2E 关键断言数据
- **E2E-1 鉴权与状态**：无 Authorization 与错误 Bearer 的 `GET/POST /api/test/inject` 均 HTTP 401（非 307）；正确 Bearer `GET` HTTP 200，字段齐全：`activeChannel=qqbot`、`qqbotStatus=error`、`qqbotConfigured=true`、`napcatStatus=disconnected`、`dryRunGlobal=false`、`ready=false`、`wsStatus=error`。`LC_ALL=C bash -c` 输出全部字段；dummy token/clientSecret 在脚本输出、服务日志、JSONL、SSE 中 0 明文命中。
- **E2E-2 请求级 dry-run + 冷却 + 特殊字符**：`LC_ALL=C` 下脚本连续两次注入（`/help` 与 `测试"双引号"与'单引号'\反斜杠<换行>以及长记忆联调`）：退出码均为 0、耗时为 58ms / 78ms、两次间隔 15ms；响应 `success:true, mode:"dry-run", handled:true`，每次 `deliveries.length=1` 且 `dryRun:true, ok:true`，无 `replyToMessageId`。mock OpenAI 收到第 2 条消息（含引号、反斜杠、换行，内容逐字节一致，模型 `mock-model`）；隔离目录生成 `data/memories/e2e_qq_user_001/MEMORY.md`（另有 `.sqlite-migration-v1.json`）；`data/logs/2026-12-28.jsonl`、`GET /api/logs?action=dry_run`、`GET /api/events?topics=logs` SSE 均捕获 `action:"dry_run"`、`simulated:true`、`dryRun:true`、`channel:"qqbot"`、`contentType:"text"`、`userId:"e2e_qq_user_001"` 与完整 AI 回复正文 `mock回复：测试"双引号"与'单引号'\n以及长记忆联调`；服务端无任何真实外发日志。
- **参数分支**：默认 bash 不传 `--openid` 退出 1 并提示 `qqbot 通道必须提供 --openid <id>（或设置 QQBOT_TEST_OPENID）`；直接 `POST` 缺 openid 返回 HTTP 400 同文案。显式 `--message-id real_msg_123 --dry-run`（LC_ALL=C）返回 `deliveries[0].replyToMessageId="real_msg_123"`；不传时 JSON 中无该字段。
- **E2E-3 非 dry-run 失败语义**：不传 `--dry-run` 执行脚本（LC_ALL=C）退出码 1，响应 HTTP 502、`success:false`、`mode:"live"`、`error:"QQBot 未连接"`、`deliveries[0]={ok:false,dryRun:false,error:"QQBot 未连接",无 replyToMessageId}`；直接 `POST dryRun:false` 同样 HTTP 502 / `success:false`；未伪造 `message_id` 或 `success:true`。
- **E2E-4 全局 dry-run**：带 `NAPCAT_OUTBOUND_DRY_RUN=1` 重启 8092（Ready in 224ms），`GET` 返回 `dryRunGlobal:true`；不带 `--dry-run` 的 `/help` 注入退出 0、`mode:"dry-run"`、`deliveries[0].dryRun:true/ok:true`；非命令 AI 消息也被拦截并写完整 `dry_run` 日志；`POST /api/ws` `send_msg` 返回 HTTP 200 `{status:"ok",retcode:0,data:{dryRun:true,simulated:true}}` 并写 `channel:"napcat"` dry-run 日志；创建 reminder 任务（`every 10m`）并 `POST /api/cron-engine/tasks/:id/run` 返回 `status:"success"`、`mode:"reminder"`，dry-run 日志含完整 prompt `全局 dry-run 定时提醒正文`；测试任务已 `DELETE`（`GET` 返回 404，任务列表 `count:0`）。
- **NapCat 兼容**：`POST /api/test/inject` `channel=napcat, userId=123456, selfId=654321` 在全局 dry-run 下 HTTP 200、`handled:true`、`deliveries[0].channel:"napcat"`、`userId:"123456"`、`dryRun:true/ok:true`，日志落盘。

### 清理核实
- 临时进程 8092（PID 64709/65301）、mock OpenAI 18192（PID 64695）、SSE curl 均已停止；`lsof -nP -iTCP:8092/18192` 均无监听。
- `/tmp/test-inject-e2e` 及所有 `/tmp/test-inject-e2e-*` 临时文件已删除。
- 8090 原常驻服务 PID 61020 仍正常监听（未受影响）。
- `git status --short` 与阶段二开始时一致，除本文件 `docs/todos/test-inject-dry-run.md` 外无任何新增/修改文件。

## D1 复测记录（2026-12-28，默认 macOS /bin/bash）

### 环境与红线
- 脚本：阶段一 codex 已将 `scripts/send-test-message.sh` 全部 shell 变量/位置参数展开统一为 `${var}`（含 `qqbot_status`、`qqbot_configured`、`channel`、`target_desc`、`HTTP_STATUS` 等）；本轮未修改任何源码/脚本/测试文件，未运行 `bun run test` / `vitest` / `tsc --noEmit` / `bun run build`。
- 运行环境：macOS `/bin/bash` GNU bash 3.2.57(1)-release；所有脚本命令均显式以 `env -u LC_ALL LANG=C.UTF-8 /bin/bash scripts/send-test-message.sh ...` 执行（未使用 `LC_ALL=C` 绕过）。
- 隔离目录：`/tmp/test-inject-e2e-retest`（符号链接当前 `.next`、`node_modules`、`package.json`、`next.config.ts`），dummy `auth.token=e2e-retest-dummy-token-20261228`、dummy `qqbot.appId/clientSecret`、本地 mock OpenAI `http://127.0.0.1:18192/v1`（`model=mock-model`）；独立 8092 生产服务 Ready in 372ms（全局 dry-run 重启 Ready in 347ms）。未触碰 8090（PID 61020），未读取真实配置/密钥，未向真实 QQ 发消息。

### 复测结果（全部 PASS）
- **`-c` 状态探测（默认 `/bin/bash`）**：退出码 1（因 dummy 凭据未建连 `ready=false`，按设计），无 L176 `unbound variable`；正常输出 `服务可达: http://127.0.0.1:8092`、`当前有效通道: qqbot`、`qqbot 状态: error（已配置: true）`、`napcat 状态: disconnected`、`全局 dry-run: false`、`当前有效通道未就绪 (ready=false)`；输出未包含 `auth.token` 或 `clientSecret` 明文。
- **请求级 dry-run 连续两次发送（默认 `/bin/bash`）**：
  - 第 1 条 `/help`：退出码 0，耗时 63ms；
  - 第 2 条特殊字符消息 `测试"双引号"与'单引号'\反斜杠<换行>以及长记忆联调`：退出码 0，耗时 86ms，与第 1 条开始间隔 15ms（<1s，未被 3 秒冷却吞掉）；
  - 两条均无 L301/L348 `unbound variable`，输出完整 `DRY-RUN 仅记日志` 与 `投递摘要（1 条）`；第 2 条 `-v` 响应：`success:true, mode:"dry-run", handled:true, deliveries.length=1, deliveries[0]={channel:"qqbot",scene:"private",userId:"e2e_qq_user_001",contentType:"text",dryRun:true,ok:true}` 且不含 `replyToMessageId` 键。
  - mock OpenAI 收到第 2 条消息（user content 逐字节包含双引号、单引号、反斜杠与真实换行）；隔离目录生成 `data/memories/e2e_qq_user_001/MEMORY.md`；`data/logs/2026-12-28.jsonl` 落盘 `action:"dry_run"`、`simulated:true`、`dryRun:true`、`channel:"qqbot"`、`contentType:"text"`、`userId:"e2e_qq_user_001"` 与完整回复正文 `mock回复：测试"双引号"与'单引号'\n以及长记忆联调`。
- **`--message-id` 分支（默认 `/bin/bash`）**：显式 `--message-id real_msg_123 --dry-run` 退出码 0，`-v` 返回 `deliveries[0].replyToMessageId === "real_msg_123"`，dry-run 日志同步携带 `replyToMessageId:"real_msg_123"`；省略 `--message-id` 时响应无该字段（见上条）。
- **非 dry-run 失败语义（默认 `/bin/bash`）**：退出码 1，无 `unbound variable`；输出 `✗ 注入失败 (HTTP 502): QQBot 未连接`、`投递模式: LIVE 真实发送`、`#1 qqbot/private text => FAILED: QQBot 未连接`；响应 `success:false, mode:"live", handled:true, error:"QQBot 未连接", deliveries[0]={ok:false,dryRun:false,error:"QQBot 未连接"}`，无 `replyToMessageId`、无伪造 `success:true`。
- **全局 `NAPCAT_OUTBOUND_DRY_RUN=1`（默认 `/bin/bash`）**：重启 8092 后 `GET /api/test/inject` 返回 `dryRunGlobal:true`；不带 `--dry-run` 发送 `/help`（`--openid e2e_qq_user_002`）退出码 0，响应 `success:true, mode:"dry-run", handled:true, deliveries[0].dryRun:true/ok:true`，日志写入 `userId:"e2e_qq_user_002"`、`simulated:true`、`dryRun:true` 及完整 `/help` 回复正文。
- **全量扫描**：所有脚本输出、服务端日志、JSONL 中 `unbound variable` 0 命中；dummy `auth.token`/`clientSecret` 明文 0 命中。

### 清理核实
- 已停止 8092（PID 67688/68207）与 mock OpenAI 18192（PID 67686）；`lsof -nP -iTCP:8092/18192` 均无监听。
- `/tmp/test-inject-e2e-retest` 已删除，`/tmp/test-inject-e2e*` 无残留。
- 8090 原常驻服务 PID 61020 仍正常监听（未受影响）。
- `git status --short` 与复测开始时一致，仅更新本文件 `docs/todos/test-inject-dry-run.md`。
