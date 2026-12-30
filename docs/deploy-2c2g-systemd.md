# 2C2G 云服务器无 Docker 部署手册（GitHub Actions + 用户级 systemd）

本手册面向 2 核 2G 内存的 Linux 云服务器，使用 GitHub Actions 完成构建、测试和打包，服务器只负责安装生产依赖、原子切换版本和重启用户级 systemd 服务。**服务器不执行 `next build`，服务激活全程不需要 `sudo`。**

原 `.github/disabled-workflows/deploy.yml.disabled` 已升级并替换为 `.github/workflows/deploy.yml`：新流程改为“Runner 构建发布包 → SSH 上传 → 服务器安装生产依赖 → 原子切换 + 用户级 systemd 自动安装/重启 + 健康检查 + 自动回滚”，不再使用 PM2、服务器 `git pull`、服务器原地构建或系统级 unit。

## 1. 部署架构

```text
GitHub Actions (ubuntu-latest)
  CI（pull_request / 手动触发）: bun install / tsc / test / build
  Deploy verify-and-build（push main / 手动触发）: 同上，并打包 qqbot-release.tar.gz（artifact）
          │ SSH / SCP
          ▼
2C2G Linux 服务器 <DEPLOY_PATH>（示例 /home/wuxidixi/qqbot）
  releases/<utc-timestamp>-<run-id>-<attempt>-<sha>/  每次发布目录
  current -> releases/<release-id>                    当前版本软链
  shared/data/                                        唯一持久化数据目录
    config.json / napcat.db* / memories/ / logs/
  ~/.config/systemd/user/<service>.service           发布脚本自动渲染的用户级 unit
```

发布包只按白名单包含 `.next/`、`public/`、`src/`、`scripts/`、`deploy/`、`package.json`、`bun.lock`、`next.config.mjs`、`tsconfig.json`，严格排除 `data/`、`.env*`、`.git/`、`node_modules/`、`docs/`。服务器收到新版本后执行：

1. `bun install --production --frozen-lockfile`（按服务器 Node 22 / glibc 安装匹配的 `better-sqlite3` 原生依赖，不安装 TypeScript 等 devDependencies）。
2. `scripts/deploy-release.sh` 将 `<release>/data` 软链到 `<DEPLOY_PATH>/shared/data`；不会覆盖或清空已有配置、SQLite、记忆和日志。
3. 使用临时软链 + `rename` 原子切换 `<DEPLOY_PATH>/current`。
4. 未传 `--restart-cmd` 且 systemd 作用域为 `user` 时，自动从当前 release 的 `deploy/systemd/qqbot.service.template` 渲染 `~/.config/systemd/user/<service>.service`，再执行 `systemctl --user daemon-reload && systemctl --user enable <service>.service && systemctl --user restart <service>.service`；服务直接运行 `bun run start`，不再在云端触发 `bun run build`。
5. 轮询 `http://127.0.0.1:8090/login` 直到 HTTP 200；健康检查失败时自动把 `current` 切回上一个版本，并再次执行 `systemctl --user restart <service>.service`。成功时只保留最近 5 个 release（当前版本和上一个回滚版本始终受保护）。

## 2. 首次服务器初始化

以下命令以 Ubuntu 22.04/24.04、`DEPLOY_USER=wuxidixi`、`DEPLOY_PATH=/home/wuxidixi/qqbot`、`DEPLOY_SERVICE_NAME=qqbot` 为例。部署 SSH 账号同时是用户级 systemd 服务的运行账号，因此无需创建独立的 `qqbot` 系统账号、无需配置 `sudoers`，也不需要手工创建 `/etc/systemd/system/qqbot.service`。

### 2.1 安装系统依赖、Node 22 与 Bun

服务器必须安装系统级 Node.js 22（原生模块 ABI 需要），并预装与 GitHub Actions 一致的 Bun `1.3.14`。服务器不需要安装 Git 或 Docker。系统软件安装可能需要管理员权限，但后续发布和服务重启不使用 `sudo`。

```bash
sudo apt-get update
sudo apt-get install -y curl ca-certificates
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs build-essential python3 tar gzip openssh-server
node -v   # 必须为 v22.x
```

安装 Bun 并确保 `/usr/local/bin/bun` 可供非交互 SSH 使用：

```bash
curl -fsSL https://bun.sh/install | bash -s "bun-v1.3.14"
sudo ln -sf "${HOME}/.bun/bin/bun" /usr/local/bin/bun
bun --version   # 必须为 1.3.14
```

