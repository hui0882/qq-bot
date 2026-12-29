// src/lib/channel/sender.ts
// 统一消息发送适配：按通道分发到 NapCat（OneBot 11）或 QQ 官方机器人
import { readFileSync } from 'fs'
import { napcatWS } from '@/lib/napcat-ws'
import { configManager } from '@/lib/config'
import { logger } from '@/lib/logger'
import {
  isOutboundDryRunActive,
  recordOutboundDelivery,
  type OutboundContentType,
  type OutboundDeliveryRecord,
} from './outbound-context'
import type {
  ChannelName,
  MessageScene,
  MessageTarget,
  SendOptions,
  SendOutcome,
} from './types'

function getTargetIdentity(target: MessageTarget): {
  scene: MessageScene
  targetId?: string
  userId?: string
  groupId?: string
} {
  const scene: MessageScene = target?.scene === 'group' ? 'group' : 'private'
  const userId = scene === 'private' && target?.userId !== undefined && target?.userId !== null
    ? String(target.userId)
    : undefined
  const groupId = scene === 'group' && target?.groupId !== undefined && target?.groupId !== null
    ? String(target.groupId)
    : undefined
  return {
    scene,
    targetId: scene === 'group' ? groupId : userId,
    ...(userId !== undefined ? { userId } : {}),
    ...(groupId !== undefined ? { groupId } : {}),
  }
}

