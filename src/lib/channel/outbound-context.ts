// src/lib/channel/outbound-context.ts
// 请求级出站上下文：统一管理 dry-run、投递追踪与测试注入冷却绕过开关
import { AsyncLocalStorage } from 'node:async_hooks'
import type { ChannelName, MessageScene } from './types'

export type OutboundContentType = 'text' | 'voice'

export interface OutboundDeliveryRecord {
  channel: ChannelName
  scene: MessageScene
  targetId?: string
  userId?: string
  groupId?: string
  contentType: OutboundContentType
  text?: string
  transcript?: string
  audioPath?: string
  replyToMessageId?: string
  dryRun: boolean
  ok: boolean
  error?: string
  timestamp: number
}

export interface OutboundContext {
  /** 请求级 dry-run 开关 */
  dryRun?: boolean
  /** 本次请求链路内发生的所有出站尝试 */
  deliveries: OutboundDeliveryRecord[]
  /** 仅供测试注入显式绕过同用户 3 秒防抖冷却 */
  bypassCooldown?: boolean
}

export interface OutboundContextOptions {
  dryRun?: boolean
  bypassCooldown?: boolean
  deliveries?: OutboundDeliveryRecord[]
}

const storage = new AsyncLocalStorage<OutboundContext>()

/** 全局环境变量 dry-run（NAPCAT_OUTBOUND_DRY_RUN=1/true，大小写不敏感） */
export function isOutboundDryRunGlobalActive(): boolean {
  const raw = process.env.NAPCAT_OUTBOUND_DRY_RUN
  if (!raw) return false
  const normalized = raw.trim().toLowerCase()
  return normalized === '1' || normalized === 'true'
}

/** 请求级上下文或全局环境变量任一开启时，出站必须走模拟路径 */
export function isOutboundDryRunActive(): boolean {
  return storage.getStore()?.dryRun === true || isOutboundDryRunGlobalActive()
}

export function getOutboundContext(): OutboundContext | undefined {
  return storage.getStore()
}

export function createOutboundContext(options: OutboundContextOptions = {}): OutboundContext {
  return {
    dryRun: options.dryRun,
    bypassCooldown: options.bypassCooldown,
    deliveries: options.deliveries ?? [],
  }
}

export function runInOutboundContext<T>(context: OutboundContext, fn: () => T): T {
  return storage.run(context, fn)
}

export function recordOutboundDelivery(record: OutboundDeliveryRecord): OutboundDeliveryRecord {
  const context = storage.getStore()
  if (context) {
    context.deliveries.push(record)
  }
  return record
}

export interface NapcatSendMsgSummary {
  scene: MessageScene
  targetId?: string
  userId?: string
  groupId?: string
  contentType: OutboundContentType
  text?: string
  audioPath?: string
  replyToMessageId?: string
}

/**
 * 从 OneBot 11 send_msg 参数中提取用于 dry-run 日志与投递追踪的摘要。
 * 不读取语音文件，也不把 base64 data URI 写进日志。
 */
export function summarizeNapcatSendMsgParams(params: Record<string, unknown>): NapcatSendMsgSummary {
  const scene: MessageScene = params.message_type === 'group' ? 'group' : 'private'
  const userId = params.user_id === undefined || params.user_id === null
    ? undefined
    : String(params.user_id)
  const groupId = params.group_id === undefined || params.group_id === null
    ? undefined
    : String(params.group_id)
  const targetId = scene === 'group' ? groupId : userId

  let text = ''
  let audioPath: string | undefined
  let replyToMessageId: string | undefined
  const message = params.message

  if (typeof message === 'string') {
    text = message
  } else if (Array.isArray(message)) {
    const textParts: string[] = []
    for (const item of message) {
      if (!item || typeof item !== 'object') continue
      const segment = item as { type?: unknown; data?: unknown }
      const data = segment.data && typeof segment.data === 'object'
        ? segment.data as Record<string, unknown>
        : {}

      if (segment.type === 'text' && typeof data.text === 'string') {
        textParts.push(data.text)
      } else if (segment.type === 'record' && typeof data.file === 'string') {
        audioPath = data.file.startsWith('data:') ? '<inline-audio>' : data.file
      } else if (segment.type === 'reply' && data.id !== undefined && data.id !== null) {
        replyToMessageId = String(data.id)
      }
    }
    text = textParts.join('')
  }

  return {
    scene,
    targetId,
    ...(userId !== undefined ? { userId } : {}),
    ...(groupId !== undefined ? { groupId } : {}),
    contentType: audioPath !== undefined ? 'voice' : 'text',
    ...(text ? { text } : {}),
    ...(audioPath !== undefined ? { audioPath } : {}),
    ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
  }
}
