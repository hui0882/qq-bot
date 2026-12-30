#!/usr/bin/env bash

# 原子发布 / 健康检查 / 自动回滚脚本
# 适用于无 Docker 的低配 Linux 服务器，同时兼容 macOS bash 3.2 做本地离线演练。

set -euo pipefail

DEPLOY_ROOT="/opt/qqbot"
RELEASE_DIR=""
SERVICE_NAME="qqbot"
SERVICE_PORT="8090"
HEALTH_URL="http://127.0.0.1:8090/login"
KEEP_RELEASES="5"
HEALTH_TIMEOUT="30"
RESTART_CMD=""
RESTART_CMD_SET="0"
SYSTEMD_SCOPE="${SYSTEMD_SCOPE:-user}"

log() {
  printf '[deploy] %s\n' "${1}"
}

warn() {
  printf '[deploy] WARN: %s\n' "${1}" >&2
}

fail() {
  printf '[deploy] ERROR: %s\n' "${1}" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
用法:
  scripts/deploy-release.sh --release-dir <dir> [选项]

必填参数:
  --release-dir <dir>        已解压并安装好依赖的新版本目录

可选参数:
  --deploy-root <dir>        部署根目录（默认: /opt/qqbot）
  --service-name <name>      systemd 服务名（默认: qqbot）
  --health-url <url>         健康检查地址（默认: http://127.0.0.1:8090/login）
  --keep-releases <n>        成功发布后保留的最近版本数（默认: 5）
  --health-timeout <sec>     健康检查超时秒数（默认: 30）
  --systemd-scope <scope>    systemd 作用域: user|system（默认: user，可用 SYSTEMD_SCOPE）
  --restart-cmd <cmd>        覆盖重启命令（默认: user 自动安装并重启用户级服务；system 使用 sudo systemctl restart）
  -h, --help                 显示帮助

目录约定:
  <deploy-root>/releases/<release-id>   每次发布的版本目录
  <deploy-root>/shared/data/            持久化数据（config、SQLite、memories、logs）
  <deploy-root>/current                 指向当前版本目录的软链
USAGE
}

require_value() {
  local option="${1}"
  local count="${2}"
  if [[ "${count}" -lt 2 ]]; then
    fail "${option} 需要一个参数"
  fi
}

while [[ ${#} -gt 0 ]]; do
  case "${1:-}" in
    --deploy-root)
      require_value "${1}" "${#}"
      DEPLOY_ROOT="${2}"
      shift 2
      ;;
    --deploy-root=*)
      DEPLOY_ROOT="${1#*=}"
      shift
      ;;
    --release-dir)
      require_value "${1}" "${#}"
      RELEASE_DIR="${2}"
      shift 2
      ;;
    --release-dir=*)
      RELEASE_DIR="${1#*=}"
      shift
      ;;
    --service-name)
      require_value "${1}" "${#}"
      SERVICE_NAME="${2}"
      shift 2
      ;;
    --service-name=*)
      SERVICE_NAME="${1#*=}"
      shift
      ;;
    --health-url)
      require_value "${1}" "${#}"
      HEALTH_URL="${2}"
      shift 2
      ;;
    --health-url=*)
      HEALTH_URL="${1#*=}"
      shift
      ;;
    --keep-releases)
      require_value "${1}" "${#}"
      KEEP_RELEASES="${2}"
      shift 2
      ;;
    --keep-releases=*)
      KEEP_RELEASES="${1#*=}"
      shift
      ;;
    --health-timeout)
      require_value "${1}" "${#}"
      HEALTH_TIMEOUT="${2}"
      shift 2
      ;;
    --health-timeout=*)
      HEALTH_TIMEOUT="${1#*=}"
      shift
      ;;
    --restart-cmd)
      require_value "${1}" "${#}"
      RESTART_CMD="${2}"
      RESTART_CMD_SET="1"
      shift 2
      ;;
    --restart-cmd=*)
      RESTART_CMD="${1#*=}"
      RESTART_CMD_SET="1"
      shift
      ;;
    --systemd-scope)
      require_value "${1}" "${#}"
      SYSTEMD_SCOPE="${2}"
      shift 2
      ;;
    --systemd-scope=*)
      SYSTEMD_SCOPE="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fail "未知参数: ${1:-}"
      ;;
  esac
done

[[ -n "${RELEASE_DIR}" ]] || fail "缺少必填参数 --release-dir"
[[ -d "${RELEASE_DIR}" ]] || fail "release 目录不存在: ${RELEASE_DIR}"
[[ -n "${DEPLOY_ROOT}" ]] || fail "--deploy-root 不能为空"
[[ -n "${SERVICE_NAME}" ]] || fail "--service-name 不能为空"
[[ "${SERVICE_NAME}" =~ ^[A-Za-z0-9_.@-]+$ ]] || fail "service name 含非法字符: ${SERVICE_NAME}"
case "${SYSTEMD_SCOPE}" in
  user|system) ;;
  *) fail "--systemd-scope 必须为 user 或 system: ${SYSTEMD_SCOPE}" ;;
