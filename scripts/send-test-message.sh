#!/usr/bin/env bash

# NapCat / QQ 官方机器人测试消息注入脚本
# 通过 /api/test/inject 走完整消息处理链路，可开启请求级 dry-run 仅记录日志
# 注意：脚本读取 auth.token 仅用于 Bearer 请求头，任何路径都不会打印 token

set -euo pipefail

SERVER_URL="${SERVER_URL:-http://localhost:8090}"
SERVER_URL="${SERVER_URL%/}"
CONFIG_FILE="${CONFIG_FILE:-data/config.json}"
API_ENDPOINT="${SERVER_URL}/api/test/inject"

if [[ -t 1 ]]; then
    RED='\033[0;31m'
    GREEN='\033[0;32m'
    YELLOW='\033[1;33m'
    BLUE='\033[0;34m'
    NC='\033[0m'
else
    RED=''
    GREEN=''
    YELLOW=''
    BLUE=''
    NC=''
fi

HTTP_STATUS=""
HTTP_BODY=""

print_success() { echo -e "${GREEN}✓ ${1}${NC}"; }
print_error() { echo -e "${RED}✗ ${1}${NC}"; }
print_info() { echo -e "${BLUE}ℹ ${1}${NC}"; }
print_warning() { echo -e "${YELLOW}⚠ ${1}${NC}"; }

show_help() {
    cat <<'USAGE'
用法: scripts/send-test-message.sh [选项] <消息内容>

模拟用户向服务发送消息，走完整处理链路（命令/AI/长记忆/定时任务等）。
默认使用服务端当前有效通道 activeChannel。

选项:
  -c, --check               检查服务与当前有效通道就绪状态（Bearer 鉴权）
      --channel <通道>      指定注入通道：qqbot 或 napcat
      --openid <id>         官方 qqbot 通道用户 openid（也可用 QQBOT_TEST_OPENID）
  -u, --user <id>           NapCat 模拟用户 ID；在 qqbot 通道下等同于 --openid
      --message-id <id>     可选：官方真实 message_id（用于被动回复；默认主动推送）
      --dry-run             本次请求级 dry-run：只写日志与 deliveries，不真正发送
  -s, --self <id>           NapCat 机器人 self_id（兼容旧调用）
  -v, --verbose             打印详细响应 JSON（不会打印 auth.token）
  -h, --help                显示此帮助

示例:
  scripts/send-test-message.sh -c
  QQBOT_TEST_OPENID=<openid> scripts/send-test-message.sh --channel qqbot --dry-run "你好"
  scripts/send-test-message.sh --channel qqbot --openid <openid> --dry-run "测试消息"
  scripts/send-test-message.sh --channel qqbot --openid <openid> --message-id <message_id> "被动回复测试"
  scripts/send-test-message.sh --channel napcat -u 123456 -s 654321 "NapCat 兼容测试"

环境变量:
  SERVER_URL           服务地址（默认: http://localhost:8090）
  CONFIG_FILE          配置文件路径（默认: data/config.json，仅用于读取 auth.token）
  QQBOT_TEST_OPENID    qqbot 通道默认 openid
  VERBOSE              设置为 true/1 时打印详细响应 JSON
USAGE
}

require_value() {
    local option="${1}"
    local value="${2:-}"
    if [[ -z "${value}" ]]; then
        print_error "选项 ${option} 需要一个参数"
        exit 1
    fi
}

get_auth_token() {
    if [[ ! -f "${CONFIG_FILE}" ]]; then
        print_error "配置文件不存在: ${CONFIG_FILE}" >&2
        return 1
    fi

    local token
    if ! token="$(jq -r '.auth.token // empty' "${CONFIG_FILE}" 2>/dev/null)"; then
        print_error "读取配置文件失败: ${CONFIG_FILE}" >&2
        return 1
    fi

    if [[ -z "${token}" ]]; then
        print_error "配置文件中未找到 auth.token" >&2
        return 1
    fi

    printf '%s' "${token}"
}