### 2.2 启用用户级 systemd 与创建部署目录

用户级 systemd 需要启用 linger，确保用户退出登录后服务仍继续运行。部署脚本会在非交互 SSH 中自动补齐 `XDG_RUNTIME_DIR` 和 `DBUS_SESSION_BUS_ADDRESS`；服务器只需预先启用 linger。

```bash
loginctl show-user "${USER}" -p Linger
# 期望输出 Linger=yes；若未启用，由管理员执行一次：
# sudo loginctl enable-linger "${USER}"

mkdir -p /home/wuxidixi/qqbot/releases \
  /home/wuxidixi/qqbot/shared/data/logs \
  /home/wuxidixi/qqbot/shared/data/memories
```

### 2.3 配置 SSH 公钥

在本地生成专用 ed25519 密钥（文件名只是示例，私钥内容只能粘贴到 GitHub Secret，不得提交或输出到日志）：

```bash
ssh-keygen -t ed25519 -C "github-actions-qqbot" -f ./qqbot-deploy-key
```

将公钥加入服务器部署账号（示例 `wuxidixi`）的 `~/.ssh/authorized_keys`，把私钥完整内容保存为 GitHub Secret `DEPLOY_SSH_KEY`；随后妥善保管或删除本地临时私钥，不要把私钥放进仓库。

### 2.4 初始化持久化配置

创建空的 `config.json` 并设置为仅当前部署账号可读写，再按 `docs/configuration.md` 填入真实配置。不要在终端日志、提交记录或文档中粘贴配置内容。

```bash
install -m 0600 /dev/null /home/wuxidixi/qqbot/shared/data/config.json
"${EDITOR:-nano}" /home/wuxidixi/qqbot/shared/data/config.json
```

`shared/data` 中的 `config.json`、`napcat.db*`、`memories/`、`logs/` 是唯一生产数据源。发布脚本只创建缺失目录和软链，不复制、不覆盖、不删除这些内容。

### 2.5 用户级 systemd 自动安装与启动

不需要手工复制 unit，也不需要使用 `sudo`。首次执行 `scripts/deploy-release.sh` 时会自动完成：

1. 导出默认的 `XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"` 和 `DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=${XDG_RUNTIME_DIR}/bus}"`。
2. 读取当前 release 内的 `deploy/systemd/qqbot.service.template`，将 `__DEPLOY_DIR__` 替换为规范化后的部署根目录、`__PORT__` 替换为 `8090`。
3. 创建 `~/.config/systemd/user`，仅在 unit 不存在或内容变化时写入 `~/.config/systemd/user/<service>.service`。
4. 免 `sudo` 执行 `systemctl --user daemon-reload`、`systemctl --user enable <service>.service` 和 `systemctl --user restart <service>.service`。
5. 健康检查失败回滚时同样使用 `systemctl --user restart <service>.service` 恢复旧版本。

模板默认配置：

- 用户级 unit，无 `User=` / `Group=`，安装目标为 `WantedBy=default.target`
- `Environment=PATH=/usr/local/bin:/usr/bin:/bin`
- `Environment=NODE_ENV=production`
- `Environment=TZ=Asia/Shanghai`
- `Environment=PORT=8090`
- `WorkingDirectory=<DEPLOY_PATH>/current`
- `ExecStart=/usr/local/bin/bun run start`
- `Restart=always`、`RestartSec=3`、`TimeoutStopSec=30`、`MemoryMax=1536M`
- 可选调试开关：取消 `# Environment=NAPCAT_OUTBOUND_DRY_RUN=1` 的注释后，出站消息只写日志、不实际发送；排查完成后务必恢复注释并重启服务。

云端只消费 GitHub Runner 预构建的 `.next`，严禁在 systemd 启动时再次执行 `next build`。配置文件名使用 `next.config.mjs` 而非 `next.config.ts`，避免 Next.js 在加载 TypeScript 配置时因缺少 `typescript` 而尝试安装依赖。

首次部署前不要手动执行 `systemctl --user start qqbot.service`，因为此时 `current` 尚不存在；第一次发布脚本会先切换 `current`，再自动安装 unit、启用并重启服务。

## 3. 配置 GitHub Secrets

在仓库 `Settings → Secrets and variables → Actions` 添加以下 Secrets：

