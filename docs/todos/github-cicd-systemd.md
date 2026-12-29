# GitHub CI/CD 与 systemd 部署重建 TODO

> 基线：本地最新 `main`（`3a77356`）切出的独立工作树；开发期间不 commit、不 push、不 merge，不触发远端 GitHub Actions，不触碰本机 8090 服务。

## 一、阶段一：CI/CD 与部署脚本实现及离线验证（codex）

- [x] 核实基线 HEAD 与本地 `refs/heads/main` 一致（`3a77356`）
- [x] 新增独立 CI 工作流 `.github/workflows/ci.yml`
- [x] 新增免服务器构建的自动部署工作流 `.github/workflows/deploy.yml`
- [x] 移除已废弃的 `.github/disabled-workflows/deploy.yml.disabled` 并在部署文档说明升级替换
- [x] 新增原子发布、数据保护、健康检查与自动回滚脚本 `scripts/deploy-release.sh`
- [x] 新增 2C2G 轻量 systemd 单元模板 `deploy/systemd/qqbot.service.template`
- [x] 新增中文上线手册 `docs/deploy-2c2g-systemd.md`
- [x] 同步更新 `README.md` 部署入口，移除已暂停/PM2 旧说明
- [x] 新增 `scripts/deploy-release.sh` 离线集成测试（隔离临时目录 + 本地 HTTP mock server）
- [x] YAML 解析与关键字段校验通过
- [x] `bash -n` / `bun run test` / `bunx tsc --noEmit` / `bun run build` 全部通过
- [x] 最终安全检查：无 commit/push/merge、无凭据输出、无临时文件残留

### 实测证据

验证日期：2026-12-29（本机 macOS arm64，bash 3.2.57，Node v22.23.2，Bun 1.3.14）。

```text
# 基线核对
$ git rev-parse HEAD
3a77356b1986bedd27f12ca9dbcb383e695e285f
$ git rev-parse refs/heads/main
3a77356b1986bedd27f12ca9dbcb383e695e285f

# 脚本语法
$ bash -n scripts/deploy-release.sh && bash -n scripts/send-test-message.sh
bash -n: OK

# YAML 与工作流契约
js-yaml syntax + workflow contract: OK
PyYAML syntax: OK (.github/workflows/ci.yml)
PyYAML syntax: OK (.github/workflows/deploy.yml)
workflow run-block bash -n: 14 blocks OK

# TypeScript
$ bunx tsc --noEmit
exit 0（无诊断输出）

# 全量单测
$ bun run test
Test Files  76 passed (76)
Tests       948 passed (948)
✓ src/lib/__tests__/deploy-release.test.ts (4 tests)

# 生产构建
$ bun run build
exit 0；Compiled successfully；Generating static pages (26/26)；.next 保留
```

- `src/lib/__tests__/deploy-release.test.ts` 在隔离临时目录并使用随机端口 HTTP mock 实测：首次发布成功且 `shared/data/config.json`、`shared/data/napcat.db`、`shared/data/memories/u1/MEMORY.md` 内容完整保留；二次发布健康检查返回 503 时自动回滚 `current` 到 v1、重启命令被再次调用且退出码非 0；连续发布 5 个版本并按 `--keep-releases 3` 只保留最近 3 个；`--keep-releases 1` 时仍保留当前与上一个回滚版本。
- 模拟 `deploy.yml` 白名单打包后，归档顶层仅为 `.next/`、`public/`、`src/`、`scripts/`、`deploy/`、`package.json`、`bun.lock`、`next.config.ts`、`tsconfig.json`；检查确认不含 `data/`、`docs/`、`node_modules/`、`.git/`、`.env*`。临时归档和临时目录已清理。
- 最终安全检查：`HEAD` 仍为 `3a77356`，未执行 `git commit`、`git push`、`git merge`，未触发远端 GitHub Actions，未触碰本机 8090 服务，未读取或打印任何真实配置/密钥内容，测试临时目录无残留。

## 二、阶段二：独立全链路验收（claude）

