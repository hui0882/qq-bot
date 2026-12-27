# 项目级 TODO：qqbot 定时任务系统 v2 重构（对标 Orca Automations）

- **工作树**：`feat-cron-v2-orca`（基于 `main` `49a2525`）
- **默认时区**：`Asia/Shanghai`（显式 `timezone` 可覆盖）
- **执行分工**：阶段一由主力开发 Worker（`codex · deepseek-v4.1-flash`）完成；阶段二全链路验收由 `claude` 执行
- **安全约束**：严禁读取/打印真实 `data/config.json`、`.env` 或密钥；所有单测完全离线；不自动合入 `main`、不自动 push

---

## 一、阶段一：核心重构与离线验证（负责：`codex · deepseek-v4.1-flash`）

### 1.1 强契约触发器与严格校验
- [x] `parser.ts` / `tools.ts` 默认时区固定 `Asia/Shanghai`，支持显式 `timezone`
- [x] `once` 支持带时区/明确日期时间与 `in Nm/h/d` 相对时间；解析结果 `<= now` 返回结构化校验错误
- [x] `recurring` 支持标准 5 位 cron 或 `every N(m|h|d)`（至少 1m）；无可匹配下一次时报错，不静默退化 7 天
- [x] `buildScheduleFromConfig` 缺失必填字段直接报错，不再静默退化为 `at 08:00`
- [x] create / update / batch 参数命名统一，兼容 `outputFormat` / `output_format`，补全批量 `tools` 等字段
- [x] 更新切换调度类型时显式清空旧调度列

### 1.2 数据库级防重、幂等创建、租约与快进恢复
- [x] 旧表 `cron_tasks` 幂等 `ALTER TABLE` 平滑迁移 `mode/timezone/channel/scene/target_id/idempotency_key`
- [x] `task_executions` 建立部分唯一索引，SQLite 层禁止同任务双 pending / 双 active
- [x] `createTaskCore` 事务内幂等去重（同用户短窗口同活跃规则 / 显式 `idempotency_key`），任务与首条 execution 原子落库
- [x] `cron_leases` 跨进程 SQLite lease，多 PID 调度互斥
- [x] `markSkipped` 带 `status='pending'` 条件；missed 恢复快进到 `max(scheduledAt, now)`，18 小时宕机只生成 1 条未来 pending
- [x] 修复 `/toggle`、`/cron run`、`scheduler.tick()` 并发 CAS、`bufferSize` 饥饿与 `buffer_refilled` 刷屏
- [x] `MAX_TASKS_PER_USER` 仅统计活跃（非 completed/expired）任务

### 1.3 双模式执行与路由持久化
- [x] `mode: 'reminder'` 零 LLM 直发目标通道
- [x] `mode: 'agent'` 复用完整多步 tool loop，正确解析合法 `ToolDefinition[]` 并排除递归任务创建
- [x] 创建任务时持久化 `channel/scene/target_id` 路由快照，执行按落库路由发送
- [x] `AbortController` 统一超时中止；`max_retries` 退避重试仅针对可重试错误
- [x] `markFailed` 落库 `duration`/结构化 `error`；贯通 `silent`；通道断连失败通知有清晰日志且不反复撞坏通道

### 1.4 AI 聊天侧定时任务工具体验
- [x] 多 `toolCalls` 按序全部执行，`MAX_TOOL_ROUNDS` 提升至 6
- [x] 工具参数 `JSON.parse` 失败返回明确格式错误，不静默传 `{}`
- [x] `⚠️`、空更新、部分失败有明确结构化失败状态
- [x] `update/delete/pause/resume` 支持 `task_name` 或 `latest: true`，多命中返回候选列表

### 1.5 Cron API 兼容与前端轻适配
- [x] 检查 `/api/cron-engine/**` 返回 `mode/timezone/channel/duration` 等字段并保持向后兼容
- [x] 不触碰 `src/lib/memory/**`、`src/lib/db/queries/users.ts`、`src/lib/commands/handlers/clear.ts`、`memory_*` 索引及 Prompt 前缀/时间戳/记忆加载

### 1.6 开发侧离线单测与构建验收
- [x] 补齐/更新全部要求场景的离线单元测试
- [x] 运行全量单测 `bun run test`
- [x] 运行 `bunx tsc --noEmit`
- [x] 运行 `bun run build`

