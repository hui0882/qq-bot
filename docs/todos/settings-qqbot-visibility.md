# 项目级 TODO：设置页真实模型配置回显 + QQBot/API Key 默认隐藏与小眼睛切换

- **目标分支**：`hui0882/settings-qqbot-visibility`（待阶段一/二与阶段 1B/2B 验收并经老大确认后合入 `main`）
- **关联决策（2026-12-27 老大拍板）**：
  1. 设置页仅管理员鉴权后可见，`GET /api/config` 直接返回真实 `qqbot.appId` / `qqbot.clientSecret`，不再返回掩码；前端默认隐藏，通过小眼睛按钮切换查看。
  2. 仅调整 `qqbot.clientSecret` 返回策略，其他敏感字段原有行为保持不变；`POST /api/config` 保留对意外掩码占位符的防覆盖保护，并保证更新、保持不变、清空均可正确落盘。
  3. 将已验证可用的本地 QQBot 真实配置静默同步到 `main` 工作树与当前工作树的 `data/config.json`（仅本地、不入 Git、零明文输出）。
  4. 追加阶段 1B：`GET /api/config` 返回完整真实 `ai` / `tts` 配置；设置页除 API Key 外全部明文回显，`ai.apiKey` / `tts.apiKey` 复用 `SecretInput` 默认隐藏 + 小眼睛切换；完整本地真实配置静默同步到当前预览工作树。

---

## 一、方案定稿与前置依赖
- [x] 只读核对 `src/lib/config.ts`、`src/app/api/config/route.ts`、`src/lib/ui/config.ts`、设置页与三处单测现状
- [x] 明确后端真实配置返回策略、前端默认隐藏 + 小眼睛切换交互与本地配置静默同步方式
- [x] 确认当前工作树依赖已就绪（`node_modules` 存在），`data/config.json` 由 `.gitignore` 忽略

## 二、阶段一：接口调整、设置页 AppID/ClientSecret 默认隐藏与小眼睛改造、本地配置同步及单测构建（负责：`codex · deepseek-v4.1-flash`）

### 2.1 接口调整
- [x] `GET /api/config` 保持管理员鉴权，返回真实 `qqbot.appId` 与 `qqbot.clientSecret`（取消 `qqbot.clientSecret` 掩码返回），其他敏感字段行为不变
- [x] `POST /api/config` 支持 `qqbot.appId` / `qqbot.clientSecret` 明文更新、保持不变与空字符串清空，并保留对意外掩码占位符的防覆盖保护

### 2.2 设置页 UI 改造
- [x] 「消息通道 / QQ 官方机器人配置」卡片位于设置页最顶部第一屏最显眼位置，紧贴页头下方，顶部状态信息整洁不冗余
- [x] `QQ 机器人 AppID` 与 `QQ 机器人 ClientSecret` 输入框默认均为隐藏态（`type="password"`），各自右侧配置小眼睛按钮（`Eye` / `EyeOff` + 清晰 `aria-label`），点击可显示/隐藏真实内容
- [x] 移除旧「已脱敏 / 掩码不可查看」提示与徽章，替换为简洁准确的说明，保持浅色/暗色主题下 HeroUI v3 风格一致、高对比度与表单对齐

### 2.3 本地 `data/config.json` 静默同步
- [x] 将 `qqbot-机器人` 工作树已验证的 `channel`（`active`、`switcherEnabled`）与 `qqbot`（`appId`、`clientSecret`）同步到 `main` 工作树与当前工作树本地 `data/config.json`，仅更新 `channel` / `qqbot`，其余配置保留，文件权限 `0600`
- [x] 全程零明文输出（脚本与终端仅输出布尔核实结果），并核实两个工作树 `git status --short` 均不包含 `data/config.json`

### 2.4 单元测试与构建验收
- [x] 更新 `src/lib/__tests__/config.test.ts`、`src/app/api/config/__tests__/route.test.ts`、`src/lib/ui/__tests__/config.test.ts`：真实配置返回、POST 更新/保持/清空、AppID & ClientSecret 默认隐藏与显隐切换辅助、保存负载构造
- [x] `bun run test` 全部通过
- [x] `bunx tsc --noEmit` 通过
- [x] `bun run build` 通过

