# 2C2G 云服务器无 Docker 部署手册（GitHub Actions + systemd）

本手册面向 2 核 2G 内存的 Linux 云服务器，使用 GitHub Actions 完成构建、测试和打包，服务器只负责安装生产依赖、原子切换版本和重启 systemd 服务，**不在服务器上执行 `next build`**，避免构建阶段 OOM 和 `git pull` 分叉问题。

原 `.github/disabled-workflows/deploy.yml.disabled` 已升级并替换为 `.github/workflows/deploy.yml`：新流程改为“Runner 构建发布包 → SSH 上传 → 服务器安装生产依赖 → 原子切换 + 健康检查 + 自动回滚”，不再使用 PM2、服务器 `git pull` 或服务器原地构建。

## 1. 部署架构

```text
GitHub Actions (ubuntu-latest)
  CI（pull_request / 手动触发）: bun install / tsc / test / build
  Deploy verify-and-build（push main / 手动触发）: 同上，并打包 qqbot-release.tar.gz（artifact）
          │ SSH / SCP
          ▼
2C2G Linux 服务器 /opt/qqbot
  releases/<utc-timestamp>-<run-id>-<attempt>-<sha>/  每次发布目录
  current -> releases/<release-id>                    当前版本软链
  shared/data/                                        唯一持久化数据目录
    config.json / napcat.db* / memories/ / logs/
```

发布包只按白名单包含 `.next/`、`public/`、`src/`、`scripts/`、`deploy/`、`package.json`、`bun.lock`、`next.config.ts`、`tsconfig.json`，严格排除 `data/`、`.env*`、`.git/`、`node_modules/`、`docs/`。服务器收到新版本后执行：

1. `bun install --production --frozen-lockfile`（按服务器 Node 22 / glibc 安装匹配的 `better-sqlite3` 原生依赖）。
2. `scripts/deploy-release.sh` 将 `<release>/data` 软链到 `/opt/qqbot/shared/data`；不会覆盖或清空已有配置、SQLite、记忆和日志。
3. 使用临时软链 + `rename` 原子切换 `/opt/qqbot/current`。
4. `sudo systemctl restart qqbot`，轮询 `http://127.0.0.1:8090/login` 直到 HTTP 200。
5. 健康检查失败时自动把 `current` 切回上一个版本并再次重启；成功时只保留最近 5 个 release（当前版本和上一个回滚版本始终受保护）。

## 2. 首次服务器初始化

以下命令以 Ubuntu 22.04/24.04、`DEPLOY_PATH=/opt/qqbot`、`DEPLOY_USER=deploy`、`DEPLOY_SERVICE_NAME=qqbot` 为例。若使用其他路径、账号或服务名，请同步修改系统配置、systemd 模板、sudoers 和 GitHub Secrets。

### 2.1 安装系统依赖、Node 22 与 Bun

服务器必须安装系统级 Node.js 22（原生模块 ABI 需要），并预装与 GitHub Actions 一致的 Bun `1.3.14`。服务器不需要安装 Git 或 Docker。

```bash
sudo apt-get update
sudo apt-get install -y curl ca-certificates
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs build-essential python3 tar gzip openssh-server
node -v   # 必须为 v22.x
```

以部署 SSH 账号（示例 `deploy`）安装 Bun 并暴露到非交互 SSH 的 PATH：

```bash
curl -fsSL https://bun.sh/install | bash -s "bun-v1.3.14"
sudo ln -sf "${HOME}/.bun/bin/bun" /usr/local/bin/bun
bun --version   # 必须为 1.3.14
```

### 2.2 创建低权限账号和目录

`deploy` 负责 SSH 发布；`qqbot` 是运行服务的无登录系统账号。`/opt/qqbot` 使用 `deploy:qqbot` 和 setgid，确保两个账号都能按需读写共享目录。

```bash
sudo groupadd --system qqbot
sudo useradd --system --gid qqbot --home-dir /opt/qqbot --shell /usr/sbin/nologin qqbot
sudo useradd --create-home --shell /bin/bash deploy
sudo usermod -aG qqbot deploy

sudo install -d -o deploy -g qqbot -m 2775 /opt/qqbot
sudo install -d -o deploy -g qqbot -m 2775 /opt/qqbot/releases
sudo install -d -o deploy -g qqbot -m 2775 \
  /opt/qqbot/shared \
  /opt/qqbot/shared/data \
  /opt/qqbot/shared/data/logs \
  /opt/qqbot/shared/data/memories
```

允许 `deploy` 免密执行仅限该服务的重启命令（`sudoers` 中必须使用服务器上 `command -v systemctl` 的实际路径，Ubuntu 通常为 `/usr/bin/systemctl`）：

```bash
echo 'deploy ALL=(root) NOPASSWD: /usr/bin/systemctl restart qqbot' | \
  sudo tee /etc/sudoers.d/qqbot-deploy >/dev/null
sudo chmod 440 /etc/sudoers.d/qqbot-deploy
sudo visudo -c
```

### 2.3 配置 SSH 公钥

在本地生成专用 ed25519 密钥（文件名只是示例，私钥内容只能粘贴到 GitHub Secret，不得提交或输出到日志）：

```bash
ssh-keygen -t ed25519 -C "github-actions-qqbot" -f ./qqbot-deploy-key
```

将公钥加入服务器 `deploy` 用户的 `~/.ssh/authorized_keys`，把私钥完整内容保存为 GitHub Secret `DEPLOY_SSH_KEY`；随后妥善保管或删除本地临时私钥，不要把私钥放进仓库。

