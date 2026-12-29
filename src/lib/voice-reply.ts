// src/lib/voice-reply.ts
// Message handler: commands, text echo, voice reply

import { textToSpeech } from './tts'
import { configManager } from './config'
import { getUserResponseType } from './user-config'
import { dispatchCommand } from './commands'
import { logger } from './logger'
import { processAIMessage, friendlyAIErrorMessage } from './ai'
import { callLLM } from './ai/llm-client'
import { unlinkSync } from 'fs'
import { splitMessage, calculateDelay, sleep } from './message-splitter'
import { sendText, sendVoice } from './channel/sender'
import { getOutboundContext } from './channel/outbound-context'
import type { ChannelName } from './channel/types'
import type { AIConfig } from '@/types/napcat'

interface ReplyTarget {
  channel: ChannelName
  userId: string
  replyToMessageId?: string
}

const lastReplyTime = new Map<string, number>()
const REPLY_COOLDOWN = 3000

function extractText(event: Record<string, unknown>): string | null {
  const rawMessage = event.raw_message as string || ''
  let text = rawMessage
  const message = event.message as Array<Record<string, unknown>> | undefined
  if (message && Array.isArray(message)) {
    text = message
      .filter((m) => m.type === 'text')
      .map((m) => (m.data as Record<string, unknown>)?.text as string)
      .join('') || rawMessage
  }
  if (!text || text.trim().length === 0) return null
  return text.length > 500 ? text.slice(0, 500) + '...' : text
}

function getEffectiveMode(userId: string | number): 'off' | 'always' | 'auto' {
  const config = configManager.getConfig()
  const globalMode = config.voiceReply?.mode || 'off'

  // Check if user override is allowed (compat: fallback to voiceReply.allowUserOverride)
  const allowOverride = config.commands?.allowUserOverride
    ?? config.voiceReply?.allowUserOverride
    ?? false

  // If user override is allowed, check user setting FIRST
  if (allowOverride) {
    const userMode = getUserResponseType(userId)
    if (userMode === 'voice') {
      if (!config.tts?.enabled) {
        logger.logSystem('VoiceReply: TTS not enabled, fallback to text', { userId })
        return 'off'
      }
      return 'always'
    }
    if (userMode === 'text') return 'off'
  }

  // Fall back to global mode
  return globalMode
}

async function sendTextReply(target: ReplyTarget, text: string): Promise<void> {
  const result = await sendText(
    target.channel,
    { scene: 'private', userId: target.userId },
    text,
    { replyToMessageId: target.replyToMessageId },
  )
  if (result.ok) {
    logger.logSystem('TextReply: sent', { userId: target.userId, channel: target.channel })
  } else {
    logger.logSystem('TextReply: failed', { error: result.message, channel: target.channel })
  }
}

async function sendVoiceReply(target: ReplyTarget, text: string): Promise<void> {
  const config = configManager.getConfig()
  if (!config.tts?.enabled) {
    if (target.channel === 'qqbot') {
      // 语音未启用时 QQ 通道回退文本，避免静默丢失回复
      await sendTextReply(target, text)
    }
    return
  }

  logger.logSystem('VoiceReply: processing', { userId: target.userId, text: text.slice(0, 50) })

  const ttsResult = await textToSpeech(text)
  if (!ttsResult.success || !ttsResult.audioPath) {
    logger.logSystem('VoiceReply: TTS failed', { error: ttsResult.error })
    return
  }

  try {
    const result = await sendVoice(
      target.channel,
      { scene: 'private', userId: target.userId },
      ttsResult.audioPath,
      { replyToMessageId: target.replyToMessageId, transcript: text },
    )

    if (result.ok) {
      logger.logSystem('VoiceReply: sent', { userId: target.userId, channel: target.channel })
    } else {
      logger.logSystem('VoiceReply: send failed', { error: result.message, channel: target.channel })
      // QQ 官方语音发送失败时回退文本，避免静默丢失
      if (target.channel === 'qqbot') {
        await sendTextReply(target, text)
      }
    }
  } catch (err) {
    logger.logSystem('VoiceReply: error', { error: (err as Error).message })
  } finally {
    try { unlinkSync(ttsResult.audioPath) } catch { /* ignore */ }
  }
}