**2.4 实测记录（2026-12-27，仅记录命令与结果摘要，不记录任何真实凭据）**
- **变更文件**：`src/lib/config.ts`（移除 `getMaskedConfig` 掩码路径，`getConfig()` 返回真实 `qqbot` 配置并克隆副本）、`src/app/api/config/route.ts`（GET 返回真实配置，POST 保留意外掩码防覆盖与更新/保持/清空语义）、`src/lib/ui/config.ts`（新增 AppID/ClientSecret 默认隐藏态、`type` 切换、小眼睛 `aria-label` 与保存负载辅助）、`src/app/(authenticated)/settings/page.tsx`（消息通道卡片置顶、AppID 与 ClientSecret 统一为默认隐藏 `SecretInput` + 各自小眼睛、移除旧「已脱敏」徽章/提示并改为简洁说明）、三处对应单测与本文档。
- `bunx vitest run src/lib/__tests__/config.test.ts src/app/api/config/__tests__/route.test.ts src/lib/ui/__tests__/config.test.ts` → `Test Files 3 passed (3)`，`Tests 36 passed (36)`。
- `bun run test` → `Test Files 60 passed (60)`，`Tests 813 passed (813)`，退出码 0。
- `bunx tsc --noEmit` → 退出码 0，无类型错误。
- `bun run build` → 退出码 0，Next.js 15.5.19 `Compiled successfully in 11.2s`，Linting/类型检查通过，26/26 静态页面生成成功，`/settings` 路由产物保留于 `.next`（本次未启动任何长期服务）。
- **本地配置静默同步核实**：源 `qqbot-机器人/data/config.json` 的 `channel` 与 `qqbot` 已合并写入 `main` 工作树与当前工作树本地 `data/config.json`；两目标核实结果均为 `mode: "600"`、`hasAppId: true`、`hasClientSecret: true`、`channelActive: "qqbot"`、`switcherEnabled: false`、`matchesSource: true`、`preservedOtherKeys: true`（`main` 保留既有 `auth`/`ai`/`school`/`ws`/`log` 等，当前工作树以 `config.template.json` 为底板创建）。脚本与终端全程仅输出布尔/状态字段，零凭据明文；两工作树 `git status --short` 均不包含 `data/config.json`，`git check-ignore` 命中 `.gitignore:90`。
- **清理说明**：`bun run build` 仅额外生成被忽略的 `.next` 产物与本地 `data/napcat.db`（及 `data/logs`）运行产物；`data/config.json` 保持 `0600` 且未被 Git 跟踪；未执行阶段二浏览器验收、未启动 8090/8091 长期服务、未提交/推送/合并。

## 二·补充、阶段 1B（模型配置真实回显与 API Key 小眼睛，负责：`codex · deepseek-v4.1-flash`）

### 1B.1 后端配置接口核查与对齐
- [x] `GET /api/config` 在管理员鉴权后返回完整真实 `ai`（`baseUrl`、`model`、`apiKey`、`maxTokens`、`temperature`、`maxContextRounds`、`systemPrompt` 等）与 `tts`（含 `apiKey`）配置，不再将 `ai.apiKey` / `tts.apiKey` 替换为掩码
- [x] `POST /api/config` 对 `ai` / `tts` 的更新、保持不变、空字符串清空均正确落盘，并保留对意外掩码占位符的防覆盖保护

### 1B.2 设置页模型配置 UI 改造
- [x] AI 聊天卡片所有已配置字段（API 地址、模型名称、最大 Token 数、Temperature、上下文轮数、系统提示词、默认回复方式及开关等）均以真实值明文回显
- [x] 语音回复 / TTS 卡片新增并回显完整 TTS 配置字段（启用开关、API 地址、模型、音色、风格、音频格式等），不再以默认音色/风格摘要替代真实配置
- [x] `ai.apiKey` 与 `tts.apiKey` 复用同一个 `SecretInput`，默认 `type="password"` 隐藏，右侧 `Eye` / `EyeOff` 小眼睛按钮切换显示且 `aria-label` 为「显示/隐藏 AI API Key」「显示/隐藏 TTS API Key」
- [x] AI 与 TTS 卡片均无旧「已脱敏 / 掩码」文案或空框占位误导，统一为简洁一致的隐藏态提示，沿用既有浅/暗主题样式与表单对齐

### 1B.3 完整本地配置静默同步
- [x] 实查源 `/Users/makabaka/code/napcatQQ/data/config.json` 同时包含 `channel`、`qqbot`、`school`、`auth`、`ws`、`log`、`ai`、`tts` 完整配置
- [x] 使用脚本将源配置静默拷贝到当前工作树 `data/config.json`，设置权限 `0600`，全程仅输出布尔核实结果；核实 `git status --short` 不含 `data/config.json`（命中 `.gitignore:90`）