perform_http() {
    local method="${1}"
    local token="${2}"
    local payload="${3:-}"
    local raw
    local -a curl_args

    curl_args=(
        -sS
        -w $'\n%{http_code}'
        -X "${method}"
        -H "Authorization: Bearer ${token}"
    )

    if [[ "${method}" == "POST" ]]; then
        curl_args+=(
            -H "Content-Type: application/json"
            --data-binary "${payload}"
        )
    fi

    if ! raw="$(curl "${curl_args[@]}" "${API_ENDPOINT}" 2>/dev/null)"; then
        return 1
    fi

    HTTP_STATUS="${raw##*$'\n'}"
    HTTP_BODY="${raw%$'\n'*}"
    return 0
}

fetch_status() {
    local token="${1}"

    if ! perform_http GET "${token}"; then
        print_error "服务器不可达: ${SERVER_URL}"
        return 1
    fi

    if ! printf '%s' "${HTTP_BODY}" | jq -e . >/dev/null 2>&1; then
        print_error "状态接口返回非 JSON 响应 (HTTP ${HTTP_STATUS})"
        return 1
    fi

    if [[ "${HTTP_STATUS}" != "200" ]]; then
        local message
        message="$(printf '%s' "${HTTP_BODY}" | jq -r '.error // .message // "未知错误"' 2>/dev/null || true)"
        print_error "状态检查失败 (HTTP ${HTTP_STATUS}): ${message}"
        return 1
    fi

    if ! printf '%s' "${HTTP_BODY}" | jq -e '.success == true' >/dev/null 2>&1; then
        print_error "状态检查失败: 服务端返回 success=false"
        return 1
    fi

    return 0
}

check_server() {
    local token active_channel qqbot_status qqbot_configured napcat_status dry_run_global ready
    local message

    if ! token="$(get_auth_token)"; then
        return 1
    fi

    fetch_status "${token}" || return 1

    active_channel="$(printf '%s' "${HTTP_BODY}" | jq -r '.data.activeChannel // "unknown"')"
    qqbot_status="$(printf '%s' "${HTTP_BODY}" | jq -r '.data.qqbotStatus // "unknown"')"
    qqbot_configured="$(printf '%s' "${HTTP_BODY}" | jq -r '.data.qqbotConfigured // false')"
    napcat_status="$(printf '%s' "${HTTP_BODY}" | jq -r '.data.napcatStatus // "unknown"')"
    dry_run_global="$(printf '%s' "${HTTP_BODY}" | jq -r '.data.dryRunGlobal // false')"
    ready="$(printf '%s' "${HTTP_BODY}" | jq -r '.data.ready // false')"
    message="$(printf '%s' "${HTTP_BODY}" | jq -r '.data.message // empty')"

    print_info "服务可达: ${SERVER_URL}"
    print_info "当前有效通道: ${active_channel}"
    print_info "qqbot 状态: ${qqbot_status}（已配置: ${qqbot_configured}）"
    print_info "napcat 状态: ${napcat_status}"
    print_info "全局 dry-run: ${dry_run_global}"

    if [[ "${ready}" == "true" ]]; then
        print_success "当前有效通道已就绪"
        return 0
    fi

    print_warning "当前有效通道未就绪 (ready=${ready})"
    if [[ -n "${message}" ]]; then
        print_info "${message}"
    fi
    return 1
}

