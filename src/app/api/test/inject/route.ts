import { NextRequest, NextResponse } from 'next/server'
import { handleIncomingMessage } from '@/lib/voice-reply'
import { napcatWS } from '@/lib/napcat-ws'
import { logger } from '@/lib/logger'
import { configManager } from '@/lib/config'
import { getQQBotClient } from '@/lib/qqbot/client'
import { resolveEffectiveChannel } from '@/lib/channel/policy'
import {
  createOutboundContext,
  isOutboundDryRunGlobalActive,
  runInOutboundContext,
} from '@/lib/channel/outbound-context'
import type { ChannelName, MessageScene } from '@/lib/channel/types'

const SAFE_OPENID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/
const DEFAULT_NAPCAT_USER_ID = 2959411319
const DEFAULT_NAPCAT_SELF_ID = 2945472749

function extractBearerToken(request?: NextRequest | Request): string | undefined {
  const authorization = request?.headers?.get('authorization')
  if (!authorization) return undefined
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
  return match?.[1]?.trim() || undefined
}

function isAuthorized(request?: NextRequest | Request): boolean {
  const token = extractBearerToken(request)
  if (!token) return false
  const config = configManager.getConfig()
  const validToken = config.auth?.token
  return typeof validToken === 'string' && validToken.length > 0 && token === validToken
}

function unauthorized(): NextResponse {
  return NextResponse.json(
    { success: false, error: 'Unauthorized: invalid token' },
    { status: 401 },
  )
}

function badRequest(error: string): NextResponse {
  return NextResponse.json({ success: false, error }, { status: 400 })
}

function isSafeOpenid(value: string): boolean {
  return (
    SAFE_OPENID_PATTERN.test(value) &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('..')
  )
}

function parseNapcatId(value: unknown, fallback: number): number | null {
  if (value === undefined) return fallback
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^\d+$/.test(trimmed)) return null
    const parsed = Number(trimmed)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
  }
  return null
}