esac
[[ "${KEEP_RELEASES}" =~ ^[1-9][0-9]*$ ]] || fail "--keep-releases 必须为正整数"
[[ "${HEALTH_TIMEOUT}" =~ ^[0-9]+$ ]] || fail "--health-timeout 必须为非负整数"
[[ "${HEALTH_URL}" =~ ^https?:// ]] || fail "--health-url 必须以 http:// 或 https:// 开头"

if [[ "${RESTART_CMD_SET}" == "1" ]]; then
  [[ -n "${RESTART_CMD}" ]] || fail "--restart-cmd 不能为空"
elif [[ "${SYSTEMD_SCOPE}" == "system" ]]; then
  RESTART_CMD="sudo systemctl restart ${SERVICE_NAME}"
fi

command -v curl >/dev/null 2>&1 || fail "未找到 curl，无法执行健康检查"

mkdir -p "${DEPLOY_ROOT}"
DEPLOY_ROOT="$(cd "${DEPLOY_ROOT}" && pwd -L)"
[[ "${DEPLOY_ROOT}" != "/" ]] || fail "出于安全考虑，--deploy-root 不能为 /"

RELEASE_DIR="$(cd "${RELEASE_DIR}" && pwd -L)"
DEPLOY_ROOT_REAL="$(cd "${DEPLOY_ROOT}" && pwd -P)"
RELEASE_REAL="$(cd "${RELEASE_DIR}" && pwd -P)"
SHARED_DATA="${DEPLOY_ROOT}/shared/data"
SHARED_LOGS="${SHARED_DATA}/logs"
SHARED_MEMORIES="${SHARED_DATA}/memories"
RELEASES_DIR="${DEPLOY_ROOT}/releases"
RELEASES_REAL="${DEPLOY_ROOT_REAL}/releases"
CURRENT_LINK="${DEPLOY_ROOT}/current"

# 仅创建缺失目录，绝不覆盖或清理 shared/data 中已有内容。
mkdir -p "${SHARED_DATA}" "${SHARED_LOGS}" "${SHARED_MEMORIES}" "${RELEASES_DIR}"

# 发布包必须不携带真实 data 目录；软链由本脚本统一建立，避免误覆盖生产数据。
if [[ -e "${RELEASE_DIR}/data" && ! -L "${RELEASE_DIR}/data" ]]; then
  fail "release 内存在真实 data 目录，拒绝覆盖: ${RELEASE_DIR}/data"
fi
ln -sfn "${SHARED_DATA}" "${RELEASE_DIR}/data"
log "data 已链接到持久化目录: ${RELEASE_DIR}/data -> ${SHARED_DATA}"

PREVIOUS_RELEASE=""
PREVIOUS_RELEASE_REAL=""
if [[ -L "${CURRENT_LINK}" ]]; then
  previous_target="$(readlink "${CURRENT_LINK}")"
  case "${previous_target}" in
    /*)
      previous_candidate="${previous_target}"
      ;;
    *)
      previous_candidate="${DEPLOY_ROOT}/${previous_target}"
      ;;
  esac
  if [[ -d "${previous_candidate}" ]]; then
    PREVIOUS_RELEASE="$(cd "${previous_candidate}" && pwd -L)"
    PREVIOUS_RELEASE_REAL="$(cd "${previous_candidate}" && pwd -P)"
    log "记录上一个版本用于回滚: ${PREVIOUS_RELEASE}"
  else
    warn "current 指向的旧版本不存在，无法回滚: ${previous_candidate}"
  fi
elif [[ -e "${CURRENT_LINK}" ]]; then
  fail "current 已存在但不是软链，拒绝继续: ${CURRENT_LINK}"
fi

switch_current() {
  local target="${1}"
  local temp_link="${DEPLOY_ROOT}/.current.tmp.${$}"

  rm -f "${temp_link}"
  ln -s "${target}" "${temp_link}"

  # GNU mv -T 与 BSD/macOS mv -h 都能用 rename(2) 原子替换软链。
  if mv -Tf "${temp_link}" "${CURRENT_LINK}" 2>/dev/null; then
    return 0
  fi
  if mv -h -f "${temp_link}" "${CURRENT_LINK}" 2>/dev/null; then
    return 0
  fi

  rm -f "${temp_link}"
  fail "原子切换 current 失败: ${CURRENT_LINK}"
}

run_restart() {
  bash -c "${RESTART_CMD}"
}

render_user_unit() {
  local template_path="${RELEASE_DIR}/deploy/systemd/qqbot.service.template"
  [[ -n "${HOME:-}" ]] || {
    warn "HOME 未设置，无法写入用户级 systemd unit"
    return 1
  }
  local unit_dir="${HOME}/.config/systemd/user"
  local unit_path="${unit_dir}/${SERVICE_NAME}.service"
  local temp_path="${unit_dir}/.${SERVICE_NAME}.service.tmp.${$}"
  local line=""

  [[ -f "${template_path}" ]] || {
    warn "未找到用户级 systemd 模板: ${template_path}"
    return 1
  }
  mkdir -p "${unit_dir}" || return 1
  rm -f "${temp_path}" || return 1
  if ! {
    while IFS= read -r line || [[ -n "${line}" ]]; do
      line="${line//__DEPLOY_DIR__/${DEPLOY_ROOT}}"
      line="${line//__PORT__/${SERVICE_PORT}}"
      printf '%s\n' "${line}"
    done
  } < "${template_path}" > "${temp_path}"; then
    rm -f "${temp_path}"
    return 1
  fi

  if [[ ! -f "${unit_path}" ]] || ! cmp -s "${temp_path}" "${unit_path}"; then
    chmod 0644 "${temp_path}" || {
      rm -f "${temp_path}"
      return 1
    }
    mv -f "${temp_path}" "${unit_path}" || {
      rm -f "${temp_path}"
      return 1
    }
    log "已写入用户级 systemd unit: ${unit_path}"
  else
    rm -f "${temp_path}" || return 1
    log "用户级 systemd unit 未变化: ${unit_path}"
  fi
}

configure_user_systemd() {
  export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
  export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=${XDG_RUNTIME_DIR}/bus}"

  render_user_unit || return 1
  systemctl --user daemon-reload || return 1
  systemctl --user enable "${SERVICE_NAME}.service" || return 1
}

wait_for_health() {
  local elapsed="0"
  local status=""

  while true; do
    status="$(curl -sS --max-time 2 -o /dev/null -w '%{http_code}' "${HEALTH_URL}" 2>/dev/null || true)"
    if [[ "${status}" == "200" ]]; then
      log "健康检查通过: ${HEALTH_URL} -> HTTP 200"
      return 0
    fi

    if [[ "${elapsed}" -ge "${HEALTH_TIMEOUT}" ]]; then
      warn "健康检查超时（${HEALTH_TIMEOUT}s），最后状态码: ${status:-无响应}"
      return 1
    fi

    sleep 1
    elapsed=$(( elapsed + 1 ))
  done
}

rollback() {
  local reason="${1}"

  warn "发布失败: ${reason}"
  if [[ -n "${PREVIOUS_RELEASE}" && -d "${PREVIOUS_RELEASE}" ]]; then
    warn "自动回滚 current -> ${PREVIOUS_RELEASE}"
    switch_current "${PREVIOUS_RELEASE}"
    if run_restart; then
      warn "回滚后服务已重新执行重启命令"
    else
      warn "回滚后重启命令执行失败，请立即人工检查 systemd 服务"
    fi
  else
    warn "没有可用的上一个版本，移除 current 软链以避免指向失败版本"
    rm -f "${CURRENT_LINK}"
  fi

  exit 1
}

list_releases_newest_first() {
  local entry=""
  local mtime=""
  local name=""

  for entry in "${RELEASES_DIR}"/*; do
    [[ -d "${entry}" && ! -L "${entry}" ]] || continue
    if mtime="$(stat -c '%Y' "${entry}" 2>/dev/null)"; then
      :
    else
      mtime="$(stat -f '%m' "${entry}")"
    fi
    name="${entry##*/}"
    printf '%s\t%s\n' "${mtime}" "${name}"
  done | LC_ALL=C sort -t $'\t' -k1,1nr -k2,2r
}