function validateTarget(target: MessageTarget | undefined): string | null {
  if (!target) return '缺少目标'
  if (target.scene === 'group') {
    if (target.groupId === undefined || target.groupId === null || target.groupId === '') {
      return '缺少 groupId'
    }
  } else if (target.userId === undefined || target.userId === null || target.userId === '') {
    return '缺少 userId'
  }
  return null
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

interface DeliveryParams {
  channel: ChannelName
  target: MessageTarget
  contentType: OutboundContentType
  opts: SendOptions
  text?: string
  audioPath?: string
  dryRun: boolean
  ok: boolean
  error?: string
}

function recordDelivery(params: DeliveryParams): OutboundDeliveryRecord {
  const identity = getTargetIdentity(params.target)
  const record: OutboundDeliveryRecord = {
    channel: params.channel,
    scene: identity.scene,
    ...(identity.targetId !== undefined ? { targetId: identity.targetId } : {}),
    ...(identity.userId !== undefined ? { userId: identity.userId } : {}),
    ...(identity.groupId !== undefined ? { groupId: identity.groupId } : {}),
    contentType: params.contentType,
    ...(params.text !== undefined ? { text: params.text } : {}),
    ...(params.opts.transcript !== undefined ? { transcript: params.opts.transcript } : {}),
    ...(params.audioPath !== undefined ? { audioPath: params.audioPath } : {}),
    ...(params.opts.replyToMessageId !== undefined
      ? { replyToMessageId: params.opts.replyToMessageId }
      : {}),
    dryRun: params.dryRun,
    ok: params.ok,
    ...(params.error !== undefined ? { error: params.error } : {}),
    timestamp: Date.now(),
  }

  recordOutboundDelivery(record)
  return record
}

function simulateDryRun(
  channel: ChannelName,
  target: MessageTarget,
  contentType: OutboundContentType,
  opts: SendOptions,
  payload: { text?: string; audioPath?: string },
): SendOutcome {
  const identity = getTargetIdentity(target)

  logger.logDryRunOutbound({
    channel,
    scene: identity.scene,
    ...(identity.userId !== undefined ? { userId: identity.userId } : {}),
    ...(identity.groupId !== undefined ? { groupId: identity.groupId } : {}),
    ...(identity.targetId !== undefined ? { targetId: identity.targetId } : {}),
    contentType,
    ...(payload.text !== undefined ? { text: payload.text } : {}),
    ...(opts.transcript !== undefined ? { transcript: opts.transcript } : {}),
    ...(payload.audioPath !== undefined ? { audioPath: payload.audioPath } : {}),
    ...(opts.replyToMessageId !== undefined
      ? { replyToMessageId: opts.replyToMessageId }
      : {}),
    simulated: true,
    dryRun: true,
  })

  recordDelivery({
    channel,
    target,
    contentType,
    opts,
    text: payload.text,
    audioPath: payload.audioPath,
    dryRun: true,
    ok: true,
  })

  return { ok: true, dryRun: true }
}

async function sendNapcat(
  target: MessageTarget,
  message: Array<Record<string, unknown>>,
): Promise<SendOutcome> {
  const validationError = validateTarget(target)
  if (validationError) {
    return { ok: false, message: validationError }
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
    return { ok: false, message: errorMessage(err) }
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
  const validationError = validateTarget(target)
  const dryRun = isOutboundDryRunActive()

  if (validationError) {
    recordDelivery({
      channel,
      target,
      contentType: 'text',
      opts,
      text,
      dryRun,
      ok: false,
      error: validationError,
    })
    return { ok: false, message: validationError }
  }

  // dry-run 必须在任何通道连接/SDK 调用之前拦截
  if (dryRun) {
    return simulateDryRun(channel, target, 'text', opts, { text })
  }

  try {
    let result: SendOutcome
    if (channel === 'qqbot') {
      const client = await getQQBotClient()
      result = await client.sendText(target, text, opts)
    } else {
      result = await sendNapcat(target, [{ type: 'text', data: { text } }])
    }

    recordDelivery({
      channel,
      target,
      contentType: 'text',
      opts,
      text,
      dryRun: false,
      ok: result.ok,
      error: result.ok ? undefined : result.message,
    })
    return result
  } catch (err) {
    const message = errorMessage(err)
    logger.logSystem('ChannelSender: 发送文本失败', { channel, error: message })
    recordDelivery({
      channel,
      target,
      contentType: 'text',
      opts,
      text,
      dryRun: false,
      ok: false,
      error: message,
    })
    return { ok: false, message }
  }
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
  const validationError = validateTarget(target)
  const dryRun = isOutboundDryRunActive()

  if (validationError) {
    recordDelivery({
      channel,
      target,
      contentType: 'voice',
      opts,
      audioPath,
      dryRun,
      ok: false,
      error: validationError,
    })
    return { ok: false, message: validationError }
  }

  if (typeof audioPath !== 'string' || audioPath.trim().length === 0) {
    recordDelivery({
      channel,
      target,
      contentType: 'voice',
      opts,
      audioPath,
      dryRun,
      ok: false,
      error: '缺少 audioPath',
    })
    return { ok: false, message: '缺少 audioPath' }
  }

  // dry-run 必须在读取语音文件、连接通道或调用 SDK 之前拦截
  if (dryRun) {
    return simulateDryRun(channel, target, 'voice', opts, { audioPath })
  }

  if (channel === 'qqbot') {
    try {
      const client = await getQQBotClient()
      const result = await client.sendVoice(target, audioPath, opts)
      recordDelivery({
        channel,
        target,
        contentType: 'voice',
        opts,
        audioPath,
        dryRun: false,
        ok: result.ok,
        error: result.ok ? undefined : result.message,
      })
      return result
    } catch (err) {
      const message = errorMessage(err)
      logger.logSystem('ChannelSender: 发送语音失败', { channel, error: message })
      recordDelivery({
        channel,
        target,
        contentType: 'voice',
        opts,
        audioPath,
        dryRun: false,
        ok: false,
        error: message,
      })
      return { ok: false, message }
    }
  }

  let base64Audio: string
  try {
    const config = configManager.getConfig()
    const format = config.tts?.format || 'wav'
    const mimeType = format === 'mp3' ? 'audio/mpeg' : `audio/${format}`
    base64Audio = readFileSync(audioPath).toString('base64')
    const result = await sendNapcat(target, [
      { type: 'record', data: { file: `data:${mimeType};base64,${base64Audio}` } },
    ])
    recordDelivery({
      channel,
      target,
      contentType: 'voice',
      opts,
      audioPath,
      dryRun: false,
      ok: result.ok,
      error: result.ok ? undefined : result.message,
    })
    return result
  } catch (err) {
    const message = errorMessage(err)
    logger.logSystem('ChannelSender: 读取语音文件失败', { audioPath, error: message })
    recordDelivery({
      channel,
      target,
      contentType: 'voice',
      opts,
      audioPath,
      dryRun: false,
      ok: false,
      error: message,
    })
    return { ok: false, message }
  }
}