| Secret | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `DEPLOY_HOST` | 是 | 无 | 服务器 IP 或域名 |
| `DEPLOY_PORT` | 否 | `22` | SSH 端口 |
| `DEPLOY_USER` | 是 | 无 | SSH 发布账号兼用户级服务运行账号（示例 `wuxidixi`），无需 `sudo` |
| `DEPLOY_SSH_KEY` | 是 | 无 | 对应公钥的 SSH 私钥全文 |
| `DEPLOY_PATH` | 否 | `/opt/qqbot` | 服务器部署根目录，必须为绝对路径且不含空格；火山云实例可设为 `/home/wuxidixi/qqbot` |
| `DEPLOY_SERVICE_NAME` | 否 | `qqbot` | 用户级 systemd 服务名 |

GitHub 工作流还会把 `DEPLOY_HOST`、`DEPLOY_PORT`、`DEPLOY_USER`、`DEPLOY_PATH` 和 `DEPLOY_SERVICE_NAME` 限制为安全格式；请勿在 Secret 中放入换行、引号或额外命令。Deploy 的远程激活步骤会显式传入 `--systemd-scope user`，不要求 `sudo`。

## 4. 触发发布与手动触发

- **自动发布**：推送到 `main` 后仅触发 `.github/workflows/deploy.yml`，先执行 `verify-and-build`，全部通过后才进入 `deploy`，不再额外触发独立 CI。
- **手动发布**：在 GitHub 仓库进入 `Actions → Deploy → Run workflow`，分支选择 `main`，点击运行。`deploy` Job 仅允许从 `main` 发布。
- **独立 CI**：`.github/workflows/ci.yml` 仅在指向 `main` 的 `pull_request` 和手动触发（`workflow_dispatch`）时执行安装、脚本语法检查、TypeScript 检查、全量测试和构建；同一分支的新提交会取消旧 CI。推送 `main` 不再触发 CI，避免与 Deploy 的 `verify-and-build` 重复跑测试和构建。
- `deploy` 的 `verify-and-build` 同样会执行上述门禁，并将白名单发布包作为 artifact 传给部署 Job；部署 Job 不会在服务器上执行测试或构建。

## 5. 手动回滚与排查

### 5.1 手动回滚

自动健康检查失败时脚本已经会自动回滚。若上线后发现业务问题，可手动切回上一个 release（以下示例使用 `/home/wuxidixi/qqbot`）：

```bash
ls -1dt /home/wuxidixi/qqbot/releases/*/
```

选定要回滚的 release（示例 `<release-id>`）后原子切换并重启。非交互 shell 中如未设置用户级 systemd 环境，先导出默认值：

```bash
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=${XDG_RUNTIME_DIR}/bus}"

ln -sfn /home/wuxidixi/qqbot/releases/<release-id> /home/wuxidixi/qqbot/.current.next
mv -Tf /home/wuxidixi/qqbot/.current.next /home/wuxidixi/qqbot/current
systemctl --user restart qqbot.service
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8090/login
```

健康检查应输出 `200`。回滚只切换代码版本，不会回滚或覆盖 `shared/data`；若新版本包含不兼容的数据迁移，请先备份并人工评估。

### 5.2 检查状态

```bash
readlink -f /home/wuxidixi/qqbot/current
ls -1dt /home/wuxidixi/qqbot/releases/*/ | head -n 10
systemctl --user status qqbot.service --no-pager
journalctl --user -u qqbot.service -n 200 --no-pager
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8090/login
```

如需在服务器手工执行发布脚本（通常由 GitHub Actions 调用），以部署账号运行即可，无需 `sudo`：

```bash
cd /home/wuxidixi/qqbot/current
bash scripts/deploy-release.sh \
  --deploy-root /home/wuxidixi/qqbot \
  --release-dir /home/wuxidixi/qqbot/releases/<release-id> \
  --service-name qqbot \
  --systemd-scope user \
  --health-url http://127.0.0.1:8090/login \
  --keep-releases 5 \
  --health-timeout 30
```

`--restart-cmd` 仍可用于覆盖默认重启命令；`--systemd-scope system`（或 `SYSTEMD_SCOPE=system`）保留旧的系统级兼容路径。若 `systemctl --user` 提示无法连接总线，请检查 linger 是否启用以及上述两个环境变量是否正确。排障时请勿打印 `data/config.json`、SSH 私钥或其他密钥内容。