**阶段一实测记录（2026-12-27）**
- `bun run test` → 退出码 0，`Test Files 68 passed (68)`，`Tests 847 passed (847)`；新增/更新的定时任务与 AI 回归均离线运行（内存 SQLite + mock 发送器/LLM），未在测试中读取真实密钥或污染工作树 `data/`。
- `bunx tsc --noEmit` → 退出码 0，无类型错误。
- `bun run build` → 退出码 0，Next.js 15.5.19 `Compiled successfully in 5.6s`，`Generating static pages (26/26)` 全部成功；`/api/cron-engine/**` 全部动态路由编译通过。
- 新增 v2 专项回归：强契约/时区/过去时间拒绝、幂等事务创建、部分唯一索引、旧库平滑迁移、SQLite lease、18 小时宕机快进恢复、`/toggle` 与 `/cron run` 不多建 pending、reminder 零 LLM 直发、agent 多步工具循环、AbortController 超时、`max_retries` 退避、duration/结构化 error 落库、同通道断连通知跳过、AI 同轮多 toolCall/坏 JSON/⚠️ 与部分失败状态、按名称/最近创建定位、调度切换清理旧列及 API 字段兼容。
- 安全边界确认：未修改 `src/lib/memory/**`、`src/lib/db/queries/users.ts`、`src/lib/commands/handlers/clear.ts` 与 `src/lib/db/index.ts`；未 commit / push / merge；阶段二 E2E 留空给 `claude`。


**阶段一补丁记录：阶段二发现的 D1 / D2 修复（2026-12-27，codex）**
- **D1 修复（API 兼容）**：抽离统一 `serializeExecutionForApi(row)`，同时用于 `GET /api/cron-engine/tasks/:id` 与 `GET /api/cron-engine/tasks/:id/logs`；响应完整保留 SQLite 原始行全部 `snake_case` 字段及原始 `null`，并合并新 `camelCase` 字段（含 `mode/timezone/channel/scene/targetId/silent/duration/result/error` 等）；过滤 `rowToExecution` 的 `undefined` 覆盖，pending 的 `duration/result/error/startedAt/completedAt` 与 failed 的 `result` 均保持 `null` 不丢键；前端现有字段消费不受影响。
- **D2 修复（HTTP 5xx / 429 重试分类）**：重构 `classifyExecutionError`，新增上游 HTTP 状态提取；`API 错误 (408/429/500/502/503/504)`、`HTTP 5xx`、`status 5xx`、`HTTP 429`、`rate limit` / `429` 等判 `retryable: true`；`API 错误 (400/401/403/404/422)` 等 4xx 明确 `retryable: false`；通道未配置/未连接仍不可重试。验证 `executeTask → finalizeExecution` 对 HTTP 500/502/503/429 按 `max_retries` 退避写回 pending，对 400/401/403 直接 failed。
- **本轮补充单测**：扩展 `src/app/api/cron-engine/__tests__/v2-route-contract.test.ts`（D1：detail/logs 双字段并存、原始 null 保留、pending `duration:null`、failed `result:null`、两接口响应一致）；扩展 `src/lib/cron/engine/__tests__/v2-executor.test.ts`（D2：`classifyExecutionError` 状态矩阵 + `executeTask → finalizeExecution` 退避重排/直接失败）。
- **最新实测**：`bun run test` → 退出码 0，`Test Files 68 passed (68)`，`Tests 856 passed (856)`；`bunx tsc --noEmit` → 退出码 0；`bun run build` → 退出码 0，Next.js 15.5.19 `Compiled successfully in 6.3s`，`Generating static pages (26/26)` 完成，已保留最新 `.next` 供阶段二复测。
- **边界确认**：未修改 `src/lib/memory/**`、`src/lib/db/queries/users.ts`、`src/lib/commands/handlers/clear.ts`、`src/lib/db/index.ts` 及阶段二既有记录；未读取/打印真实 `data/config.json` 或密钥；未启动长期服务，未 commit / push / merge。

---

## 二、阶段二：全链路验收（负责：`claude`，待阶段一完成后执行）

### 2.1 环境与接口验收
- [x] 最新代码启动服务，确认通道连接与管理 API 正常（隔离 mock NapCat WS 连接成功；生产 8092 服务 `/api/cron-engine/status` 200/`running:true`；未触碰真实凭据，真实 QQ 通道连接不在本次无凭据验收范围内）
- [x] 验证 `/api/cron-engine/**` 新旧字段完全兼容（D1 已修复并复测 PASS：`GET /tasks/:id` 与 `GET /tasks/:id/logs` 的 `executions[]`/`logs[]` 同时保留旧 snake_case 与新 camelCase 字段，且 JSON 原文保留 `duration/result/error/started_at/completed_at: null` 键，详见「D1/D2 复测记录」）