function getEffectiveChannel(config: ReturnType<typeof configManager.getConfig>): ChannelName {
  return resolveEffectiveChannel(config)
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  if (!isAuthorized(request)) {
    return unauthorized()
  }

  const config = configManager.getConfig()
  const activeChannel = getEffectiveChannel(config)
  const qqbotClient = getQQBotClient()
  const qqbotConfig = config.qqbot ?? { appId: '', clientSecret: '' }
  const qqbotStatus = qqbotClient.getStatus()
  const qqbotConfigured = qqbotClient.isConfigured(qqbotConfig)
  const napcatStatus = napcatWS.getStatus()
  const dryRunGlobal = isOutboundDryRunGlobalActive()
  const effectiveStatus = activeChannel === 'qqbot' ? qqbotStatus : napcatStatus
  const ready = effectiveStatus === 'connected'
  const connectionInfo = napcatWS.getConnectionInfo?.()

  return NextResponse.json({
    success: true,
    data: {
      activeChannel,
      qqbotStatus,
      qqbotConfigured,
      napcatStatus,
      dryRunGlobal,
      ready,
      // 兼容旧脚本字段：反映当前有效通道状态
      wsStatus: effectiveStatus,
      connectedAt: connectionInfo?.connectedAt ?? null,
      reconnectCount: connectionInfo?.reconnectCount ?? 0,
      message: ready
        ? '当前有效通道已就绪，可使用 POST 注入测试消息'
        : dryRunGlobal
          ? '当前有效通道未连接；全局 dry-run 已开启，仍可执行模拟注入'
          : '当前有效通道未连接；可使用 dryRun:true 进行模拟调试',
    },
  })
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!isAuthorized(request)) {
    return unauthorized()
  }

  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    return badRequest('Invalid JSON body')
  }

  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return badRequest('Request body must be a JSON object')
  }

  const body = rawBody as Record<string, unknown>

  if (typeof body.text !== 'string' || body.text.trim().length === 0) {
    return badRequest('Missing required field: text (must be a non-empty string)')
  }
  const text = body.text

  const config = configManager.getConfig()
  const defaultChannel = getEffectiveChannel(config)
  let channel: ChannelName
  if (body.channel === undefined) {
    channel = defaultChannel
  } else if (body.channel === 'qqbot' || body.channel === 'napcat') {
    channel = body.channel
  } else {
    return badRequest('Invalid channel: expected "qqbot" or "napcat"')
  }

  let scene: MessageScene = 'private'
  if (body.scene !== undefined) {
    if (body.scene !== 'private' && body.scene !== 'group') {
      return badRequest('Invalid scene: expected "private" or "group"')
    }
    scene = body.scene
  }

  let requestDryRun = false
  if (body.dryRun !== undefined) {
    if (typeof body.dryRun !== 'boolean') {
      return badRequest('dryRun must be a boolean')
    }
    requestDryRun = body.dryRun
  }

  let bypassCooldown = true
  if (body.bypassCooldown !== undefined) {
    if (typeof body.bypassCooldown !== 'boolean') {
      return badRequest('bypassCooldown must be a boolean')
    }
    bypassCooldown = body.bypassCooldown
  }

  let messageId: string | undefined
  if (body.messageId !== undefined) {
    if (typeof body.messageId !== 'string' || body.messageId.trim().length === 0) {
      return badRequest('messageId must be a non-empty string when provided')
    }
    if (body.messageId.length > 256 || /[\r\n]/.test(body.messageId)) {
      return badRequest('messageId contains invalid characters')
    }
    messageId = body.messageId.trim()
  }

  let qqbotOpenid: string | undefined
  let napcatUserId: number | undefined
  let napcatSelfId: number | undefined

  if (channel === 'qqbot') {
    const candidate = body.openid !== undefined ? body.openid : body.userId
    if (typeof candidate !== 'string' || candidate.trim().length === 0) {
      return badRequest(
        'qqbot 通道必须提供非空字符串 openid（或字符串 userId）；可传 --openid <id> 或设置 QQBOT_TEST_OPENID',
      )
    }
    const normalized = candidate.trim()
    if (!isSafeOpenid(normalized)) {
      return badRequest(
        'qqbot openid 格式无效：需为 1-128 位安全字符（字母、数字、下划线、连字符或点），且不得包含路径分隔符；可传 --openid <id>',
      )
    }
    qqbotOpenid = normalized
  } else {
    const parsedUserId = parseNapcatId(body.userId, DEFAULT_NAPCAT_USER_ID)
    if (parsedUserId === null) {
      return badRequest('userId 必须是非负整数')
    }
    const parsedSelfId = parseNapcatId(body.selfId, DEFAULT_NAPCAT_SELF_ID)
    if (parsedSelfId === null) {
      return badRequest('selfId 必须是非负整数')
    }
    napcatUserId = parsedUserId
    napcatSelfId = parsedSelfId
  }

  const now = Math.floor(Date.now() / 1000)
  let fakeEvent: Record<string, unknown>

  if (channel === 'qqbot') {
    fakeEvent = {
      __channel: 'qqbot',
      post_type: 'message',
      message_type: 'private',
      sub_type: 'friend',
      user_id: qqbotOpenid,
      self_id: 0,
      raw_message: text,
      message: text,
      time: now,
      sender: {
        user_id: qqbotOpenid,
        nickname: '测试用户',
      },
    }
  } else {
    fakeEvent = {
      self_id: napcatSelfId,
      user_id: napcatUserId,
      time: now,
      message_type: 'private',
      sender: {
        user_id: napcatUserId,
        nickname: 'Test User',
        card: '',
      },
      raw_message: text,
      font: 14,
      sub_type: 'friend',
      message: [
        {
          type: 'text',
          data: { text },
        },
      ],
      message_format: 'array',
      post_type: 'message',
    }
  }

  // 仅在调用方显式提供时附带 message_id；默认省略以走官方主动推送分支
  if (messageId !== undefined) {
    fakeEvent.message_id = messageId
  }

  const target = channel === 'qqbot'
    ? { scene, openid: qqbotOpenid, userId: qqbotOpenid }
    : { scene, userId: napcatUserId, selfId: napcatSelfId }

  const context = createOutboundContext({
    dryRun: requestDryRun,
    bypassCooldown,
  })
  const effectiveDryRun = requestDryRun || isOutboundDryRunGlobalActive()

  logger.logSystem('Test inject: simulating user message', {
    text: text.slice(0, 100),
    channel,
    scene,
    dryRun: effectiveDryRun,
    bypassCooldown,
  })

  let handled = false
  let error: string | null = null

  try {
    handled = await runInOutboundContext(context, () => handleIncomingMessage(fakeEvent))
  } catch (err) {
    error = err instanceof Error ? err.message : String(err)
    logger.logSystem('Test inject error', {
      error,
      channel,
      dryRun: effectiveDryRun,
    })
  }

  const deliveries = context.deliveries
  if (!error && deliveries.length > 0 && deliveries.every((delivery) => !delivery.ok)) {
    error = deliveries.find((delivery) => delivery.error)?.error || 'All outbound deliveries failed'
  }

  const success = error === null
  const response: Record<string, unknown> = {
    success,
    mode: effectiveDryRun ? 'dry-run' : 'live',
    channel,
    target,
    handled,
    deliveries,
    error,
  }

  if (success && deliveries.length === 0) {
    response.message = handled
      ? '消息已处理，但未产生出站投递（可能为静默回复或无需回复）'
      : '消息未被处理（可能被忽略或不满足处理条件）'
  }

  return NextResponse.json(response, { status: success ? 200 : 502 })
}