### 1B.4 单元测试与构建验收
- [x] 更新 `src/lib/__tests__/config.test.ts`、`src/app/api/config/__tests__/route.test.ts`、`src/lib/ui/__tests__/config.test.ts`：覆盖 `ai.apiKey` / `tts.apiKey` 真实返回、更新/保持/清空语义、默认隐藏态与小眼睛显隐辅助、保存负载与意外掩码保护
- [x] `bun run test` 全部通过
- [x] `bunx tsc --noEmit` 通过
- [x] `bun run build` 通过并保留 `.next` 生产产物

**阶段 1B 实测记录（2026-12-27，仅记录命令与布尔摘要，零真实凭据明文输出）**
- **代码变更**：`src/lib/config.ts`（`getConfig()` 为 `qqbot` / `ai` / `tts` 分区返回独立副本）、`src/lib/ui/config.ts`（统一敏感字段默认隐藏态、AI/TTS 小眼睛文案辅助，并在保存负载中过滤 `ai.apiKey` / `tts.apiKey` 意外掩码）、`src/app/(authenticated)/settings/page.tsx`（AI 配置真实值回显、TTS 完整模型配置输入、AI/TTS API Key 统一 `SecretInput`）、三处对应单测与本 TODO。
- `bunx vitest run src/lib/__tests__/config.test.ts src/app/api/config/__tests__/route.test.ts src/lib/ui/__tests__/config.test.ts` → `Test Files 3 passed (3)`，`Tests 50 passed (50)`。
- `bun run test` → `Test Files 60 passed (60)`，`Tests 827 passed (827)`，退出码 0。
- `bunx tsc --noEmit` → 退出码 0，无类型错误。
- `bun run build` → 退出码 0，Next.js 15.5.19 `Compiled successfully in 6.5s`，Linting/类型检查通过，26/26 静态页面生成成功，`/settings` 生产产物保留于 `.next`（本次未启动任何长期服务）。
- **完整配置静默同步核实**：源文件核实结果 `hasChannel=true`、`hasQqbotAppId=true`、`hasQqbotSecret=true`、`hasSchool=true`、`hasAuthToken=true`、`hasWs=true`、`hasLog=true`、`aiEnabled=true`、`aiHasBaseUrl=true`、`aiHasModel=true`、`aiHasApiKey=true`、`ttsEnabled=true`、`ttsHasApiKey=true`；静默拷贝至当前工作树后 `matchesSource=true`、`mode="600"`，上述布尔核实结果全部为 `true`。终端未输出任何凭据值；`git status --short` 不含 `data/config.json`，`git check-ignore -v data/config.json` 命中 `.gitignore:90`。

## 三、阶段二：真浏览器全链路验收与默认隐藏态截图留证（负责：`claude` + `ego-browser`，跳过已过单测）
- [x] **E2E-1**：用临时 dummy 配置验证：打开 `/settings` 顶部即可看到 QQ 机器人配置卡片，AppID 与 ClientSecret 默认均为 `type="password"` 隐藏态；点击各自右侧小眼睛按钮可真实显示对应配置值，再点一次恢复隐藏；修改保存后刷新仍正确回显且零报错
- [x] **E2E-2**：还原同步好的真实本地 `data/config.json`（零明文泄露！），核验默认隐藏态渲染截图（绝不点开小眼睛暴露真实密钥到截图或日志中）与浅/暗双主题视觉一致性，保留 `.next` 生产构建供 8091 预览

