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
}

export interface SendOutcome {
  ok: boolean
  message?: string
}