- [x] E2E-1 Workflow 契约与安全审计：无硬编码密钥、无打印 Secrets；`deploy.yml` 白名单打包排除 `data/`、`.env*`、`.git/`、`node_modules/`；`qqbot.service.template` 含 `NODE_ENV=production`、`WorkingDirectory=/opt/qqbot/current`、`MemoryMax=1536M`、`Restart=on-failure`
- [x] E2E-2 真实白名单打包 + 隔离沙箱首次发布 + 真实 8092 健康检查：退出码 0、无 `unbound variable`、`current -> releases/v1`、`releases/v1/data -> shared/data`、`/login` HTTP 200、持久化数据字节级完好
- [x] E2E-3 故障版本发布自动回滚：健康检查超时后自动切回 `releases/v1` 并重启恢复 8092 HTTP 200；脚本非 0 退出并打印回滚日志；`shared/data` 完好无损
- [x] E2E-4 版本保留与清理策略：`--keep-releases 2` 下旧版本被清理，当前版本与上一版本受保护不被误删
- [x] 沙箱验收后彻底清理：停止 8092 及临时进程、删除 `/tmp/cicd-e2e-*`、8092 空闲、8090 未受影响、`git status --short` 仅更新本 TODO 文档
- [x] 未重复阶段一测试/构建，未修改任何业务源码、workflow、脚本或单测代码，未触碰真实配置/密钥，未触发远端 Actions

### 阶段二实测记录（2026-12-29，独立 `claude` E2E）

执行环境：本机 macOS arm64，默认 `/bin/bash` 3.2.57（所有脚本调用均以 `env -u LC_ALL LANG=C.UTF-8 /bin/bash` 执行）；直接复用阶段一保留的 `.next` 生产构建，**未运行** `bun run test` / `vitest` / `bunx tsc --noEmit` / `bun run build`。

