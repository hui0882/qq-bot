// src/lib/qqbot/message.ts
// QQ 官方机器人单聊事件 → 内部统一消息事件（兼容现有消息处理流程）

export interface QQBotPrivateMessageLike {
  id?: string
  message_id?: string
  content?: string
  timestamp?: string | number
  user_id?: string
  sub_type?: string
  sender?: {
    user_openid?: string
    user_name?: string
    member_nickname?: string
  }
}

/**
 * 将 QQ 官方机器人私聊事件归一化为现有流程可消费的事件对象。
 * 官方单聊事件使用 user_openid 作为用户标识，不是 QQ 号。
 */
export function normalizeQQBotPrivateMessage(
  raw: QQBotPrivateMessageLike,
): Record<string, unknown> | null {
  const content = typeof raw.content === 'string' ? raw.content : ''
  const userId = String(raw.user_id || raw.sender?.user_openid || '')
  const messageId = String(raw.message_id || raw.id || '')
  if (!userId || !messageId) return null

  return {
    post_type: 'message',
    message_type: 'private',
    sub_type: 'friend',
    self_id: 0,
    user_id: userId,
    message_id: messageId,
    raw_message: content,
    message: [{ type: 'text', data: { text: content } }],
    sender: {
      user_id: userId,
      nickname: raw.sender?.member_nickname || raw.sender?.user_name || '',
    },
    time: Math.floor(Date.now() / 1000),
    __channel: 'qqbot',
  }
}
