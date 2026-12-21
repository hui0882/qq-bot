// src/lib/qqbot/client.ts
// QQ 官方机器人客户端（基于 qq-official-bot SDK，WebSocket 模式）
import type { QQBotConfig } from '@/types/napcat'
import { logger } from '@/lib/logger'
import type { MessageTarget, SendOptions, SendOutcome } from '@/lib/channel/types'
import { normalizeQQBotPrivateMessage, type QQBotPrivateMessageLike } from './message'

export type QQBotStatus = 'disconnected' | 'connecting' | 'connected' | 'error'

type QQBotSdk = typeof import('qq-official-bot')
type QQBotInstance = InstanceType<QQBotSdk['Bot']>

/** 同一 msg_id 的被动回复 msg_seq 计数器（SDK 要求同一 msg_id 多次回复时 msg_seq 递增） */
const msgSeqByMessage = new Map<string, number>()

function nextMsgSeq(messageId: string): number {
  const seq = (msgSeqByMessage.get(messageId) ?? 0) + 1
  msgSeqByMessage.set(messageId, seq)
  if (msgSeqByMessage.size > 1000) {
    const oldest = msgSeqByMessage.keys().next().value
    if (oldest !== undefined) msgSeqByMessage.delete(oldest)
  }
  return seq
}

class QQBotClient {
  private bot: QQBotInstance | null = null
  private sdk: QQBotSdk | null = null
  private status: QQBotStatus = 'disconnected'
  private configKey = ''
  private messageHandler: ((event: Record<string, unknown>) => void) | null = null

  setMessageHandler(handler: (event: Record<string, unknown>) => void): void {
    this.messageHandler = handler
  }

  makeConfigKey(cfg: QQBotConfig): string {
    return `${cfg.appId ?? ''}:${cfg.clientSecret ?? ''}`
  }

  getStatus(): QQBotStatus {
    return this.status
  }

  getConfigKey(): string {
    return this.configKey
  }

  isConfigured(cfg: QQBotConfig): boolean {
    return Boolean(cfg?.appId?.trim() && cfg?.clientSecret?.trim())
  }

  async start(cfg: QQBotConfig): Promise<void> {
    await this.stop()

    if (!this.isConfigured(cfg)) {
      logger.logSystem('QQBot: 未配置 AppID/ClientSecret，跳过连接')
      return
    }

    this.status = 'connecting'
    try {
      const sdk: QQBotSdk = await import('qq-official-bot')
      this.sdk = sdk

      const bot = new sdk.Bot({
        appid: cfg.appId.trim(),
        secret: cfg.clientSecret.trim(),
        intents: ['GROUP_AND_C2C_EVENT'],
        mode: sdk.ReceiverMode.WEBSOCKET,
        logLevel: 'info',
      })

      bot.on('message.private', (event) => {
        const raw = event as unknown as QQBotPrivateMessageLike
        // 单聊只处理 friend（频道私信 direct 暂不接入）
        if (raw.sub_type && raw.sub_type !== 'friend') return
        const normalized = normalizeQQBotPrivateMessage(raw)
        if (!normalized) return
        try {
          this.messageHandler?.(normalized)
        } catch (err) {
          logger.logSystem('QQBot: 消息处理异常', {
            error: err instanceof Error ? err.message : String(err),
          })
        }
      })

      bot.on('message.group', (event) => {
        const e = event as unknown as Record<string, unknown>
        const sender = e.sender as Record<string, unknown> | undefined
        logger.logSystem('QQBot: 收到群消息（暂不处理）', {
          groupId: e.group_id,
          userId: e.user_id || sender?.user_openid,
        })
      })

      bot.on('error', (err) => {
        logger.logSystem('QQBot: 连接错误', {
          error: err instanceof Error ? err.message : String(err),
        })
      })

      await bot.start()
      this.bot = bot
      this.configKey = this.makeConfigKey(cfg)
      this.status = 'connected'
      logger.logSystem('QQBot: 已启动连接', { appId: cfg.appId })
    } catch (err) {
      this.status = 'error'
      this.bot = null
      this.sdk = null
      this.configKey = ''
      logger.logSystem('QQBot: 启动失败', {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  async stop(): Promise<void> {
    const bot = this.bot
    this.bot = null
    this.configKey = ''
    if (bot) {
      try {
        await bot.stop()
        logger.logSystem('QQBot: 已停止连接')
      } catch (err) {
        logger.logSystem('QQBot: 停止连接异常', {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    this.status = 'disconnected'
  }

  private buildSendArgs(opts: SendOptions): {
    source?: { id: string }
    options?: { msgSeq: number }
  } {
    const source = opts.replyToMessageId ? { id: opts.replyToMessageId } : undefined
    const seq = opts.msgSeq ?? (opts.replyToMessageId ? nextMsgSeq(opts.replyToMessageId) : undefined)
    return { source, options: seq !== undefined ? { msgSeq: seq } : undefined }
  }

  private getTargetEntry(target: MessageTarget) {
    if (!this.bot) throw new Error('QQBot 未连接')
    if (target.scene === 'group') {
      if (!target.groupId && target.groupId !== 0) throw new Error('缺少 groupId')
      return this.bot.group(String(target.groupId))
    }
    if (!target.userId && target.userId !== 0) throw new Error('缺少 userId')
    return this.bot.user(String(target.userId))
  }

  async sendText(target: MessageTarget, text: string, opts: SendOptions = {}): Promise<SendOutcome> {
    try {
      const entry = this.getTargetEntry(target)
      const { source, options } = this.buildSendArgs(opts)
      await entry.send(text, source, options)
      return { ok: true }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logger.logSystem('QQBot: 发送文本失败', { error: message })
      return { ok: false, message }
    }
  }

  async sendVoice(target: MessageTarget, audioPath: string, opts: SendOptions = {}): Promise<SendOutcome> {
    try {
      if (!this.sdk) {
        this.sdk = await import('qq-official-bot')
      }
      const entry = this.getTargetEntry(target)
      const { source, options } = this.buildSendArgs(opts)
      await entry.send([this.sdk.segment.audio(audioPath)], source, options)
      return { ok: true }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logger.logSystem('QQBot: 发送语音失败', { error: message })
      return { ok: false, message }
    }
  }
}

const globalForQQBot = globalThis as unknown as { __qqBotClient?: QQBotClient }

export function getQQBotClient(): QQBotClient {
  if (!globalForQQBot.__qqBotClient) {
    globalForQQBot.__qqBotClient = new QQBotClient()
  }
  return globalForQQBot.__qqBotClient
}