### 2.4 初始化持久化配置

先创建空的 `config.json` 并设置仅部署账号和服务组可读写，再按 `docs/configuration.md` 填入真实配置。不要在终端日志、提交记录或文档中粘贴配置内容。

```bash
sudo install -o deploy -g qqbot -m 0660 /dev/null /opt/qqbot/shared/data/config.json
sudo -u deploy "${EDITOR:-nano}" /opt/qqbot/shared/data/config.json
```

`shared/data` 中的 `config.json`、`napcat.db*`、`memories/`、`logs/` 是唯一生产数据源。发布脚本只创建缺失目录和软链，不复制、不覆盖、不删除这些内容。

### 2.5 安装 systemd 服务

将模板中的 `User`/`Group`、`WorkingDirectory`、`ExecStart` 调整为实际账号和服务名后安装：

```bash
scp deploy/systemd/qqbot.service.template <admin>@<server>:/tmp/qqbot.service.template
ssh <admin>@<server> 'sudo install -m 0644 /tmp/qqbot.service.template /etc/systemd/system/qqbot.service && sudo systemctl daemon-reload && sudo systemctl enable qqbot'
```

模板默认配置：

- `NODE_ENV=production`
- `WorkingDirectory=/opt/qqbot/current`
- `ExecStart=/usr/bin/node /opt/qqbot/current/node_modules/.bin/next start -p 8090`
- `Restart=on-failure`、`RestartSec=5`、`MemoryMax=1536M`
- 可选调试开关：取消 `# Environment=NAPCAT_OUTBOUND_DRY_RUN=1` 的注释后，出站消息只写日志、不实际发送；排查完成后务必恢复注释并重启服务。

首次部署前不要手动 `systemctl start qqbot`，因为此时 `current` 尚不存在；第一次发布成功后的健康检查会自动启动并校验服务。

## 3. 配置 GitHub Secrets

在仓库 `Settings → Secrets and variables → Actions` 添加以下 Secrets：

| Secret | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `DEPLOY_HOST` | 是 | 无 | 服务器 IP 或域名 |
| `DEPLOY_PORT` | 否 | `22` | SSH 端口 |
| `DEPLOY_USER` | 是 | 无 | SSH 发布账号（示例 `deploy`），需要重启服务的 sudo 权限 |
| `DEPLOY_SSH_KEY` | 是 | 无 | 对应公钥的 SSH 私钥全文 |
| `DEPLOY_PATH` | 否 | `/opt/qqbot` | 服务器部署根目录，必须为绝对路径且不含空格 |
| `DEPLOY_SERVICE_NAME` | 否 | `qqbot` | systemd 服务名 |

GitHub 工作流还会把 `DEPLOY_HOST`、`DEPLOY_PORT`、`DEPLOY_USER`、`DEPLOY_PATH` 和 `DEPLOY_SERVICE_NAME` 限制为安全格式；请勿在 Secret 中放入换行、引号或额外命令。

## 4. 触发发布与手动触发

- **自动发布**：推送到 `main` 后仅触发 `.github/workflows/deploy.yml`，先执行 `verify-and-build`，全部通过后才进入 `deploy`，不再额外触发独立 CI。
- **手动发布**：在 GitHub 仓库进入 `Actions → Deploy → Run workflow`，分支选择 `main`，点击运行。`deploy` Job 仅允许从 `main` 发布。
- **独立 CI**：`.github/workflows/ci.yml` 仅在指向 `main` 的 `pull_request` 和手动触发（`workflow_dispatch`）时执行安装、脚本语法检查、TypeScript 检查、全量测试和构建；同一分支的新提交会取消旧 CI。推送 `main` 不再触发 CI，避免与 Deploy 的 `verify-and-build` 重复跑测试和构建。
- `deploy` 的 `verify-and-build` 同样会执行上述门禁，并将白名单发布包作为 artifact 传给部署 Job；部署 Job 不会在服务器上执行测试或构建。

## 5. 手动回滚与排查

### 5.1 手动回滚

自动健康检查失败时脚本已经会自动回滚。若上线后发现业务问题，可手动切回上一个 release：

```bash
ls -1dt /opt/qqbot/releases/*/
```

选定要回滚的 release（示例 `<release-id>`）后原子切换并重启：

```bash
ln -sfn /opt/qqbot/releases/<release-id> /opt/qqbot/.current.next
mv -Tf /opt/qqbot/.current.next /opt/qqbot/current
sudo systemctl restart qqbot
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8090/login
```

健康检查应输出 `200`。回滚只切换代码版本，不会回滚或覆盖 `shared/data`；若新版本包含不兼容的数据迁移，请先备份并人工评估。

### 5.2 检查状态

```bash
readlink -f /opt/qqbot/current
ls -1dt /opt/qqbot/releases/*/ | head -n 10
sudo systemctl status qqbot --no-pager
sudo journalctl -u qqbot -n 200 --no-pager
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8090/login
```

如需在服务器手工执行发布脚本（通常由 GitHub Actions 调用）：

```bash
cd /opt/qqbot/current
sudo -u deploy bash scripts/deploy-release.sh \
  --deploy-root /opt/qqbot \
  --release-dir /opt/qqbot/releases/<release-id> \
  --service-name qqbot \
  --health-url http://127.0.0.1:8090/login \
  --keep-releases 5 \
  --health-timeout 30 \
  --restart-cmd 'sudo systemctl restart qqbot'
```

排障时请勿打印 `data/config.json`、SSH 私钥或其他密钥内容。