/**
 * 分段发送文字消息
 * 首段立即发送，后续段按动态延迟发送
 */
async function sendTextReplySplit(target: ReplyTarget, text: string): Promise<void> {
  const segments = splitMessage(text)

  // 如果没有分隔符，fallback 为整条发送
  if (segments.length <= 1) {
    await sendTextReply(target, text)
    return
  }

  for (let i = 0; i < segments.length; i++) {
    try {
      if (i > 0) {
        const delay = calculateDelay(segments[i - 1])
        await sleep(delay)
      }
      await sendTextReply(target, segments[i])
    } catch (err) {
      logger.logSystem('TextReplySplit: segment send failed', {
        userId: target.userId,
        segment: i,
        total: segments.length,
        error: (err as Error).message,
      })
      // Abort remaining segments on failure
      return
    }
  }
}

/**
 * 分段发送语音消息
 * 首段立即发送，后续段按动态延迟发送
 */
async function sendVoiceReplySplit(target: ReplyTarget, text: string): Promise<void> {
  const segments = splitMessage(text)

  // 如果没有分隔符，fallback 为整条发送
  if (segments.length <= 1) {
    await sendVoiceReply(target, text)
    return
  }

  for (let i = 0; i < segments.length; i++) {
    if (i > 0) {
      const delay = calculateDelay(segments[i - 1])
      await sleep(delay)
    }
    try {
      await sendVoiceReply(target, segments[i])
    } catch (err) {
      logger.logSystem('VoiceReplySplit: segment failed', {
        userId: target.userId,
        segment: i,
        error: (err as Error).message,
      })
      break
    }
  }
}

/**
 * 获取第二阶段回复：基于第一阶段的内容继续回复
 * 将第一阶段的回复作为上下文，让 AI 继续回复剩余内容
 */
async function getSecondStageResponse(
  userId: string | number,
  userMessage: string,
  firstResponse: string,
  replyType: 'text' | 'voice',
  aiConfig: AIConfig,
): Promise<string | null> {
  try {
    // 构建包含第一阶段回复的上下文
    const secondStagePrompt = '你之前已经回复了用户的第一部分："${firstResponse}"。现在请继续回复剩余内容，不要重复第一部分已经说过的内容。直接给出剩余的详细内容。'

    const response = await processAIMessage(
      userId,
      userMessage + '\n\n[系统提示：你之前已经回复了第一部分："' + firstResponse + '"，现在请继续回复剩余内容，不要重复第一部分已经说过的内容]',
      replyType,
      aiConfig,
    )

    if (response.content) {
      return response.content.trim()
    }
    return null
  } catch (err) {
    logger.logSystem('SecondStageResponse: failed', { error: (err as Error).message })
    return null
  }
}