### 2.2 reminder 模式端到端
- [x] 创建单次/循环 reminder 任务，验证零 LLM 调用直达目标通道（mock OpenAI 请求增量 0；WS `send_msg` 1 条，`message_type=group`、`group_id=777001`、文本与 prompt 完全一致；`duration=3ms` 落库 success）
- [x] 验证重启/missed 场景只补一条未来 pending，不出现雪崩（18 小时宕机 `recover()` 耗时 1~2ms，旧 pending 原子标 `skipped`，新建唯一 pending 约 `now+59s`；再次 `recover()` `handledMissed=0` 且 pending 仍为同 1 条）

### 2.3 agent 模式端到端
- [x] 创建 agent 任务，验证合法工具解析、多步 tool call 与最终答复（发往 mock OpenAI 的 `tools` 为合法 `ToolDefinition[]`，仅含声明工具 `query_next_class`；第 1 轮 tool_call 真实执行学校工具，第 2 轮收到含 `[tool_result]` 的工具结果并输出最终答复）
- [x] 验证目标路由（channel/scene/target_id）持久化并按记录发送（任务/执行快照持久化 `napcat/group/777002` 等，发送参数与落库路由一致）
- [x] 验证超时中止、可重试错误退避、不可重试错误直接失败与 duration 落库（超时 60006ms 返回 `timeout` 且底层请求被 Abort 中止，`markFailed` 写 `duration=60006` + `EXECUTION_TIMEOUT`；网络错误可重试并 +2001ms 重排、重试后成功；HTTP 400 直接 failed 写 `duration=2ms` + 结构化错误；**另有 HTTP 500 任务层不可重试观察项 D2**）

### 2.4 聊天侧与并发稳定性
- [x] AI 同轮多 toolCalls、坏 JSON 参数、⚠️/部分失败反馈（同轮 3 个 toolCalls 顺序全部执行；坏 JSON 返回 `参数 JSON 格式错误` 并附 `[tool_result]`；空更新返回 `⚠️`/`warning`；批量删除部分失败返回 `partial`）
- [x] 按名称/最近创建修改、取消、暂停、恢复及候选消歧（`task_name`/`latest:true`/`task_id` 均验证；同名多命中返回候选列表且不修改；暂停/恢复 pending 0→1；删除清理执行记录）
- [x] 多进程/多 worker 下 lease 互斥与 `/toggle`、`/cron run` 无双 pending（跨进程双 `CronEngine` 仅 1 个持有 `cron_leases` lease，任务仅执行 1 次；`/toggle` 两轮暂停/启用始终 pending≤1；`/run` 后仍仅 1 条 pending）

### 2.5 验收结论与清理
- [x] 汇总日志证据与通过/失败结论（见下方「阶段二实测记录」）
- [x] 清理临时任务、进程与测试数据，恢复环境（临时 /tmp 工作目录、mock 服务、8092 进程均已停止并清理；端口 8092 已释放）

**阶段二实测记录（2026-12-27，独立全链路验收）**
- 隔离环境：全部在 `/tmp` 临时工作目录 + 临时 SQLite（`data/napcat.db`）+ 本地 mock OpenAI HTTP 服务 + 本地 mock NapCat WS 通道执行；未读取真实 `data/config.json`/密钥，未改动仓库真实 `data/`；未重复运行阶段一单测/tsc/build。
- **E2E-1（强契约/幂等/定位修改）PASS 20/20**：
  - 过去时间 `at 2020-01-01 08:00` → `创建失败：[PAST_TIME] 执行时间 ... 已过去，不能创建单次任务`，`cron_tasks=0`；oneTime 缺 at / cron 缺 time|expression / interval 缺 unit|value 均返回 `[MISSING_FIELD]`，不退化 `at 08:00`，DB 零落库。
  - `schedule_config.at = "in 5m"`（Asia/Shanghai）经 `processAIMessage` 创建：`schedule_at=1798364938`（`floor(now/1000)+300`），落库 1 条任务 + 1 条 pending Execution（`mode=reminder/channel=napcat/scene=private/target_id` 一致）。
  - 同秒内重复创建同名同规则 → `⏳ 已存在相同任务「喝水提醒」...未重复创建`，任务数=1、执行数=1。
  - 按 `task_name` 改调度 at→cron：`schedule_cron=30 09 * * *`、SQLite `schedule_at IS NULL`，旧 pending `cancelled` + 新 pending 1 条；`repairCronTasks()` 返回 0 未反改类型。
  - `latest:true` 改 prompt 同步 pending 快照；空更新返回 `⚠️ 没有提供任何要修改的内容...`（`status=warning`）；按名暂停/恢复后 pending 0→1；同名 2 任务返回候选列表且不修改；先按 `task_id` 删后按 `task_name` 删成功且执行记录清零。
  - 同轮 3 个 toolCalls：前两个创建成功（各 1 pending），坏 JSON 参数返回 `参数 JSON 格式错误` + `[tool_result]{"success":false,"status":"error",...}`；批量删除 1 成功/1 不存在 → `[tool_result]` 含 `"status":"partial"`；收尾任务数 2、活跃额度 2。
