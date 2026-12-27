/**
 * 定时任务执行路由解析与错误分类
 *
 * 新任务持久化 channel/scene/target_id；旧数据缺失时回退到当前生效通道 + 私聊用户。
 */

import { configManager } from '../../config'
import { resolveEffectiveChannel } from '../../channel/policy'
import type { ChannelName, MessageTarget } from '../../channel/types'
import type { Task, TaskExecution } from './types'

export interface ResolvedRoute {
  channel: ChannelName
  target: MessageTarget
}

function effectiveChannel(): ChannelName {
  try {
    return resolveEffectiveChannel(configManager.getConfig())
  } catch {
    return 'qqbot'
  }
}

function buildTarget(scene: 'private' | 'group', targetId: string | undefined, fallbackUserId: string): MessageTarget {
  if (scene === 'group') {
    return { scene: 'group', groupId: targetId || fallbackUserId }
  }
  return { scene: 'private', userId: targetId || fallbackUserId }
}

export function resolveRouteForExecution(exec: TaskExecution): ResolvedRoute {
  const channel: ChannelName = exec.channel || effectiveChannel()
  const scene = exec.scene || 'private'
  return {
    channel,
    target: buildTarget(scene, exec.targetId, exec.userId),
  }
}

export function resolveRouteForTask(task: Task): ResolvedRoute {
  const channel: ChannelName = task.channel || effectiveChannel()
  const scene = task.scene || 'private'
  return {
    channel,
    target: buildTarget(scene, task.targetId, task.userId),
  }
}

export interface ErrorClassification {
  retryable: boolean
  rateLimited: boolean
  channelUnavailable: boolean
  message: string
}

const NON_RETRYABLE_PATTERNS = [
  /ai\s*未启用/i,
  /配置不完整/i,
  /未配置/i,
  /未连接/i,
  /缺少\s*userId/i,
  /缺少\s*groupId/i,
  /无效的/i,
  /无权限/i,
  /unauthorized/i,
]

const RETRYABLE_PATTERNS = [
  /fetch failed/i,
  /econnrefused/i,
  /econnreset/i,
  /etimedout/i,
  /enotfound/i,
  /eai_again/i,
  /socket hang up/i,
  /network/i,
  /timeout/i,
  /超时/,
  /api\s*限流\s*\(429\)/i,
  /请求失败/i,
  /temporarily unavailable/i,
  /service unavailable/i,
  /internal server error/i,
  /bad gateway/i,
  /gateway timeout/i,
  /\brate\s*limit(?:ed|ing)?\b/i,
  /\btoo many requests\b/i,
  /\b(?:http|status)\s*5xx\b/i,
  /\b(?:408|429)\b/,
]

/**
 * 从错误文本中提取上游 HTTP 状态码。
 *
 * 支持：
 * - `API 错误 (500): ...` / `API 限流 (429)` / `API 错误 503`
 * - `HTTP 502 Bad Gateway` / `HTTP/1.1 503` / `HTTP 5xx`
 * - `status 500` / `status=503` / `status code 504`
 * - 裸 `408` / `429`
 */
function extractHttpStatus(message: string): number | null {
  if (/\b(?:http|status)\s*5xx\b/i.test(message)) return 500

  const patterns: RegExp[] = [
    /api\s*(?:错误|限流|error|rate\s*limit)(?:\s*[:=(]\s*|\s+)(\d{3})\b/i,
    /\bhttp(?:\/[\d.]+)?\s+(?:status\s*[:=]?\s*)?(\d{3})\b/i,
    /\bstatus(?:\s+code)?\s*[:=]?\s*(\d{3})\b/i,
    /\b(408|429)\b/,
  ]

  for (const pattern of patterns) {
    const match = message.match(pattern)
    if (match) {
      const status = parseInt(match[1], 10)
      if (Number.isFinite(status)) return status
    }
  }
  return null
}

/**
 * 统一错误分类：
 * - 明确上游 HTTP 状态优先：408/429/5xx 可重试；400/401/403/404/422 等 4xx 不可重试
 * - 未配置/未连接/缺少目标等通道问题始终不可重试
 * - 无状态码时按网络/超时/限流等关键词分类
 */
export function classifyExecutionError(error: unknown): ErrorClassification {
  const raw = typeof error === 'string'
    ? error
    : error instanceof Error
      ? error.message
      : String(error)
  const message = raw || '未知错误'

  const status = extractHttpStatus(message)
  const channelUnavailable = status === null
    && /未连接|未配置|缺少\s*(userId|groupId)|通道不可用/i.test(message)
  const rateLimited = status === 429 || /429|限流|rate\s*limit|too many requests/i.test(message)

  let retryable: boolean
  if (channelUnavailable) {
    retryable = false
  } else if (status !== null) {
    retryable = status === 408 || status === 429 || (status >= 500 && status <= 599)
  } else {
    const nonRetryable = NON_RETRYABLE_PATTERNS.some((re) => re.test(message))
    const retryablePattern = RETRYABLE_PATTERNS.some((re) => re.test(message))
    retryable = !nonRetryable && (retryablePattern || rateLimited)
  }

  return {
    message,
    retryable,
    rateLimited,
    channelUnavailable,
  }
}

export function isRetryableError(error: unknown): boolean {
  return classifyExecutionError(error).retryable
}
