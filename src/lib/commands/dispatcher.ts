// src/lib/commands/dispatcher.ts
// Generic command dispatcher: parse → validate args → check conditions → call handler

import { configManager } from '../config'
import { logger } from '../logger'
import { sendText } from '../channel/sender'
import type { ChannelName } from '../channel/types'
import { getHandler } from './registry'
import type { CommandDefinition, CommandConditions } from '@/types/napcat'
import type { CommandContext, CommandResult } from './types'

// Import handlers to trigger registration
import './handlers/index'

function extractText(event: Record<string, unknown>): string | null {
  const rawMessage = (event.raw_message as string) || ''
  let text = rawMessage
  const message = event.message as Array<Record<string, unknown>> | undefined
  if (message && Array.isArray(message)) {
    text =
      message
        .filter((m) => m.type === 'text')
        .map((m) => ((m.data as Record<string, unknown>)?.text as string))
        .join('') || rawMessage
  }
  if (!text || text.trim().length === 0) return null
  return text.trim()
}

function parseCommand(text: string): { name: string; args: string[] } | null {
  if (!text.startsWith('/')) return null
  const parts = text.split(/\s+/)
  const name = parts[0].toLowerCase().slice(1) // remove leading /
  return { name, args: parts.slice(1) }
}

function findDefinition(name: string): CommandDefinition | null {
  const config = configManager.getConfig()
  const definitions = config.commands?.definitions || []
  return definitions.find((d) => d.name === name && d.enabled) || null
}

function validateArgs(
  args: string[],
  definition: CommandDefinition,
): string | null {
  if (!definition.args) return null

  for (let i = 0; i < definition.args.length; i++) {
    const argDef = definition.args[i]
    const value = args[i]

    if (argDef.required && !value) {
      return `❌ 缺少必填参数: ${argDef.name}\n\n用法: ${definition.usage}`
    }

    if (value && argDef.values && !argDef.values.includes(value)) {
      return `❌ 无效参数: ${value}\n\n允许的值: ${argDef.values.join(', ')}`
    }
  }

  return null
}

async function checkConditions(
  conditions: CommandConditions | undefined,
  _userId: string | number,
): Promise<string | null> {
  if (!conditions) return null

  const config = configManager.getConfig()

  // allowUserOverride check (per-command condition)
  if (conditions.requireAllowUserOverride) {
    const allowOverride =
      config.commands?.allowUserOverride ??
      config.voiceReply?.allowUserOverride ??
      false
    if (!allowOverride) {
      return '⚠️ 当前由管理员统一配置回复模式，无法自定义'
    }
  }

  // TTS enabled check
  if (conditions.requireTtsEnabled) {
    if (!config.tts?.enabled) {
      return '⚠️ 语音功能未启用，无法切换为语音模式'
    }
  }

  return null
}

async function sendReply(event: Record<string, unknown>, text: string): Promise<void> {
  const channel: ChannelName = event.__channel === 'qqbot' ? 'qqbot' : 'napcat'
  const userId = event.user_id
  if (userId === undefined || userId === null) return
  const replyToMessageId = channel === 'qqbot' && event.message_id !== undefined
    ? String(event.message_id)
    : undefined

  const result = await sendText(
    channel,
    { scene: 'private', userId: String(userId) },
    text,
    { replyToMessageId },
  )
  if (!result.ok) {
    logger.logSystem('Command: reply failed', { channel, error: result.message })
  }
}

export async function dispatchCommand(
  event: Record<string, unknown>,
): Promise<boolean> {
  const postType = event.post_type as string
  if (postType !== 'message') return false

  const messageType = event.message_type as string
  if (messageType !== 'private') return false

  const userId = event.user_id as string | number | undefined
  if (userId === undefined || userId === null || userId === 0 || userId === '0') return false

  const text = extractText(event)
  if (!text) return false

  // Check if commands are enabled
  const config = configManager.getConfig()
  if (config.commands?.enabled === false) return false

  const parsed = parseCommand(text)
  if (!parsed) return false

  logger.logSystem('Command: received', { userId, text: text.slice(0, 50) })

  // Bare /
  if (parsed.name === '') {
    await sendReply(event, '💡 请输入 /help 查看所有可用命令')
    return true
  }

  // Find command definition
  const definition = findDefinition(parsed.name)
  if (!definition) {
    await sendReply(
      event,
      `❌ 未知命令: /${parsed.name}\n\n输入 /help 查看所有可用命令`,
    )
    return true
  }

  // Validate args
  const argError = validateArgs(parsed.args, definition)
  if (argError) {
    await sendReply(event, argError)
    return true
  }

  // Check conditions
  const conditionError = await checkConditions(definition.conditions, userId)
  if (conditionError) {
    await sendReply(event, conditionError)
    return true
  }

  // Find and call handler
  const handler = getHandler(definition.handler)
  if (!handler) {
    logger.logSystem('Command: handler not found', {
      handler: definition.handler,
    })
    await sendReply(event, '❌ 命令处理异常，请联系管理员')
    return true
  }

  const ctx: CommandContext = {
    userId,
    rawText: text,
    commandName: parsed.name,
    args: parsed.args,
    definition,
  }

  try {
    const result: CommandResult = await handler(ctx)
    if (result.reply) {
      await sendReply(event, result.reply)
    }
    logger.logSystem('Command: handled', { command: parsed.name, userId })
    return result.handled
  } catch (err) {
    logger.logSystem('Command: handler error', {
      command: parsed.name,
      error: (err as Error).message,
    })
    await sendReply(event, '❌ 命令执行出错，请稍后重试')
    return true
  }
}
