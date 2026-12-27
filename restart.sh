#!/bin/bash
# 重启 NapCat Platform：默认预构建生产模式，传入 --dev 使用开发模式

set -euo pipefail

PORT=8090
MODE="prod"

case "${1:-}" in
  "")
    ;;
  --dev)
    MODE="dev"
    ;;
  -h|--help)
    echo "用法: ./restart.sh [--dev]"
    echo "  默认：构建生产包并以生产模式启动（端口 ${PORT}）"
    echo "  --dev：以 next dev 开发模式启动（端口 ${PORT}）"
    exit 0
    ;;
  *)
    echo "未知参数: $1" >&2
    echo "用法: ./restart.sh [--dev]" >&2
    exit 2
    ;;
esac

stop_existing_on_port() {
  local pids
  pids="$(lsof -nP -tiTCP:${PORT} -sTCP:LISTEN 2>/dev/null || true)"
  if [[ -z "${pids}" ]]; then
    echo "ℹ️  ${PORT} 端口当前没有运行中的服务"
    return 0
  fi

  echo "🔄 停止占用 ${PORT} 端口的现有服务: ${pids//$'\n'/ }"
  for pid in ${pids}; do
    kill "${pid}" 2>/dev/null || true
  done

  for _ in {1..20}; do
    if ! lsof -nP -tiTCP:${PORT} -sTCP:LISTEN >/dev/null 2>&1; then
      echo "✅ 已停止旧服务"
      return 0
    fi
    sleep 0.25
  done

  pids="$(lsof -nP -tiTCP:${PORT} -sTCP:LISTEN 2>/dev/null || true)"
  if [[ -n "${pids}" ]]; then
    echo "⚠️  旧服务未及时退出，强制结束: ${pids//$'\n'/ }"
    for pid in ${pids}; do
      kill -9 "${pid}" 2>/dev/null || true
    done
  fi
}

stop_existing_on_port

if [[ "${MODE}" == "dev" ]]; then
  echo "🚀 以开发模式启动（端口 ${PORT}）..."
  exec bun run dev
fi

echo "🏗️  预构建生产包..."
bun run build
echo "🚀 以生产模式启动（端口 ${PORT}）..."
exec bun run start