- **E2E-2（租约互斥/唯一索引/18h 快进）PASS 6/6**：
  - 跨进程启动两个 `CronEngine`（pid 96669/96670 等，相同 lease 名）：仅 1 个 `leaseOwned=true`，`cron_leases.owner_id=<winnerPid>:<uuid>`，另一实例 `leaseOwned=false` 且 `secondAcquire=false`；到期 reminder 任务仅执行 1 次（WS `send_msg` 1 条 group=88001，DB 1 条 `success`、`duration=7ms`、task `run_count=1`）。
  - lease 原子语义：`a1=true/b1=false/a2=true/ownedByA=true`，过期后 `b2Expired=true/ownedByB=true`。
  - 同任务第二条 pending 插入报错原文：`SqliteError: UNIQUE constraint failed: task_executions.task_id`（`code=SQLITE_CONSTRAINT_UNIQUE`），索引 `idx_task_executions_single_active ... WHERE status IN ('pending', 'running')`，pending 数仍 1。
  - 18h 宕机恢复：`recover()` `handledMissed=1/errors=[]`、耗时 1~2ms；旧执行 `status=skipped`、`error={"code":"SKIPPED","message":"missed_skip"}`；仅 1 条新 pending（`scheduled_at - now ≈ +59.3s`），总执行记录 2 条；再次 `recover()` `handledMissed=0`、pending 仍同 1 条 ID，`markSkipped(旧ID)=false`。
- **E2E-3（双模式执行/重试/超时）核心场景 PASS（13/14 断言含观察项）**：
  - reminder：mock OpenAI 请求增量 **0**，耗时 3ms，WS 直发 `message_type=group/group_id=777001`，执行记录 `success`、`duration=3ms`、结果=prompt。
  - agent：发往 OpenAI 的 `tools` 为对象数组 `[{type:"function",function:{name:"query_next_class",description,parameters}}]`（非 `string[]`）；第 1 轮 tool_call 真实执行学校工具返回 `❌ 还没有你的课表...` 并回灌第 2 轮（含 `[tool_result]`），最终答复通过 WS 送达 `group/777002`，执行 `success`、`duration=30ms`；声明中的 `create_scheduled_task` 被 `resolveAgentTools` 过滤。
  - 不可重试：mock HTTP 400 → `executeTask` `failed/retryable=false/duration=3ms`，落库 error `{"code":"EXECUTION_FAILED","message":"API 错误 (400): {\"error\":\"invalid_request\"}","retryable":false}`，不产生重试 pending，任务 `expired`。
  - 可重试（网络不可达）：`callLLM` 内部 6 次重试约 31.7s 后 error `请求失败: fetch failed`，任务层 `retryable=true`，`finalizeExecution` 写回 `pending`、`attempts=1`、`duration=31694`、`errorInfo={"code":"RETRYABLE_ERROR","message":"请求失败: fetch failed","retryable":true}`，`scheduled_at - now = +2001ms`（`computeRetryDelayMs(1)=2000`）；退避到期后第 2 次执行成功（`result.attempts=2`、`duration=22ms`、WS 送达 private/777004、任务 `completed/run_count=1`）。
  - 超时中止：mock 挂起请求 60s，耗时 60006ms 返回 `status=timeout`、`error=执行超时（60000ms）`、`retryable=true`；mock 侧观测到请求被 Abort 关闭（`hangAborted=1`）；`maxRetries=0` 时 `markFailed` 落库 `status=failed`、`duration=60006`、`attempts=1`、error `{"code":"EXECUTION_TIMEOUT","message":"执行超时（60000ms）","retryable":true}`，任务 `expired/last_run_status=timeout/run_count=1`。
