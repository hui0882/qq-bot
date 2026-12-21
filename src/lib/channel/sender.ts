// src/lib/channel/sender.ts
// 统一消息发送适配：按通道分发到 NapCat（OneBot 11）或 QQ 官方机器人
import { readFileSync } from 'fs'
import { napcatWS } from '@/lib/napcat-ws'
import { configManager } from '@/lib/config'
import { logger } from '@/lib/logger'
import type { ChannelName, MessageTarget, SendOptions, SendOutcome } from './types'

async function sendNapcat(
  target: MessageTarget,
  message: Array<Record<string, unknown>>,
): Promise<SendOutcome> {
  if (target.scene === 'group') {
    if (!target.groupId && target.groupId !== 0) {
      return { ok: false, message: '缺少 groupId' }
    }
  } else if (!target.userId && target.userId !== 0) {
    return { ok: false, message: '缺少 userId' }
  }

  const params: Record<string, unknown> = {
    message_type: target.scene,
    message,
  }
  if (target.scene === 'group') {
    params.group_id = String(target.groupId)
  } else {
    params.user_id = String(target.userId)
  }

  try {
    const result = await napcatWS.sendAction('send_msg', params)
    return { ok: result.status === 'ok', message: result.message }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

async function getQQBotClient() {
  const { getQQBotClient: getClient } = await import('@/lib/qqbot/client')
  return getClient()
}

/**
 * 发送文本消息
 */
export async function sendText(
  channel: ChannelName,
  target: MessageTarget,
  text: string,
  opts: SendOptions = {},
): Promise<SendOutcome> {
  if (channel === 'qqbot') {
    const client = await getQQBotClient()
    return client.sendText(target, text, opts)
  }
  return sendNapcat(target, [{ type: 'text', data: { text } }])
}

/**
 * 发送语音消息
 * NapCat 走 base64 data URI；QQ 官方机器人走富媒体上传（需要本地文件路径）
 */
export async function sendVoice(
  channel: ChannelName,
  target: MessageTarget,
  audioPath: string,
  opts: SendOptions = {},
): Promise<SendOutcome> {
  if (channel === 'qqbot') {
    const client = await getQQBotClient()
    return client.sendVoice(target, audioPath, opts)
  }

  try {
    const config = configManager.getConfig()
    const format = config.tts?.format || 'wav'
    const mimeType = format === 'mp3' ? 'audio/mpeg' : `audio/${format}`
    const base64Audio = readFileSync(audioPath).toString('base64')
    return await sendNapcat(target, [
      { type: 'record', data: { file: `data:${mimeType};base64,${base64Audio}` } },
    ])
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    logger.logSystem('ChannelSender: 读取语音文件失败', { audioPath, error: message })
    return { ok: false, message }
  }
}