cleanup_old_releases() {
  local index="0"
  local mtime=""
  local name=""
  local candidate=""
  local candidate_real=""

  while IFS=$'\t' read -r mtime name; do
    [[ -n "${name}" ]] || continue
    candidate="${RELEASES_DIR}/${name}"
    [[ -d "${candidate}" && ! -L "${candidate}" ]] || continue
    candidate_real="$(cd "${candidate}" && pwd -P)"

    if [[ "${index}" -lt "${KEEP_RELEASES}" ]] \
      || [[ "${candidate_real}" == "${RELEASE_REAL}" ]] \
      || [[ -n "${PREVIOUS_RELEASE_REAL}" && "${candidate_real}" == "${PREVIOUS_RELEASE_REAL}" ]]; then
      index=$(( index + 1 ))
      continue
    fi

    case "${candidate_real}" in
      "${RELEASES_REAL}/"*)
        log "清理旧版本: ${candidate_real}"
        rm -rf "${candidate_real}"
        ;;
      *)
        warn "跳过 releases 目录之外的路径: ${candidate_real}"
        ;;
    esac
    index=$(( index + 1 ))
  done < <(list_releases_newest_first)
}

log "原子切换 current -> ${RELEASE_DIR}"
switch_current "${RELEASE_DIR}"

if [[ "${RESTART_CMD_SET}" == "0" && "${SYSTEMD_SCOPE}" == "user" ]]; then
  RESTART_CMD="systemctl --user restart ${SERVICE_NAME}.service"
  log "自动配置用户级 systemd 服务: ${SERVICE_NAME}.service"
  if ! configure_user_systemd; then
    rollback "用户级 systemd 服务配置失败"
  fi
fi

log "执行重启命令: ${SERVICE_NAME}"
if ! run_restart; then
  rollback "重启命令执行失败"
fi

if ! wait_for_health; then
  rollback "健康检查未返回 HTTP 200"
fi

cleanup_old_releases
log "发布成功，current -> ${RELEASE_DIR}"
