// src/lib/friend-request.ts
// Auto or manual friend request handling

import { napcatWS } from './napcat-ws'
import { configManager } from './config'
import { logger } from './logger'
import { memoryManager } from './memory'

export interface PendingFriendRequest {
  flag: string
  userId: number
  nickname: string
  comment: string
  timestamp: number
  source: string
}

// In-memory store for pending requests (manual mode)
const pendingRequests: PendingFriendRequest[] = []

export function getPendingRequests(): PendingFriendRequest[] {
  return [...pendingRequests]
}

export function removePendingRequest(flag: string): void {
  const idx = pendingRequests.findIndex((r) => r.flag === flag)
  if (idx >= 0) pendingRequests.splice(idx, 1)
}

export async function handleFriendRequestEvent(event: Record<string, unknown>): Promise<void> {
  const postType = event.post_type as string
  const requestType = event.request_type as string
  if (postType !== 'request' || requestType !== 'friend') return

  const flag = event.flag as string
  const userId = event.user_id as number
  const comment = (event.comment as string) || ''
  const nickname = (event.sender as Record<string, unknown>)?.nickname as string || `User ${userId}`

  if (!flag) return

  const config = configManager.getConfig()
  const mode = config.friendRequest?.mode || 'auto'

  logger.logSystem('FriendRequest: received', { userId, nickname, comment, mode })

  if (mode === 'auto') {
    // Auto-approve
    const result = await napcatWS.sendAction('set_friend_add_request', {
      flag,
      approve: true,
      remark: nickname,
    })
    if (result.status === 'ok') {
      logger.logSystem('FriendRequest: auto-approved', { userId, nickname })
    } else {
      logger.logSystem('FriendRequest: auto-approve failed', { error: result.message })
    }
  } else {
    // Manual mode - store for later
    pendingRequests.push({
      flag,
      userId,
      nickname,
      comment,
      timestamp: Date.now(),
      source: 'friend_request',
    })
    logger.logSystem('FriendRequest: pending (manual mode)', { userId, nickname })
  }
}

export async function approveFriendRequest(flag: string, remark?: string): Promise<{ success: boolean; message?: string }> {
  const result = await napcatWS.sendAction('set_friend_add_request', {
    flag,
    approve: true,
    ...(remark ? { remark } : {}),
  })
  if (result.status === 'ok') {
    removePendingRequest(flag)
    logger.logSystem('FriendRequest: approved', { flag })
    return { success: true }
  }
  return { success: false, message: result.message }
}

export async function rejectFriendRequest(flag: string): Promise<{ success: boolean; message?: string }> {
  const result = await napcatWS.sendAction('set_friend_add_request', {
    flag,
    approve: false,
  })
  if (result.status === 'ok') {
    removePendingRequest(flag)
    logger.logSystem('FriendRequest: rejected', { flag })
    return { success: true }
  }
  return { success: false, message: result.message }
}

/**
 * 处理好友添加成功的通知事件
 * 发送欢迎消息并记录到 AI 上下文
 */
export async function handleFriendAddNotice(event: Record<string, unknown>): Promise<void> {
  const postType = event.post_type as string
  const noticeType = event.notice_type as string
  if (postType !== 'notice' || noticeType !== 'friend_add') return

  const userId = event.user_id as number
  if (!userId) return

  const config = configManager.getConfig()
  const welcomeMessage = config.friendRequest?.welcomeMessage

  if (!welcomeMessage || welcomeMessage.trim().length === 0) {
    logger.logSystem('WelcomeMessage: skipped (not configured)', { userId })
    return
  }

  logger.logSystem('WelcomeMessage: sending', { userId, message: welcomeMessage.slice(0, 50) })

  // 统一走 sender，确保 dry-run 与投递追踪生效（动态导入避免 napcat-ws 循环依赖）
  const { sendText } = await import('./channel/sender')
  const result = await sendText(
    'napcat',
    { scene: 'private', userId },
    welcomeMessage,
  )

  if (result.ok) {
    logger.logSystem('WelcomeMessage: sent', {
      userId,
      ...(result.dryRun ? { dryRun: true, simulated: true } : {}),
    })

    // 记录到 Memory（作为系统事件）；dry-run 不产生真实会话副作用
    if (!result.dryRun) {
      try {
        memoryManager.saveConversation(String(userId), '[好友添加]', welcomeMessage)
        logger.logSystem('WelcomeMessage: saved to memory', { userId })
      } catch (err) {
        logger.logSystem('WelcomeMessage: save memory failed', { error: (err as Error).message })
      }
    }
  } else {
    logger.logSystem('WelcomeMessage: send failed', { error: result.message })
  }
}