**阶段二实测记录（2026-12-27，复用既有 `.next` 生产构建，未重复运行任何单测/类型检查/构建；零真实凭据明文输出）**
- **E2E-1（PASS）**：备份真实 `data/config.json` 至 `/tmp/qqbot-settings-e2e-backup.json`（`0600`）后写入临时 dummy 配置（`dummy-appid-123456` / `dummy-secret-abcdef` / `e2e-settings-token-2026`，`channel.active="qqbot"`、`switcherEnabled=false`），以 `./node_modules/.bin/next start -p 8091` 启动。`ego-browser` 访问 `/settings` 未登录重定向至 `/login?from=%2Fsettings`，用 dummy Token 登录后核实：
  - 页头 `h1="系统设置"`，`h2` 顺序首位为「消息通道」；「消息通道」为页头下方第一张 `section`（卡片顶部 y≈258），内部同时包含 AppID 与 ClientSecret 两输入框；无旧「已脱敏 / 掩码不可查看」文本，含说明「AppID 与 ClientSecret 默认隐藏显示，点击右侧眼睛图标可查看或核对真实配置。」
  - 默认态：`#cfg-qqbot-appid` 与 `#cfg-qqbot-secret` 均为 `type="password"`、已加载非空（18/19 位）；小眼睛按钮 `aria-label` 分别为「显示 QQ 机器人 AppID」「显示 QQ 机器人 ClientSecret」、`aria-pressed="false"`。
  - 点击 AppID 小眼睛：`type` 变为 `"text"` 且值真实显示为 `dummy-appid-123456`，`aria-label` 变为「隐藏 QQ 机器人 AppID」、`aria-pressed="true"`；再次点击恢复 `type="password"`。ClientSecret 小眼睛同理显示 `dummy-secret-abcdef` 并恢复隐藏。
  - 将 AppID 修改为 `dummy-appid-updated`（输入框保持默认隐藏）并点击「保存配置」→ 出现成功 Toast「配置已保存 / Config updated, hot-reload triggered」；刷新 `/settings` 后两框仍默认 `type="password"` 且非空（19/19）；点开 AppID 小眼睛确认回显 `dummy-appid-updated`，点开 ClientSecret 小眼睛确认回显 `dummy-secret-abcdef` 未丢失，核对后均再次隐藏。
  - 全程错误采集（同一轮 CDP `Runtime`/`Log`/`Network` 事件 + 页面 `console.error`/`error`/`unhandledrejection`/fetch/XHR 钩子 + Performance 资源状态）均为 `0`：`console.error=0`、`pageerror=0`、`exceptionThrown=0`、`Log error=0`、`HTTP>=400=0`、`loadingFailed=0`。
- **E2E-2（PASS）**：停止 8091，将 `/tmp/qqbot-settings-e2e-backup.json` 原样恢复为 `data/config.json`（`0600`，SHA-256 与备份前一致，已删除 `/tmp` 备份）并重新启动 `./node_modules/.bin/next start -p 8091`。`ego-browser` 清理 `http://localhost:8091` 的 Cookie/Storage 后，脚本内静默读取本地 `auth.token` 登录（未打印任何凭据），打开 `/settings`：
  - **全程未点击任何 AppID/ClientSecret 小眼睛按钮**；DOM 校验两输入框均为 `type="password"` 且 `value.length > 0`（仅布尔/长度判断，未输出值），小眼睛按钮保持「显示 QQ 机器人 AppID / 显示 QQ 机器人 ClientSecret」且 `aria-pressed="false"`，无「已脱敏」等旧提示。
  - 点击浅色主题（等待 CSS 过渡稳定）截取设置页顶部全貌保存至 `.../chat-scratch/62704caab2162e4d9e6613fd8732e157/settings-qqbot-light.png`（974×739，`inputBg=oklch(1 0 0)`，两框圆点隐藏）；点击暗色主题截取保存至 `.../chat-scratch/62704caab2162e4d9e6613fd8732e157/settings-qqbot-dark.png`（974×739，`inputBg=oklch(0.2103 0.0059 285.89)`，两框圆点隐藏）。两张截图均目检确认无任何明文泄露、QQ 机器人配置卡片置顶完整、浅/暗双主题对比度与表单对齐一致。
  - 全程 `console.error=0`、`pageerror=0`、`exceptionThrown=0`、`Log error=0`、`HTTP>=400=0`、资源错误/`loadingFailed=0`。
- **收尾清理核实**：ego-browser 任务空间已 `finish({ keep: [] })` 并清理站点 Cookie/Storage；8091 进程已停止、端口空闲；`/tmp` 临时备份与日志/哈希文件已删除；`data/config.json` 已还原（`0600`、`hasAppId=true`、`hasClientSecret=true`、`hasAuthToken=true`、`channel.active="qqbot"`、`switcherEnabled=false`，仍命中 `.gitignore:90`）；`git status --short` 与验收前一致（仅原有阶段一改动 + 本 TODO 文档，无任何业务源码新增改动）；`.next` 生产构建产物保留。