async function processIncomingMessage(event: Record<string, unknown>): Promise<boolean> {
  const postType = event.post_type as string
  if (postType !== 'message') return false

  // 忽略发出的消息，只处理收到的消息
  const selfId = event.self_id
  const rawUserId = event.user_id
  if (rawUserId === undefined || rawUserId === null || rawUserId === 0 || rawUserId === '0') return false
  const userId = String(rawUserId)
  if (selfId && userId === String(selfId)) return false

  const messageType = event.message_type as string
  if (messageType !== 'private') return false

  const channel: ChannelName = event.__channel === 'qqbot' ? 'qqbot' : 'napcat'
  const replyToMessageId = channel === 'qqbot' && event.message_id !== undefined
    ? String(event.message_id)
    : undefined
  const target: ReplyTarget = { channel, userId, replyToMessageId }

  // 提取文本内容
  const textContent = extractText(event)
  if (!textContent) return false

  // 命令处理 — 命令及其回复不写入 AI 上下文
  if (textContent.trim().startsWith('/')) {
    return dispatchCommand(event)
  }

  // Debounce（测试注入上下文可显式绕过；普通线上消息无上下文，防抖不受影响）
  if (getOutboundContext()?.bypassCooldown !== true) {
    const now = Date.now()
    if (now - (lastReplyTime.get(userId) || 0) < REPLY_COOLDOWN) return false
    lastReplyTime.set(userId, now)
  }

  // 检查 AI 是否启用
  const config = configManager.getConfig()
  if (!config.ai?.enabled) {
    // AI 未启用，走原有 echo 逻辑
    const mode = getEffectiveMode(userId)
    if (mode === 'off') {
      await sendTextReply(target, textContent)
    } else if (mode === 'always') {
      await sendVoiceReply(target, textContent)
    }
    return true
  }

  // AI 管道处理
  const startTime = Date.now()

  // 确定回复类型：用户设置 > 全局默认
  let replyType: 'text' | 'voice' = config.ai.defaultReplyType
  const userMode = getEffectiveMode(userId)
  if (userMode === 'always') replyType = 'voice'
  else if (userMode === 'off') replyType = 'text'

  // 记录 AI 请求日志
  logger.logAI({
    userId,
    direction: 'request',
    data: {
      userMessage: textContent,
    },
  })

  // 调用 AI
  const response = await processAIMessage(userId, textContent, replyType, config.ai)
  const duration = Date.now() - startTime

  if (response.error) {
    // AI 调用失败
    logger.logAI({
      userId,
      direction: 'response',
      data: {
        userMessage: textContent,
        error: response.error,
        duration,
        systemPrompt: response.promptMeta?.systemPrompt,
        personalPrompt: response.promptMeta?.personalPrompt,
        context: response.promptMeta?.context,
      },
    })
    // 友好文案（spec 5.5）：原始错误已在上方日志留存，不透出给用户
    await sendTextReply(target, friendlyAIErrorMessage(response))
    return true
  }

  // 记录 AI 响应日志
  logger.logAI({
    userId,
    direction: 'response',
    data: {
      userMessage: textContent,
      modelResponse: response.content,
      usage: response.usage,
      duration,
      systemPrompt: response.promptMeta?.systemPrompt,
      personalPrompt: response.promptMeta?.personalPrompt,
      context: response.promptMeta?.context,
      toolCall: response.toolResult ? {
        tool: response.toolResult.tool,
        args: response.toolCalls?.[0]?.function?.arguments ? JSON.parse(response.toolCalls[0].function.arguments) : {},
        success: response.toolResult.success,
        message: response.toolResult.message,
      } : undefined,
      toolCalls: response.toolCalls?.map(tc => ({
        id: tc.id,
        name: tc.function.name,
        arguments: tc.function.arguments,
      })),
    },
  })

  // 发送回复 — 检查是否为分段回复
  if (response._isSplitReply && response._firstResponse) {
    // ====== 分段回复模式 ======
    // 阶段一：发送快速首条响应
    if (replyType === 'voice') {
      await sendVoiceReply(target, response._firstResponse)
    } else {
      await sendTextReply(target, response._firstResponse)
    }

    // 短暂延迟后获取第二阶段回复
    await sleep(800)

    // 阶段二：获取完整回复（包含第一阶段上下文）
    const secondResponse = await getSecondStageResponse(
      userId,
      textContent,
      response._firstResponse,
      replyType,
      config.ai,
    )

    if (secondResponse) {
      // 发送第二阶段回复（分段）
      if (replyType === 'voice') {
        await sendVoiceReplySplit(target, secondResponse)
      } else {
        await sendTextReplySplit(target, secondResponse)
      }
    }
  } else {
    // ====== 普通回复模式 ======
    if (replyType === 'voice') {
      await sendVoiceReplySplit(target, response.content)
    } else {
      await sendTextReplySplit(target, response.content)
    }
  }

  return true
}

/**
 * 兼容既有调用方：消息处理入口（不改变返回值）。
 */
export async function handleVoiceReply(event: Record<string, unknown>): Promise<void> {
  await processIncomingMessage(event)
}

/**
 * 统一消息处理入口，供 /api/test/inject 等需要知道是否被处理的调用方使用。
 */
export async function handleIncomingMessage(event: Record<string, unknown>): Promise<boolean> {
  return processIncomingMessage(event)
}