- **E2E-4（生产 8092 `/api/cron-engine/*`）13/14 PASS，1 FAIL（接口兼容缺陷 D1）**：
  - `next start -p 8092`（隔离临时工作目录，`.next` 为阶段一构建）启动成功；`GET /api/cron-engine/status` 200，约 430ms 后轮询到 `running:true, leaseOwned:true`。
  - `POST /tasks` 200，返回旧字段（id/userId/name/scheduleRaw/scheduleType/scheduleAt/nextRunAt/prompt/outputFormat/enabled/runCount/silent/createdAt/updatedAt）与新字段（mode/timezone/channel/scene/targetId），SQLite 落库 1 条任务 + 1 条 pending；`GET /tasks` 列表兼容；`GET /tasks/:id/logs` snake_case 旧字段与 camelCase 新字段并存，终态失败记录含 `duration=1`、`error`、`mode/timezone/channel/scene/targetId`。
  - `/toggle` 两轮暂停/启用：每次暂停后 `pending=0`（pending→cancelled），每次启用后 `pending=1`，全过程 `pending≤1`；`POST /tasks/:id/run` 后仍 `pending=1`（不产生双 pending）。
  - `DELETE /tasks/:id` 200，随后 GET 404，SQLite `cron_tasks=0/task_executions=0`；删除后空任务等待 15 秒：日志 `data/logs/2026-12-27.jsonl` 新增 0 字节、`buffer_refilled` 次数 0，`/status` 仍 `running:true,totalTasks:0,leaseOwned:true`；SIGTERM 停止后端口 8092 释放（空闲）。
- **验收发现（如实记录，未修改任何业务源码）**：
  - **D1（FAIL，API 旧字段兼容回归；已于 2026-12-27 修复并复测通过，见下方「D1/D2 复测记录」）**：`GET /api/cron-engine/tasks/:id` 返回的 `executions[]` 仅保留 camelCase，旧 snake_case 字段全部缺失。复现：8092 服务 `POST /api/cron-engine/tasks` 创建任务后 `GET /api/cron-engine/tasks/:id`；实际 execution 键为 `id,taskId,userId,scheduledAt,status,scheduleType,taskName,prompt,outputFormat,attempts,maxRetries,mode,timezone,channel,scene,targetId,silent,createdAt`，缺少旧实现返回的 `task_id,user_id,scheduled_at,started_at,completed_at,schedule_type,task_name,output_format,max_retries,created_at` 等（对比 `GET /tasks/:id/logs` 是 `{...row, ...rowToExecution(row)}` 双字段并存）。无报错原文（契约不兼容）。另：logs/detail 中 camelCase 映射把 null 覆盖为 `undefined` 导致 JSON 省略旧键：pending 记录无 `duration` 键、failed 记录无 `result` 键（旧原始行应为 `null`），同属兼容细节问题。
  - **D2（观察项/疑似缺陷，HTTP 5xx 任务层不重试；已于 2026-12-27 修复并复测通过，见下方「D1/D2 复测记录」）**：mock OpenAI 持续返回 HTTP 500，`callLLM` 内部重试约 32.6s 耗尽后返回 `API 错误 (500): {"error":"upstream internal error"}`，`executeTask` 判定 `retryable:false`，`finalizeExecution` 直接 `markFailed`（`errorInfo={"code":"EXECUTION_FAILED","message":"API 错误 (500): ...","retryable":false}`，任务 `expired`），即使任务 `max_retries=2` 也不退避重排；而网络错误 `请求失败: fetch failed` 与超时可正确判为可重试。复现：agent 任务 + mock OpenAI 恒返回 500，调用 `executeTask`→`finalizeExecution`。建议 `classifyExecutionError` 将 `API 错误 (5xx)` 视为可重试（本次按红线未改代码）。
- 清理：已停止所有本地 mock 服务与 8092 生产进程，删除 `/tmp/cron-v2-e2e*` 全部临时脚本/工作目录/临时 SQLite/日志；未触碰阶段一源码及真实 `data/`。

---

### D1/D2 复测记录（2026-12-27，针对性全链路复测）