## 三·补充、阶段 2B（模型配置真浏览器验收，已完成；负责：`claude` + `ego-browser`，复用既有 `.next` 生产产物，未重复单测/类型检查/构建）
- [x] 在阶段 1B 的 `.next` 生产产物上启动 8091 预览，真浏览器打开 `/settings`，核实 AI 聊天与语音回复 / TTS 卡片的全部已配置非密钥字段均以真实值明文回显，无旧「已脱敏 / 掩码」提示或空框误导
- [x] 核实 `ai.apiKey` 与 `tts.apiKey` 默认均为 `type="password"` 隐藏态，小眼睛按钮 `aria-label` 分别为「显示 AI API Key」「显示 TTS API Key」，点击后显示真实值且再次点击恢复隐藏；截图与日志绝不泄露任何真实凭据
- [x] 核实修改其他模型字段并保存时 API Key 保持不变；更新或清空 API Key 后刷新可真实回显对应结果且保存成功
- [x] 核实 AI / TTS 卡片在浅色与暗色双主题下视觉、对比度与表单对齐一致，浏览器错误采集为 0；验收后恢复真实本地配置、清理临时产物并停止 8091（保留 `.next` 供后续预览）

**阶段 2B 实测记录（2026-12-27，复用既有 `.next` 生产构建，未重复运行任何单测/类型检查/构建；零真实凭据明文输出）**
- **E2E-3（PASS）**：先备份真实 `data/config.json` 至 `/tmp/qqbot-settings-2b-backup.json`（`0600`，记录 SHA-256，零明文）并写入临时 dummy 配置（`channel.active="qqbot"`、`switcherEnabled=false`、`auth.token="e2e-2b-token-2026"`、`qqbot.appId="dummy-appid-2b"`、`clientSecret="dummy-secret-2b"`、`ai` 全字段 dummy、`tts.enabled=true` / `apiKey="dummy-tts-key-888"`，其余保留模板默认），以 `./node_modules/.bin/next start -p 8091` 启动。
  - `/settings` 未登录重定向至 `/login?from=%2Fsettings`；以 dummy Token 登录后核实：设置页 section 顺序为「消息通道 / AI 聊天 / 语音回复与 TTS / 好友请求 / 命令管理 / 平台认证 / 日志」。AI 卡片公开字段全部明文回显：API 地址 `https://dummy-ai.local/v1`、模型 `dummy-model-v1`、最大 Token `2048`、Temperature `0.6`、上下文轮数 `12`、系统提示词 `dummy system prompt`（与写入 dummy 值一致）；`ai.apiKey`（`#cfg-ai-api-key`）与 `tts.apiKey`（`#cfg-tts-api-key`）均默认 `type="password"` 且非空（长度 16/17），无旧「已脱敏 / 掩码不可查看」文案，AI/TTS 卡片均含「默认隐藏显示，点击右侧眼睛图标可查看或核对真实配置」提示。
  - 小眼睛交互：默认按钮 `aria-label` 为「显示 AI API Key」「显示 TTS API Key」且 `aria-pressed="false"`；点击 AI 小眼睛 → `type="text"`、值真实显示 `dummy-ai-key-999`、按钮变「隐藏 AI API Key / aria-pressed="true"」，再点恢复 `type="password"`（长度 16）；TTS 小眼睛同理显示 `dummy-tts-key-888`（长度 17）并恢复隐藏。
  - 保存回显：仅将模型名称改为 `dummy-model-v2` 点击「保存配置」→ `POST /api/config` 返回 `200`，页面出现成功 Toast「配置已保存 / Config updated, hot-reload triggered」；刷新 `/settings` 后 `model` 明文回显 `dummy-model-v2`，其余公开字段不变（`https://dummy-ai.local/v1`、`2048`、`0.6`、`12`、`dummy system prompt`），`ai.apiKey` / `tts.apiKey` 仍默认 `type="password"` 非空（16/17），点开各自小眼睛确认原 `dummy-ai-key-999` / `dummy-tts-key-888` 未丢失，再隐藏恢复。
  - 密钥更新/清空验证（覆盖 2B 第 3 条）：点开 AI 小眼睛将 `ai.apiKey` 更新为 `dummy-ai-key-updated-777` 并隐藏后保存 → 刷新点小眼睛回显新值；清空 `ai.apiKey` 为空字符串并保存 → 刷新后 `ai.apiKey` 为 `type="password"` 且长度 `0`（小眼睛显示为空，`tts.apiKey` 保持非空未受影响）；再写回 `dummy-ai-key-999` 保存刷新后恢复默认隐藏非空态。每次保存均出现成功 Toast 且 `POST /api/config` 为 `200`。
  - 全程错误采集：`console.error=0`、`pageerror=0`、`unhandledrejection=0`、`Log error=0`、`Runtime.exceptionThrown=0`、`Network.loadingFailed=0`、`HTTP>=400=0`。
