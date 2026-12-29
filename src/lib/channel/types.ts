// src/lib/channel/types.ts
import type { ActiveChannel } from '@/types/napcat'

export type ChannelName = ActiveChannel
export type MessageScene = 'private' | 'group'

export interface MessageTarget {
  scene: MessageScene
  userId?: string | number
  groupId?: string | number
}

export interface SendOptions {
  /** QQ 官方机器人被动回复使用的消息 ID */
  replyToMessageId?: string
  /** QQ 官方机器人 msg_seq（同一 msg_id 多次回复时递增） */
  msgSeq?: number
  /** 语音消息的文字内容，用于 outbound dry-run 日志与投递记录 */
  transcript?: string
}

export interface SendResult {
  ok: boolean
  message?: string
  /** 本次发送是否由 dry-run 模拟，没有真正触达通道 */
  dryRun?: boolean
}

/** 兼容既有调用方使用的名称 */
export type SendOutcome = SendResult