```text
# E2E-1 静态审计
- .github/disabled-workflows/deploy.yml.disabled 已删除（目录不存在）
- ci.yml / deploy.yml：无硬编码密钥；grep 密钥关键字仅匹配 secrets.* 引用与缺失检查提示，
  无 echo/printf 输出 Secrets 内容；deploy.yml 仅将 DEPLOY_SSH_KEY 写入 ~/.ssh/qqbot_deploy
- deploy.yml 打包步骤白名单仅复制：.next、src、scripts、deploy、package.json、bun.lock、
  next.config.ts、tsconfig.json、public（若存在），并在打包后校验禁止 data/docs/node_modules/.git/.env 路径
- deploy/systemd/qqbot.service.template：13 行 NODE_ENV=production、18 行 WorkingDirectory=/opt/qqbot/current、
  21 行 Restart=on-failure、24 行 MemoryMax=1536M

# E2E-2 沙箱首次发布（/tmp/cicd-e2e-sandbox，端口 8092）
$ /bin/bash scripts/deploy-release.sh --deploy-root /tmp/cicd-e2e-sandbox \
    --release-dir /tmp/cicd-e2e-sandbox/releases/v1 \
    --health-url http://127.0.0.1:8092/login \
    --restart-cmd "bash /tmp/cicd-e2e-tools/restart-8092.sh" --health-timeout 30
[deploy] data 已链接到持久化目录: /tmp/cicd-e2e-sandbox/releases/v1/data -> /tmp/cicd-e2e-sandbox/shared/data
[deploy] 原子切换 current -> /tmp/cicd-e2e-sandbox/releases/v1
[deploy] 执行重启命令: qqbot
[deploy] 健康检查通过: http://127.0.0.1:8092/login -> HTTP 200
[deploy] 发布成功，current -> /tmp/cicd-e2e-sandbox/releases/v1
EXIT_CODE=0
- 归档顶层：.next/ bun.lock deploy/ next.config.ts package.json public/ scripts/ src/ tsconfig.json
- tar 列表禁用路径扫描：NONE（0 命中 data/.env*/.git/node_modules/docs），归档大小 40M
- current -> /tmp/cicd-e2e-sandbox/releases/v1
- releases/v1/data -> /tmp/cicd-e2e-sandbox/shared/data
- curl /login -> HTTP 200
- shasum -a 256 -c：config.json OK、memories/user_a/MEMORY.md OK、napcat.db OK
  （MEMORY.md 内容仍为 sentinel-memory-v1）

# E2E-3 故障版本自动回滚
准备 releases/v2-bad（本地 stub 服务在 8092 固定返回 HTTP 500），执行：
$ /bin/bash scripts/deploy-release.sh ... --release-dir .../releases/v2-bad \
    --health-url http://127.0.0.1:8092/login --health-timeout 4
[deploy] 记录上一个版本用于回滚: /tmp/cicd-e2e-sandbox/releases/v1
[deploy] 原子切换 current -> /tmp/cicd-e2e-sandbox/releases/v2-bad
[deploy] 执行重启命令: qqbot
[deploy] WARN: 健康检查超时（4s），最后状态码: 500
[deploy] WARN: 发布失败: 健康检查未返回 HTTP 200
[deploy] WARN: 自动回滚 current -> /tmp/cicd-e2e-sandbox/releases/v1
[deploy] WARN: 回滚后服务已重新执行重启命令
EXIT_CODE=1
- 回滚后 current -> /tmp/cicd-e2e-sandbox/releases/v1
- 回滚后 curl /login -> HTTP 200
- shasum -a 256 -c：config.json OK、memories/user_a/MEMORY.md OK、napcat.db OK
- 观察：失败版本目录 releases/v2-bad 保留在 releases/ 下（脚本成功时才执行旧版本清理），
  其 data 软链指向 shared/data，未写入或破坏任何持久化数据

# E2E-4 版本保留与清理（--keep-releases 2）
预置：v1（当前版本，mtime 2026-01-01）、old-a（12-10）、old-b（12-11）、old-c（12-12）、
v6（由 v1 复制的新版本），执行 v6 发布（--keep-releases 2）：
$ /bin/bash scripts/deploy-release.sh ... --release-dir .../releases/v6 \
    --health-url http://127.0.0.1:8092/login --health-timeout 15 --keep-releases 2
[deploy] 记录上一个版本用于回滚: /tmp/cicd-e2e-sandbox/releases/v1
[deploy] 健康检查通过: http://127.0.0.1:8092/login -> HTTP 200
[deploy] 清理旧版本: /private/tmp/cicd-e2e-sandbox/releases/old-b
[deploy] 清理旧版本: /private/tmp/cicd-e2e-sandbox/releases/old-a
[deploy] 发布成功，current -> /tmp/cicd-e2e-sandbox/releases/v6
EXIT_CODE=0
- 剩余 releases：old-c、v1、v6；current -> releases/v6；curl /login -> HTTP 200
- 当前版本 v6 保留；上一版本 v1 虽 mtime 最早（排名靠后）仍受保护未被清理；
  按 mtime 最新的 old-c 占据 top-K 席位保留；old-a、old-b 被正确清理

# 清理核实
- 已停止 8092 沙箱进程；8092 无监听（8092 free）
- 已删除 /tmp/cicd-e2e-sandbox、/tmp/cicd-e2e-tools 与临时 stage 目录：无 /tmp/cicd-e2e-* 残留
- 8090 常驻监听进程 PID 84795 全程未受影响
- git status --short 与阶段二开始前一致（仅 docs/todos/github-cicd-systemd.md 内容更新），
  未修改任何业务源码、workflow、脚本或单测代码，未读取真实配置/密钥
```

- 备注：演练使用的哑 `shared/data/napcat.db` 为哨兵文本文件而非真实 SQLite，Next 应用日志出现 `SQLITE_NOTADB` 告警属预期（不影响 `/login` 返回 HTTP 200 及字节级完整性校验）。
- 阶段二结论：E2E-1 至 E2E-4 全部 PASS，未发现需修复缺陷。
