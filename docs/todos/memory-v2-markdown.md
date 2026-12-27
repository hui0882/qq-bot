# qqbot 长记忆方案 A：双层 Markdown 区块记忆与 Prompt Cache 优化

> 工作树：`feat-memory-v2-markdown`（分支 `hui0882/feat-memory-v2-markdown`，基于 `qqbot` `main` `49a2525`）
> 阶段一负责：`codex · deepseek-v4.1-flash`
> 范围：本阶段不引入 Embedding / `sqlite-vec` 依赖，不执行阶段二 E2E，不提交、不推送、不合并。

## 一、阶段一：实现与单元测试（已完成）

### 1.1 Prompt Cache 前缀重构与缓存命中可观测性

- [x] 首条 `system` 仅保留字节级稳定的静态提示词、`CRON_SYSTEM_PROMPT`、静态时间/记忆规则与低频变化背景；旧定时任务说明中的 `[系统时间: ...]` 行在 AI 组装层归一化为静态约定。
- [x] 精确到分的 `[当前时间: YYYY-MM-DD HH:mm (Asia/Shanghai)]` 仅附在最新 `user` 消息头部，原始消息仍按原内容保存。
- [x] 核心记忆索引（`MEMORY.md`，≤ 4096 字符）冻结在首条 `system` 最末尾；每轮动态 `relatedMemories` 不再注入系统前缀。
- [x] 深层主题记忆改由 `memory_search` / `memory_read_topic` 工具结果进入对话尾部。
- [x] `LLMUsage` 归一化解析 OpenAI `prompt_tokens_details.cached_tokens` 与 DeepSeek `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`，多轮工具调用 usage 累加缓存字段。
- [x] 每次带缓存字段的 LLM 响应写结构化 `llm.usage` 日志（prompt/completion/cached/hit/miss/cacheHitRate）。

### 1.2 双层 Markdown 区块存储引擎

