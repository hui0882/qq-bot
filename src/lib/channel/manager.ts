// src/lib/channel/manager.ts
// 通道生命周期管理：按生效通道启动/停止 QQ 官方机器人或 NapCat 连接
import type { ActiveChannel } from '@/types/napcat'
import { configManager } from '@/lib/config'
import { napcatWS } from '@/lib/napcat-ws'
import { logger } from '@/lib/logger'
import { getQQBotClient, type QQBotStatus } from '@/lib/qqbot/client'
import { handleVoiceReply } from '@/lib/voice-reply'
import { resolveEffectiveChannel } from './policy'
import type { ChannelName } from './types'

export interface ChannelState {
  /** 当前实际生效的通道 */
  active: ChannelName
  /** 配置文件中记录的通道选择 */
  configured: ActiveChannel
  /** 是否允许在 Web 端切换通道（配置文件开关） */
  switcherEnabled: boolean
  qqbotStatus: QQBotStatus
  qqbotConfigured: boolean
  napcatStatus: string
}

class ChannelManager {
  private started = false
  private applyQueue: Promise<void> = Promise.resolve()

  constructor() {
    getQQBotClient().setMessageHandler((event) => {
      logger.logEvent(event)
      void handleVoiceReply(event).catch((err) => {
        logger.logSystem('QQBot: 消息处理异常', {
          error: err instanceof Error ? err.message : String(err),
        })
      })
    })

    configManager.onUpdate((_config, keys) => {
      if (keys.some((k) => k.startsWith('channel.') || k.startsWith('qqbot.') || k.startsWith('ws.'))) {
        void this.enqueueApply()
      }
    })
  }

  ensureStarted(): void {
    if (this.started) return
    this.started = true
    void this.enqueueApply()
  }

  private enqueueApply(): Promise<void> {
    this.applyQueue = this.applyQueue
      .then(() => this.applyNow())
      .catch((err) => {
        logger.logSystem('ChannelManager: 应用通道配置失败', {
          error: err instanceof Error ? err.message : String(err),
        })
      })
    return this.applyQueue
  }

  private async applyNow(): Promise<void> {
    const config = configManager.getConfig()
    const effective = resolveEffectiveChannel(config)
    const qqbotClient = getQQBotClient()

    if (effective === 'napcat') {
      await qqbotClient.stop()
      if (napcatWS.getStatus() !== 'connected' && napcatWS.getStatus() !== 'connecting') {
        napcatWS.connect()
      }
      logger.logSystem('ChannelManager: 当前通道 NapCat')
      return
    }

    // 默认走 QQ 官方机器人；确保 NapCat 连接处于停止状态
    napcatWS.disconnect()

    if (!qqbotClient.isConfigured(config.qqbot)) {
      await qqbotClient.stop()
      logger.logSystem('ChannelManager: 当前通道 QQ 官方机器人（未配置 AppID/ClientSecret）')
      return
    }

    const configKey = qqbotClient.makeConfigKey(config.qqbot)
    if (qqbotClient.getConfigKey() !== configKey || qqbotClient.getStatus() !== 'connected') {
      await qqbotClient.start(config.qqbot)
    }
  }

  async switchChannel(channel: ActiveChannel): Promise<{ success: boolean; message?: string }> {
    const config = configManager.getConfig()

    if (channel !== 'qqbot' && channel !== 'napcat') {
      return { success: false, message: '无效的通道' }
    }
    if (channel === 'napcat' && config.channel?.switcherEnabled !== true) {
      return {
        success: false,
        message: 'NapCat 通道切换未启用（需在配置文件中将 channel.switcherEnabled 设为 true）',
      }
    }

    configManager.updateConfig({
      channel: {
        active: channel,
        switcherEnabled: config.channel.switcherEnabled === true,
      },
    })
    await this.enqueueApply()
    logger.logSystem('ChannelManager: 通道已切换', { channel })
    return { success: true }
  }

  getState(): ChannelState {
    const config = configManager.getConfig()
    const qqbotClient = getQQBotClient()
    return {
      active: resolveEffectiveChannel(config),
      configured: config.channel.active,
      switcherEnabled: config.channel.switcherEnabled === true,
      qqbotStatus: qqbotClient.getStatus(),
      qqbotConfigured: qqbotClient.isConfigured(config.qqbot),
      napcatStatus: napcatWS.getStatus(),
    }
  }
}

const globalForChannel = globalThis as unknown as { __channelManager?: ChannelManager }

export function getChannelManager(): ChannelManager {
  if (!globalForChannel.__channelManager) {
    globalForChannel.__channelManager = new ChannelManager()
  }
  return globalForChannel.__channelManager
}