- **E2E-4（PASS）**：停止 8091，将 `/tmp/qqbot-settings-2b-backup.json` 原样还原至 `data/config.json`（`0600`，SHA-256 与备份记录一致）并删除 `/tmp` 备份/哈希/pid/日志，重启 `./node_modules/.bin/next start -p 8091`。
  - `ego-browser` 先切至 `about:blank`，再对 `http://localhost:8091` 执行站点级 `Storage.clearDataForOrigin`（`cookies,local_storage,indexeddb,service_workers,cache_storage`，未触碰其他站点），访问 `/settings` 重定向 `/login?from=%2Fsettings`，脚本内静默读取真实 `auth.token` 登录（全程未输出任何凭据）。
  - **全程未点击任何小眼睛按钮**。DOM 布尔核实：AI 卡片公开字段（`baseUrl`、`model`、`maxTokens`、`temperature`、`maxContextRounds`、`systemPrompt`）均非空回显；`ai.apiKey` 与 `tts.apiKey` 均 `type="password"` 且 `value.length > 0`（仅输出布尔值，未输出任何字段值）；小眼睛按钮「显示 AI API Key / 显示 TTS API Key」存在且 `aria-pressed="false"`；无旧「已脱敏 / 掩码不可查看」文案；切主题与滚动后两 Key 仍为 `type="password"` 非空。
  - 截图（974×1000 视口，AI 聊天卡片居中完整可见：top=110 / bottom=890，卡片高 780）：
    - `.../chat-scratch/62704caab2162e4d9e6613fd8732e157/settings-ai-light.png`（浅色，`themeClass="light"`，卡片底色 `oklch(1 0 0)`，139,619 字节）
    - `.../chat-scratch/62704caab2162e4d9e6613fd8732e157/settings-ai-dark.png`（暗色，`themeClass="dark"`，卡片底色 `oklch(0.2103 0.0059 285.89)`，138,671 字节）
    - 目检两张截图：所有 API Key 输入框均以圆点隐藏、零密钥明文可见，公开模型信息与开关清晰展示，浅/暗双主题对比度与表单对齐一致。
  - 正式采集全程零报错：`console.error=0`、`pageerror=0`、`unhandledrejection=0`、`Log error=0`、`Runtime.exceptionThrown=0`、`Network.loadingFailed=0`、`HTTP>=400=0`。（说明：先前一次旧 dummy 会话标签在 8091 切回真实配置后，因 `AppShell` 每 30s 轮询 `/api/channel` 带上旧 Cookie 产生过 `401`，属测试切换配置造成的陈旧标签页假象；切至 `about:blank` 清站点数据后重新登录的正式采集为 0 错误。）
- **收尾清理核实**：`ego-browser` 任务空间已 `finish({ keep: [] })`（`closed`，关闭前已清理站点 Cookie/Storage）；8091 已停止且端口空闲；`/tmp/qqbot-*` 备份/哈希/pid/日志全部删除；`data/config.json` 已原样还原（`0600`，`hasAppId=true`、`hasClientSecret=true`、`hasAiKey=true`、`hasTtsKey=true`、`channel.active="qqbot"`、`switcherEnabled=false`、`dummyGone=true`，命中 `.gitignore:90`）；`.next` 生产产物保留；`git status --short` 与验收前一致（仅既有阶段一/1B 改动 + 本 TODO 文档，未修改任何业务源码）。

## 四、验收汇总与待合并 `main`
- [x] 阶段一代码、单测、类型检查、构建与本地配置同步核实完成
- [x] 阶段二真浏览器全链路验收与截图留证完成（2026-12-27）
- [x] 阶段 1B 模型配置真实回显、API Key 小眼睛、单测、类型检查、构建与完整本地配置静默同步完成（2026-12-27）
- [x] 阶段 2B 模型配置真浏览器验收完成（2026-12-27，E2E-3 与 E2E-4 均 PASS，双主题截图已留证）
- [x] 经老大确认后合并到 `main`（2026-12-27 经老大 8091 实机预览验收通过并合入本地 main（暂不 push））