- [x] 新增 `src/lib/memory/markdown-store.ts`：`MEMORY.md` 精选索引 + `topics/<topic>.md` 主题区块，支持 `profile` / `preferences` / `events` / `goals` 与安全自定义 slug（如 `school`、`projects`）。
- [x] 默认目录 `data/memories/<safeUserId>/`，支持 `rootDir` / `NAPCAT_MEMORY_ROOT` 临时目录隔离；`.gitignore` 已加入 `data/memories/`。
- [x] 严格校验/清洗 `userId` 与 `topic`，拒绝 `..`、`/`、`\`、控制字符与越界路径。
- [x] 写入采用同目录临时文件 + `fsync` + `rename` 原子替换（文件模式 0600），无临时文件残留。
- [x] 写入前拒绝密钥/Token/密码/JWT/私钥等敏感模式，不将明文写入记忆文件。
- [x] 核心索引内置 4096 字符 / 50 条上限，超限自动淘汰并保持细节归档在对应主题区块。
- [x] 旧 SQLite `memory_profiles` / `memory_summaries` / `memory_entries` 在首次初始化时一次性幂等迁移，写 `.sqlite-migration-v1.json` 标记；重复初始化不重复导入。

### 1.3 可扩展检索策略接口

- [x] 新增 `src/lib/memory/retriever.ts`：`MemoryRetriever.search(userId, query, options)`、`EmbeddingRetriever` 与 `EmbeddingRetrieverConfig` 扩展占位类型。
- [x] `MarkdownBlockRetriever` 支持中英文分词（中文停用短语剥离 + 完整片段 + bigram/子串，英文大小写与标点切分）。
- [x] 对 `MEMORY.md` 与 `topics/*.md` 有界块级扫描，返回 Top-K 片段及来源文件、行号、区块标题、日期、得分。
- [x] 匹配得分叠加指数日期衰减，重复索引/主题命中自动去重并优先主题详情。
- [x] 未安装 `sqlite-vec`、未引入任何本地/远端 Embedding 依赖。

### 1.4 记忆工具化

- [x] 新增 `src/lib/memory/tools.ts`：`memory_search` / `memory_read_topic` / `memory_save` / `memory_forget` 四个工具。
- [x] 接入 `PROMPT_TOOLS` 与 `executeToolCall` 分发，与定时任务/学校工具解耦。
- [x] `memory_save` 支持规范化查重、画像键更新与近义偏好合并；`memory_forget` 支持关键词或精确条目删除。
- [x] 静态系统提示词加入核心索引说明、按需检索/读取、显式保存/遗忘及密钥禁写规则。

### 1.5 历史窗口修复、后台整理器与资源边界

- [x] `getRecentMessages` 改为子查询取最新 N 条后外层按时间/ID 正序返回；修复冷缓存 `slice` 取旧消息/倒序问题，热缓存时间戳保证单调递增。
- [x] 主链路使用配置的 `maxContextRounds` 传给 `MemoryManager`，不再写死 3；单条历史消息含时间戳前缀上限 1200 字符并带截断标记。
- [x] `MemoryWorker` 改为解析并落地 `ADD / UPDATE / DELETE / NOOP`，支持旧 `profile_update/new_memory` 兼容转换；敏感/非法单条操作拒绝但不中断整批。
- [x] Worker 全局并发上限 `2`（`MEMORY_WORKER_MAX_CONCURRENCY`），仅在真实变更或摘要变化时刷新缓存。
- [x] 解析失败明确写 `console.error` + 结构化 `MemoryWorker: parse_failed` 日志并消化本批消息，避免无限重试；LLM 暂态错误保留队列。
- [x] `MemoryCache` 支持 `maxEntries`（默认 200）简单 LRU 淘汰，`get` 刷新热度，超限淘汰最久未访问条目。
- [x] `src/lib/db/index.ts` 补齐 `memory_messages(user_id, created_at)` 与 `memory_messages(processed)` 索引；测试运行时强制内存 SQLite，避免污染仓库 `data/`。
- [x] `users.deleteUser` 同步清理该用户 `memory_messages / memory_summaries / memory_profiles / memory_entries` 与 `data/memories/<safeUserId>/`。
- [x] `/clear` 语义保持：只清短期 `memory_messages / memory_summaries`，保留长期 Markdown 记忆与遗留画像/长期条目。

### 1.6 并行边界确认

- [x] 未修改 `src/lib/cron/**` 与 `src/app/api/cron-engine/**`。
- [x] 未大改 `src/lib/ai/index.ts` 多步 tool loop 控制逻辑，仅调整 Prompt 组装/时间/记忆加载与 usage 累加。
- [x] 未修改 `cron_*` 表结构。

### 1.7 实测命令摘要

- [x] `bun run test`：**65 个测试文件、893 条测试全部通过**（新增/增强覆盖：Markdown 双层存储与原子写入/路径穿越/敏感过滤/索引上限/一次性迁移、检索分词与时间衰减、4 个记忆工具、冷热历史窗口正序/maxContextRounds/截断、Prompt Cache 前缀稳定、cached_tokens 解析、LRU、Worker 四类操作与并发上限 2、deleteUser 清理及 `/clear` 保留）。
- [x] `bunx tsc --noEmit`：退出码 **0**。
- [x] `bun run build`：退出码 **0**，Next.js 15.5.19 编译成功（6.3s），26 个页面生成完成；多进程 page-data 阶段偶发可恢复 `SQLITE_BUSY` 日志（被配置层捕获，不影响退出码）。
- [x] 所有单测使用临时目录或内存 SQLite，未新增仓库 `data/` 文件；构建产生的临时 DB/日志已清理。

## 二、阶段二：全链路 E2E 验收（独立 `claude` 实测，2026-12-27 完成）

> 条件：隔离临时工作目录 + 本地 mock OpenAI 兼容服务端 `127.0.0.1:18191`（响应 `usage` 固定 `prompt_tokens=1000 / completion_tokens=20 / prompt_tokens_details.cached_tokens=640 / prompt_cache_hit_tokens=640 / prompt_cache_miss_tokens=360`）；未读取/修改真实 `data/config.json` 与任何真实密钥；遵循阶段一不重复铁律，未运行 `bun run test` / `vitest` / `tsc --noEmit` / `bun run build`；仅通过真实业务入口 `processAIMessage` / `memoryWorker.trigger` / `dispatchCommand` / `deleteUser` 与 8092 生产服务实测。

- [x] **E2E-1 Prompt Cache 前缀字节级稳定 + 历史正序 + `cached_tokens` 观测**
  - 同一测试用户经真实 `processAIMessage` 连续 3 轮对话（首尾轮间隔 3244ms，墙钟跨秒）：3 轮 `system` 消息 SHA-256 均为 `3e0171a6659d0dee92f66b728172175c72727087f82628eba74caebcae4ed296`；`tools` 序列（24 个 Schema）SHA-256 均为 `d295dfcb32299ae77e518411ebe244fc8b03ef5f989240aac21f7e8cf812c05b`，确认字节级 100% 一致。
  - 动态时间仅位于最新 `user` 消息头部（`[当前时间: 2026-12-27 17:18 (Asia/Shanghai)]`），每轮请求中动态时间戳实际出现次数均为 `1` 且只落在最后一条 `user`；`system` 中无动态时间戳（仅含静态规则占位示例 `[当前时间: YYYY-MM-DD HH:mm (Asia/Shanghai)]`，无 `[系统时间`）。
  - 历史正序：第 2 轮角色序列 `system>user>assistant>user`（问题1→回复1→问题2），第 3 轮 `system>user>assistant>user>assistant>user`（问题1→回复1→问题2→回复2→问题3）；历史消息带 `[12-27 17:18]` 前缀。消息数 2→4→6 逐轮追加；第 2 轮 `system` 与 `tools` 与第 1 轮完全一致（前缀完全复用）。
  - 日志：隔离目录 `data/logs/2026-12-27.jsonl` 写入 3 条 `llm.usage`，样例 `{promptTokens:1000, completionTokens:20, cachedTokens:640, promptCacheHitTokens:640, promptCacheMissTokens:360, cacheHitRate:0.64}`。

- [x] **E2E-2 双层 Markdown 区块与 4 个记忆工具完整闭环**
  - `memory_save`（`content=喜欢喝乌龙茶, topic=preferences, category=preference, date=2026-12-27`）→ 工具结果 `✅ 已保存长期记忆到 MEMORY.md 与 topics/preferences.md。`；实测落盘 `MEMORY.md`（保存后 SHA-256 `b6907c0b3a904cded3d782c1b2188e599c98ea17e2c0d09913872ed5b88a56d0`）与 `topics/preferences.md`（SHA-256 `c3b5c51e4065bf1e4856842586b5a5604bcf91c2a82054c7cabac60481c0487d`）均含该条目；工具结果以 `role=tool` 落在对话尾部（`system>user>assistant>tool`），同轮两次 LLM 请求 `system` SHA-256 均为 `3e0171a6…ed296`。
  - `memory_search`（中文关键词 `query=乌龙茶`）命中：`找到 1 条相关长期记忆：1. [topics/preferences.md:7 | 偏好习惯/2026-12-27] 喜欢喝乌龙茶`；同轮 3 次请求（首轮 + 两次 tool 回传）`system` SHA-256 均为 `7a508d15d89ede1b8a94663211d97c877dc3f183804d061bc4d10a0f8e628551`，尾部为 `assistant>tool>assistant>tool`，未破坏 `system` 前缀。
  - `memory_read_topic`（`topic=preferences`）返回完整主题文件（`# 偏好习惯 … - [2026-12-27][preference] 喜欢喝乌龙茶`）。
  - 防重复：重复 `memory_save` 同内容 → `ℹ️ 该长期记忆已存在，无需重复保存（topics/preferences.md）。`，`MEMORY.md` 与 `topics/preferences.md` 中该条目出现次数均保持 1。
  - `memory_forget`（`query=喜欢喝乌龙茶, exact=true, topic=preferences`）→ `✅ 已遗忘 2 条匹配记忆（更新文件：MEMORY.md、topics/preferences.md）。`（索引与主题两份副本同时清除）；两个文件均不再含 `喜欢喝乌龙茶`（最终 SHA-256：`MEMORY.md` `52184b776d2a18a12259cfbc5258907c2fcf79f16a6068db1c41e4646de3919b`，`topics/preferences.md` `9b7298cdd0e3a9c68afc70fb588f10c11bc81966f2849e05f6e9e28ad2c74bc8`）；目录内文件仅 `.sqlite-migration-v1.json`、`MEMORY.md`、`topics/preferences.md`，无 `.tmp` 残留。
  - 备注（阶段一既定分词设计，非阻断）：自然语言问句 `喝什么茶` 因停用词剥离后仅剩单字被丢弃而不得分；中文关键词 `乌龙茶` 正常命中（`memory_search` 仍为关键词/双字匹配策略，非语义检索）。

- [x] **E2E-3 旧 SQLite 记忆一次性平滑迁移 & 幂等验证**
  - 隔离 SQLite 预置旧数据：`memory_profiles` 2 条（`name: 小明`、`job: 后端工程师`）、`memory_summaries` 1 条（`用户最近在学 Rust 和准备旅行`）、`memory_entries` 4 条（preference `喜欢听周杰伦的歌`、goal `今年学会 Rust 并发编程`、event `2026-12-20 参加了公司黑客松`、profile `住在上海`）；首次 `processAIMessage` 触发 `ensureMarkdownMemory` 自动导入。
  - 生成 `MEMORY.md` + `topics/{events,goals,preferences,profile}.md` + `.sqlite-migration-v1.json`，7 项预置内容全部落盘；摘要仅归档于 `topics/events.md`、未占用 `MEMORY.md` 索引；迁移标记 `{version:1, migratedAt:1798363119995, importedProfiles:2, importedEntries:4, hasSummary:true, skippedSensitive:0}`；旧 SQLite 三表数据零丢失（计数仍为 2 / 1 / 4）。
  - 幂等：再次 `ensureMarkdownMemory(userId)` 返回 `false`，新建 `MarkdownMemoryStore` 再次 `ensureInitialized(userId)` 返回 `false`；全部文件内容 SHA-256 不变、迁移标记逐字节不变、`topics/profile.md` 中 `住在上海` 仅出现 1 次。

- [x] **E2E-4 后台 `MemoryWorker` 去重合并 + `/clear` 与 `deleteUser` 边界验证**
  - 预置 3 条记忆并写入 5 条未处理消息，触发一轮合并（ADD `目前在准备考研` / UPDATE `喜欢喝美式咖啡→喜欢喝拿铁咖啡` / DELETE `喜欢跑步` / NOOP）：`MEMORY.md` 最终含 `养了一只猫`、`目前在准备考研`、`喜欢喝拿铁咖啡`，不含 `喜欢喝美式咖啡` 与 `喜欢跑步`；`topics/goals.md`、`topics/preferences.md` 同步更新无重复；`memory_messages` 未处理数归 0；摘要更新为 `用户准备考研，改喝拿铁咖啡`；日志 `MemoryWorker: processed {messageCount:5, operationCount:4, added:1, updated:1, deleted:1, noop:1, markdownChanged:true, summaryChanged:true, cacheInvalidated:true}`（DELETE 命中索引与主题两份副本，存储层日志 `DELETE 2 条`，操作计数 1）。
  - 仅真实变更刷新缓存：真实变更用户缓存由有→无；NOOP 用户（摘要不变）日志 `cacheInvalidated:false, markdownChanged:false, summaryChanged:false`，且缓存对象时间戳前后一致（`cacheTimestampSame=true`）。
  - 并发上限：`MEMORY_WORKER_MAX_CONCURRENCY=2`，3 个用户并发 `trigger`（mock 延迟 600ms）实测 `observedMaxActive=2`、`observedMaxQueued=1`，3 次均返回 `true`。
  - `/clear` 边界：经 `dispatchCommand` 投递 `/clear` 返回 `handled=true`（日志 `Command: handled {command:'clear'}`）：该用户 `memory_messages=0`、`memory_summaries=0`，`memory_profiles` 保留 1 条，`MEMORY.md` 与 `topics/preferences.md` 逐字节不变且保留 `长期保留的偏好：早起`。
  - `deleteUser` 边界：删除用户后 `users/user_settings/memory_messages/memory_summaries/memory_profiles/memory_entries` 计数全部为 0，`data/memories/<userId>/` 目录已删除，其他用户记忆目录保持完整。

- [x] **E2E-5 生产模式服务启动与核心接口零报错回归（端口 8092）**
  - 隔离临时工作目录（符号链接 `.next` / `node_modules` / `package.json` / `next.config.ts` + 临时 `data/config.json`）执行 `./node_modules/.bin/next start -p 8092`：`✓ Ready in 268ms`；未触碰 8090（原有进程保持运行）/ 8091，亦未写入仓库 `data/`（仓库 `data/` 仅原有 `config.json`、`config.template.json`）。
  - 鉴权与接口：`POST /api/auth` 错误 token → `401 {"success":false,"message":"Token incorrect"}`；正确 token → `200 {"success":true,"message":"Login successful"}` 并下发 Cookie；未登录 `GET /api/logs` → `307 /login?from=%2Fapi%2Flogs`（中间件保护）；登录后 `GET /api/logs?limit=10` → `200 success=true total=10`、`GET /api/config` → `200 success=true`（返回完整配置键）、`/api/channel` → `200`、`/api/users` → `200`、`/api/cron-engine/status` → `200`；`server.log` 中 `error|500|unhandled|exception` 匹配 0 条。测试后已停止服务并核实 8092 端口释放。

- [x] **阶段二收尾清理与证据结论**
  - 所有临时 mock 服务、8092 服务、临时构建/脚本/数据目录及 `/tmp/napcat-e2e-*` 均已删除；端口 `8092`、`18191` 均空闲；`.next` 生产构建保留（BUILD_ID `TKPRTlQGV1NsA_mt8SrTi`）。
  - `git status --short` 确认未新增/修改任何业务源码，仅本文件（阶段二勾选与实测记录）在原有工作树变更基础上更新；E2E-1 ~ E2E-5 全部 PASS（36/36 断言通过）。