- 复测范围：仅复测 D1（8092 生产服务 API 兼容性与 null 键保留）与 D2（agent 任务 HTTP 500 可重试 / 400 不可重试回归）；未重复运行 `bun run test`/`vitest`/`tsc --noEmit`/`bun run build`，未修改任何业务源码或测试代码；`.next` 为开发侧最新构建（`BUILD_ID` 时间 18:03:37 晚于修复源码 17:58~18:02）。
- **D1 复测 PASS 9/9（隔离 `/tmp` 工作目录启动 `next start -p 8092`）**：
  - 服务启动约 783ms，`GET /api/cron-engine/status` 200 且 `running:true, leaseOwned:true`；`POST /api/cron-engine/tasks` 创建 `in 15m` reminder 任务成功（`taskId=9e889f5a...`）。
  - `GET /api/cron-engine/tasks/:id` pending execution 同时包含旧 snake_case 全部字段（`id,task_id,user_id,scheduled_at,started_at,completed_at,status,schedule_type,task_name,prompt,tools,output_format,mode,timezone,channel,scene,target_id,silent,result,error,duration,attempts,max_retries,created_at`）与新 camelCase 字段（`taskId,userId,scheduledAt,startedAt,completedAt,scheduleType,taskName,outputFormat,maxRetries,targetId,createdAt` 等），`missingSnake=[]/missingCamel=[]`；JSON 原文包含 `"duration":null`、`"result":null`、`"error":null`、`"started_at":null`、`"completed_at":null`。
  - `GET /api/cron-engine/tasks/:id/logs` pending 记录同样 `missingSnake=[]/missingCamel=[]`，JSON 原文含 `"duration":null`、`"result":null`、`"error":null`。
  - 触发失败执行（`POST /tasks/:id/run` → NapCat 未连接发送失败）：DB 落库 `status=failed, duration=1, result=null, error={"code":"EXECUTION_FAILED","message":"发送消息失败: WebSocket not connected","retryable":false}`；`logs` 与 `tasks/:id` 中 failed 记录保留 `result:null` 键（`hasResultKey=true`）、`duration=1` 为数字、`error` 为非空消息且 `errorInfo` 为结构化对象（`code=EXECUTION_FAILED`、`message`、`retryable=false`），同时含完整 snake_case 与 camelCase 字段；同响应中 pending 记录仍保留 `duration/result/error: null` 键。
  - 收尾：删除任务成功；SIGTERM 停止 8092 后端口释放（空闲）。
- **D2 复测 PASS 4/4（隔离 `/tmp` SQLite + 本地 mock OpenAI + mock NapCat WS）**：
  - HTTP 500 首轮：mock 连续收到 6 次请求（`callLLM` 内部重试耗尽），耗时 32532ms，`executeTask` 返回 `status=failed, retryable=true, error="API 错误 (500): {\"error\":\"upstream internal error\"}", duration=32531`；`finalizeExecution` 写回 `pending`（`attempts=1`、`duration=32531`、`errorInfo={"code":"RETRYABLE_ERROR","message":"API 错误 (500): ...","retryable":true}`），退避 `scheduledAt - now = +2001ms`（`computeRetryDelayMs(1)=2000`），任务 `next_run_at` 同步且 `run_count=0`。
  - 退避到期第 2 次尝试 mock 返回 200：`executeTask` `status=success, result.attempts=2, duration=10ms`，WS 收到 1 条 `send_msg`（`message_type=private, user_id=777004`，文本=`500 重试后成功：目前没有待提交作业`）；DB 执行记录 `status=success, result` 一致、`duration=10`，任务 `status=completed, run_count=1, last_run_status=success`。
  - HTTP 400 回归：mock 收到 1 次请求，耗时 5ms，`executeTask` `status=failed, retryable=false, error="API 错误 (400): {\"error\":\"invalid_request\"}"`；`finalizeExecution` 直接 `markFailed`（`status=failed, attempts=1, duration=5, errorInfo={"code":"EXECUTION_FAILED",...,"retryable":false}`），`scheduled_at` 未被重排、pending 数 0，任务 `expired/last_run_status=failed/run_count=1`。
  - 残留小观察（非 D1/D2 阻断项）：第 2 次尝试成功时 `executeTask` 返回的 `result.attempts=2`，但 `task_executions.attempts` 列在 `markSuccess` 后仍为 1（`markSuccess` 未更新 attempts 列，与阶段一实现一致）；重试退避/成功送达/落库 success 均正常。
- 复测清理：已停止全部 mock 与 8092 进程、删除 `/tmp/cron-v2-e2e-retest` 临时脚本与数据；端口 8092 空闲；`git status --short` 除既有阶段一改动仅更新 `docs/todos/cron-v2-orca.md`。