print_delivery_summary() {
    local count note

    count="$(printf '%s' "${HTTP_BODY}" | jq -r '(.deliveries // []) | length')"
    if [[ "${count}" == "0" ]]; then
        note="$(printf '%s' "${HTTP_BODY}" | jq -r '.message // empty')"
        print_info "本次无出站投递${note:+：${note}}"
        return 0
    fi

    print_info "投递摘要（${count} 条）:"
    printf '%s' "${HTTP_BODY}" | jq -r '
        (.deliveries // []) | to_entries[] |
        "  #\(.key + 1) \(.value.channel // "?")/\(.value.scene // "?") \(.value.contentType // "?") => " +
        (if .value.ok then "OK" else "FAILED: " + (.value.error // "未知错误") end) +
        "\n    内容: " + (
            ((.value.text // .value.transcript // "") | tostring)
            | gsub("\r"; "\\r") | gsub("\n"; "\\n") | gsub("\t"; "\\t")
            | .[0:120]
        )
    '
}

send_message() {
    local token="${1}"
    local channel="${2}"
    local target_id="${3}"
    local self_id="${4}"
    local message_id="${5}"
    local dry_run="${6}"
    local verbose="${7}"
    local message="${8}"

    local active_channel ready payload target_desc
    local napcat_user_id napcat_self_id effective_openid
    local success mode mode_label error_message failed_deliveries

    fetch_status "${token}" || return 1
    active_channel="$(printf '%s' "${HTTP_BODY}" | jq -r '.data.activeChannel // empty')"
    ready="$(printf '%s' "${HTTP_BODY}" | jq -r '.data.ready // false')"

    if [[ -z "${channel}" ]]; then
        channel="${active_channel}"
    fi

    if [[ "${channel}" != "qqbot" && "${channel}" != "napcat" ]]; then
        print_error "无法确定注入通道（activeChannel=${active_channel:-空}），请使用 --channel qqbot|napcat"
        return 1
    fi

    if [[ "${ready}" != "true" ]]; then
        if [[ "${dry_run}" == "true" ]]; then
            print_info "当前有效通道未连接；--dry-run 仅记日志，不要求通道就绪，继续执行"
        else
            print_warning "当前有效通道未连接；将提交真实发送请求，实际结果以 deliveries 为准"
        fi
    fi

    if [[ "${channel}" == "qqbot" ]]; then
        effective_openid="${target_id}"
        if [[ -z "${effective_openid}" ]]; then
            effective_openid="${QQBOT_TEST_OPENID:-}"
        fi
        if [[ -z "${effective_openid}" ]]; then
            print_error "qqbot 通道必须提供 --openid <id>（或设置 QQBOT_TEST_OPENID）"
            print_info "示例: ${0} --channel qqbot --dry-run --openid <openid> \"测试消息\""
            return 1
        fi

        payload="$(jq -n \
            --arg text "${message}" \
            --arg channel "${channel}" \
            --arg openid "${effective_openid}" \
            --arg messageId "${message_id}" \
            --argjson dryRun "${dry_run}" \
            '{text: $text, channel: $channel, openid: $openid, dryRun: $dryRun}
             + (if $messageId != "" then {messageId: $messageId} else {} end)')"
        target_desc="官方 qqbot 目标"
    else
        napcat_user_id="${target_id}"
        if [[ -z "${napcat_user_id}" ]]; then
            napcat_user_id="2959411319"
        fi
        napcat_self_id="${self_id}"
        if [[ -z "${napcat_self_id}" ]]; then
            napcat_self_id="2945472749"
        fi

        if [[ ! "${napcat_user_id}" =~ ^[0-9]+$ ]]; then
            print_error "NapCat --user/--openid 目标必须是数字"
            return 1
        fi
        if [[ ! "${napcat_self_id}" =~ ^[0-9]+$ ]]; then
            print_error "NapCat --self 必须是数字"
            return 1
        fi

        payload="$(jq -n \
            --arg text "${message}" \
            --arg channel "${channel}" \
            --argjson userId "${napcat_user_id}" \
            --argjson selfId "${napcat_self_id}" \
            --arg messageId "${message_id}" \
            --argjson dryRun "${dry_run}" \
            '{text: $text, channel: $channel, userId: $userId, selfId: $selfId, dryRun: $dryRun}
             + (if $messageId != "" then {messageId: $messageId} else {} end)')"
        target_desc="NapCat 目标"
    fi

    print_info "注入通道: ${channel}（${target_desc}）；请求级 dry-run: ${dry_run}"

    if ! perform_http POST "${token}" "${payload}"; then
        print_error "请求失败: ${API_ENDPOINT} 不可达"
        return 1
    fi

    if ! printf '%s' "${HTTP_BODY}" | jq -e . >/dev/null 2>&1; then
        print_error "服务端返回非 JSON 响应 (HTTP ${HTTP_STATUS})"
        return 1
    fi

    success="$(printf '%s' "${HTTP_BODY}" | jq -r '.success // false')"
    mode="$(printf '%s' "${HTTP_BODY}" | jq -r '.mode // empty')"
    if [[ -z "${mode}" && "${dry_run}" == "true" ]]; then
        mode="dry-run"
    fi
    if [[ "${mode}" == "dry-run" ]]; then
        mode_label="DRY-RUN 仅记日志"
    else
        mode_label="LIVE 真实发送"
    fi

    if [[ "${HTTP_STATUS}" != "200" || "${success}" != "true" ]]; then
        error_message="$(printf '%s' "${HTTP_BODY}" | jq -r '.error // .message // "未知错误"')"
        print_error "注入失败 (HTTP ${HTTP_STATUS}): ${error_message}"
        print_info "投递模式: ${mode_label}"
        print_delivery_summary
        if [[ "${verbose}" == "true" ]]; then
            echo ""
            printf '%s\n' "${HTTP_BODY}" | jq .
        fi
        return 1
    fi

    failed_deliveries="$(printf '%s' "${HTTP_BODY}" | jq -r '[.deliveries[]? | select(.ok != true)] | length')"
    if [[ "${failed_deliveries}" != "0" ]]; then
        print_error "注入返回 success=true，但存在 ${failed_deliveries} 条失败投递"
        print_info "投递模式: ${mode_label}"
        print_delivery_summary
        if [[ "${verbose}" == "true" ]]; then
            echo ""
            printf '%s\n' "${HTTP_BODY}" | jq .
        fi
        return 1
    fi

    print_success "消息注入完成（HTTP ${HTTP_STATUS}）"
    print_info "投递模式: ${mode_label}"
    print_delivery_summary

    if [[ "${verbose}" == "true" ]]; then
        echo ""
        printf '%s\n' "${HTTP_BODY}" | jq .
    fi

    return 0
}

main() {
    local message=""
    local check_only=false
    local channel=""
    local target_id=""
    local self_id=""
    local message_id=""
    local dry_run=false
    local verbose="${VERBOSE:-false}"

    if [[ "${verbose}" == "1" ]]; then
        verbose="true"
    fi

    while [[ ${#} -gt 0 ]]; do
        case "${1}" in
            -h|--help)
                show_help
                exit 0
                ;;
            -c|--check)
                check_only=true
                shift
                ;;
            --channel)
                require_value "${1}" "${2:-}"
                channel="${2}"
                shift 2
                ;;
            --openid|-u|--user)
                require_value "${1}" "${2:-}"
                target_id="${2}"
                shift 2
                ;;
            --message-id)
                require_value "${1}" "${2:-}"
                message_id="${2}"
                shift 2
                ;;
            --dry-run)
                dry_run=true
                shift
                ;;
            -s|--self)
                require_value "${1}" "${2:-}"
                self_id="${2}"
                shift 2
                ;;
            -v|--verbose)
                verbose="true"
                shift
                ;;
            --)
                shift
                while [[ ${#} -gt 0 ]]; do
                    if [[ -n "${message}" ]]; then
                        message="${message} ${1}"
                    else
                        message="${1}"
                    fi
                    shift
                done
                break
                ;;
            -*)
                print_error "未知选项: ${1}"
                show_help
                exit 1
                ;;
            *)
                if [[ -n "${message}" ]]; then
                    message="${message} ${1}"
                else
                    message="${1}"
                fi
                shift
                ;;
        esac
    done

    if ! command -v jq >/dev/null 2>&1; then
        print_error "需要安装 jq: brew install jq"
        exit 1
    fi

    if ! command -v curl >/dev/null 2>&1; then
        print_error "需要安装 curl"
        exit 1
    fi

    if [[ "${check_only}" == "true" ]]; then
        if check_server; then
            exit 0
        else
            exit 1
        fi
    fi

    if [[ "${channel}" != "" && "${channel}" != "qqbot" && "${channel}" != "napcat" ]]; then
        print_error "--channel 只能是 qqbot 或 napcat"
        exit 1
    fi

    if [[ -z "${message}" ]]; then
        print_error "请提供消息内容"
        show_help
        exit 1
    fi

    local token
    if ! token="$(get_auth_token)"; then
        exit 1
    fi

    if send_message "${token}" "${channel}" "${target_id}" "${self_id}" "${message_id}" "${dry_run}" "${verbose}" "${message}"; then
        exit 0
    else
        exit 1
    fi
}

if [[ ${#} -gt 0 ]]; then
    main "${@}"
else
    main
fi
