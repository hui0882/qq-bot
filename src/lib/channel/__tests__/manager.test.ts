/**
 * ChannelManager 单元测试（全离线 mock，不连接真实 NapCat/QQ，不读写真实配置）
 *
 * 覆盖：qqbot/napcat 按策略启动、配置热更新重载、switcherEnabled 关闭时的切换拦截、
 * 状态上报、消息处理入口与队列异常恢复。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { PlatformConfig, QQBotConfig } from '@/types/napcat'

interface QQBotClientMock {
  setMessageHandler: ReturnType<typeof vi.fn>
  getStatus: ReturnType<typeof vi.fn>
  isConfigured: ReturnType<typeof vi.fn>
  makeConfigKey: ReturnType<typeof vi.fn>
  getConfigKey: ReturnType<typeof vi.fn>
  start: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
}

const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  updateConfig: vi.fn(),
  onUpdate: vi.fn(),
  setMessageHandler: vi.fn(),
  qqbotGetStatus: vi.fn(),
  qqbotIsConfigured: vi.fn(),
  qqbotMakeConfigKey: vi.fn(),
  qqbotGetConfigKey: vi.fn(),
  qqbotStart: vi.fn(),
  qqbotStop: vi.fn(),
  napcatGetStatus: vi.fn(),
  napcatConnect: vi.fn(),
  napcatDisconnect: vi.fn(),
  logSystem: vi.fn(),
  logEvent: vi.fn(),
  handleVoiceReply: vi.fn(),
}))

const qqbotClient: QQBotClientMock = {
  setMessageHandler: mocks.setMessageHandler,
  getStatus: mocks.qqbotGetStatus,
  isConfigured: mocks.qqbotIsConfigured,
  makeConfigKey: mocks.qqbotMakeConfigKey,
  getConfigKey: mocks.qqbotGetConfigKey,
  start: mocks.qqbotStart,
  stop: mocks.qqbotStop,
}

vi.mock('@/lib/config', () => ({
  configManager: {
    getConfig: mocks.getConfig,
    updateConfig: mocks.updateConfig,
    onUpdate: mocks.onUpdate,
  },
}))

vi.mock('@/lib/napcat-ws', () => ({
  napcatWS: {
    getStatus: mocks.napcatGetStatus,
    connect: mocks.napcatConnect,
    disconnect: mocks.napcatDisconnect,
  },
}))

vi.mock('@/lib/logger', () => ({
  logger: {
    logSystem: mocks.logSystem,
    logEvent: mocks.logEvent,
  },
}))

vi.mock('@/lib/qqbot/client', () => ({
  getQQBotClient: () => qqbotClient,
}))

vi.mock('@/lib/voice-reply', () => ({
  handleVoiceReply: mocks.handleVoiceReply,
}))

import { getChannelManager } from '../manager'

type ChannelConfigShape = PlatformConfig['channel']
type QQBotConfigShape = PlatformConfig['qqbot']

let currentConfig: { channel: ChannelConfigShape; qqbot: QQBotConfigShape }
let updateListener: ((config: PlatformConfig, keys: string[]) => void) | null = null

function asPlatformConfig(): PlatformConfig {
  return currentConfig as unknown as PlatformConfig
}

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  vi.clearAllMocks()
  delete (globalThis as { __channelManager?: unknown }).__channelManager
  updateListener = null
  currentConfig = {
    channel: { active: 'qqbot', switcherEnabled: false },
    qqbot: { appId: 'test-app-id', clientSecret: 'test-client-secret' },
  }

  mocks.getConfig.mockImplementation(() => asPlatformConfig())
  mocks.updateConfig.mockImplementation((partial: Partial<PlatformConfig>) => {
    currentConfig = {
      channel: { ...currentConfig.channel, ...(partial.channel ?? {}) },
      qqbot: { ...currentConfig.qqbot, ...(partial.qqbot ?? {}) },
    }
  })
  mocks.onUpdate.mockImplementation(
    (listener: (config: PlatformConfig, keys: string[]) => void) => {
      updateListener = listener
      return () => {}
    },
  )
  mocks.qqbotGetStatus.mockReturnValue('disconnected')
  mocks.qqbotGetConfigKey.mockReturnValue('')
  mocks.qqbotIsConfigured.mockImplementation((cfg: QQBotConfig) =>
    Boolean(cfg?.appId?.trim() && cfg?.clientSecret?.trim()),
  )
  mocks.qqbotMakeConfigKey.mockImplementation((cfg: QQBotConfig) =>
    `${cfg?.appId ?? ''}:${cfg?.clientSecret ?? ''}`,
  )
  mocks.qqbotStart.mockResolvedValue(undefined)
  mocks.qqbotStop.mockResolvedValue(undefined)
  mocks.napcatGetStatus.mockReturnValue('disconnected')
  mocks.handleVoiceReply.mockResolvedValue(undefined)
})

describe('ChannelManager 按配置启动通道', () => {
  it('qqbot 已配置且为生效通道时：断开 NapCat 并启动 QQBotClient', async () => {
    const manager = getChannelManager()

    manager.ensureStarted()
    manager.ensureStarted()
    await flushAsync()

    expect(mocks.napcatDisconnect).toHaveBeenCalledTimes(1)
    expect(mocks.qqbotStart).toHaveBeenCalledTimes(1)
    expect(mocks.qqbotStart).toHaveBeenCalledWith(currentConfig.qqbot)
    expect(mocks.qqbotStop).not.toHaveBeenCalled()
  })

  it('qqbot 未配置时：停止 QQBotClient、断开 NapCat 且不启动连接', async () => {
    currentConfig.qqbot = { appId: '', clientSecret: '' }
    const manager = getChannelManager()

    manager.ensureStarted()
    await flushAsync()

    expect(mocks.qqbotStop).toHaveBeenCalledTimes(1)
    expect(mocks.qqbotStart).not.toHaveBeenCalled()
    expect(mocks.napcatDisconnect).toHaveBeenCalledTimes(1)
    expect(mocks.logSystem).toHaveBeenCalledWith(
      'ChannelManager: 当前通道 QQ 官方机器人（未配置 AppID/ClientSecret）',
    )
  })

  it('qqbot 已连接且配置 key 未变化时不重复 start/stop', async () => {
    mocks.qqbotGetStatus.mockReturnValue('connected')
    mocks.qqbotGetConfigKey.mockReturnValue('test-app-id:test-client-secret')
    const manager = getChannelManager()

    manager.ensureStarted()
    await flushAsync()

    expect(mocks.qqbotStart).not.toHaveBeenCalled()
    expect(mocks.qqbotStop).not.toHaveBeenCalled()
    expect(mocks.napcatDisconnect).toHaveBeenCalledTimes(1)
  })

  it('qqbot 已连接但配置 key 变化时重新 start', async () => {
    mocks.qqbotGetStatus.mockReturnValue('connected')
    mocks.qqbotGetConfigKey.mockReturnValue('old-app-id:old-client-secret')
    const manager = getChannelManager()

    manager.ensureStarted()
    await flushAsync()

    expect(mocks.qqbotStart).toHaveBeenCalledWith(currentConfig.qqbot)
  })

  it('生效通道为 napcat 时：停止 QQBot、在未连接时连接 NapCat', async () => {
    currentConfig.channel = { active: 'napcat', switcherEnabled: true }
    mocks.napcatGetStatus.mockReturnValue('disconnected')
    const manager = getChannelManager()

    manager.ensureStarted()
    await flushAsync()

    expect(mocks.qqbotStop).toHaveBeenCalledTimes(1)
    expect(mocks.napcatConnect).toHaveBeenCalledTimes(1)
    expect(mocks.qqbotStart).not.toHaveBeenCalled()
    expect(mocks.logSystem).toHaveBeenCalledWith('ChannelManager: 当前通道 NapCat')
  })

  it.each(['connected', 'connecting'] as const)(
    'NapCat 状态为 %s 时不重复连接',
    async (napcatStatus) => {
      currentConfig.channel = { active: 'napcat', switcherEnabled: true }
      mocks.napcatGetStatus.mockReturnValue(napcatStatus)
      const manager = getChannelManager()

      manager.ensureStarted()
      await flushAsync()

      expect(mocks.qqbotStop).toHaveBeenCalledTimes(1)
      expect(mocks.napcatConnect).not.toHaveBeenCalled()
    },
  )
})

describe('ChannelManager 配置热更新重载', () => {
  it('构造时注册配置监听，相关 key 变更触发重新应用，无关 key 不触发', async () => {
    const manager = getChannelManager()
    expect(updateListener).not.toBeNull()

    // 切换到 napcat 并开启开关
    currentConfig = {
      channel: { active: 'napcat', switcherEnabled: true },
      qqbot: currentConfig.qqbot,
    }
    updateListener!(asPlatformConfig(), ['channel.active'])
    await flushAsync()

    expect(mocks.qqbotStop).toHaveBeenCalledTimes(1)
    expect(mocks.napcatConnect).toHaveBeenCalledTimes(1)

    // 无关配置变更：不重新应用
    vi.clearAllMocks()
    updateListener!(asPlatformConfig(), ['log.maxEntries'])
    await flushAsync()
    expect(mocks.qqbotStop).not.toHaveBeenCalled()
    expect(mocks.napcatConnect).not.toHaveBeenCalled()
    expect(mocks.qqbotStart).not.toHaveBeenCalled()

    // qqbot 凭据变更：重新应用 qqbot 通道
    currentConfig = {
      channel: { active: 'qqbot', switcherEnabled: false },
      qqbot: { appId: 'test-app-id', clientSecret: 'new-test-client-secret' },
    }
    mocks.qqbotGetStatus.mockReturnValue('connected')
    mocks.qqbotGetConfigKey.mockReturnValue('test-app-id:old-secret')
    updateListener!(asPlatformConfig(), ['qqbot.clientSecret'])
    await flushAsync()

    expect(mocks.napcatDisconnect).toHaveBeenCalledTimes(1)
    expect(mocks.qqbotStart).toHaveBeenCalledWith(currentConfig.qqbot)

    // 队列异常恢复：applyNow 抛错后后续重载仍可执行
    vi.clearAllMocks()
    mocks.qqbotGetStatus.mockReturnValue('disconnected')
    mocks.qqbotStart.mockRejectedValueOnce(new Error('start boom'))
    updateListener!(asPlatformConfig(), ['ws.url'])
    await flushAsync()
    expect(mocks.logSystem).toHaveBeenCalledWith('ChannelManager: 应用通道配置失败', {
      error: 'start boom',
    })

    mocks.qqbotStart.mockResolvedValueOnce(undefined)
    updateListener!(asPlatformConfig(), ['qqbot.appId'])
    await flushAsync()
    expect(mocks.qqbotStart).toHaveBeenCalledTimes(2)
    void manager
  })
})

describe('ChannelManager 通道切换策略', () => {
  it('拒绝无效通道且不更新配置', async () => {
    const manager = getChannelManager()

    await expect(manager.switchChannel('invalid' as never)).resolves.toEqual({
      success: false,
      message: '无效的通道',
    })
    expect(mocks.updateConfig).not.toHaveBeenCalled()
  })

  it('switcherEnabled=false 时拒绝切换到 napcat，不更新配置也不应用通道', async () => {
    const manager = getChannelManager()

    const result = await manager.switchChannel('napcat')

    expect(result).toEqual({
      success: false,
      message: 'NapCat 通道切换未启用（需在配置文件中将 channel.switcherEnabled 设为 true）',
    })
    expect(mocks.updateConfig).not.toHaveBeenCalled()
    expect(mocks.qqbotStop).not.toHaveBeenCalled()
    expect(mocks.napcatConnect).not.toHaveBeenCalled()
  })

  it('switcherEnabled=true 时允许切换到 napcat 并应用生效', async () => {
    currentConfig.channel.switcherEnabled = true
    const manager = getChannelManager()

    const result = await manager.switchChannel('napcat')

    expect(result).toEqual({ success: true })
    expect(mocks.updateConfig).toHaveBeenCalledWith({
      channel: { active: 'napcat', switcherEnabled: true },
    })
    expect(mocks.qqbotStop).toHaveBeenCalledTimes(1)
    expect(mocks.napcatConnect).toHaveBeenCalledTimes(1)
    expect(manager.getState()).toMatchObject({
      active: 'napcat',
      configured: 'napcat',
      switcherEnabled: true,
    })
  })

  it('从 napcat 切回 qqbot 时保留 switcherEnabled 并重启 QQBot', async () => {
    currentConfig.channel = { active: 'napcat', switcherEnabled: true }
    mocks.qqbotGetStatus.mockReturnValue('disconnected')
    const manager = getChannelManager()

    const result = await manager.switchChannel('qqbot')

    expect(result).toEqual({ success: true })
    expect(mocks.updateConfig).toHaveBeenCalledWith({
      channel: { active: 'qqbot', switcherEnabled: true },
    })
    expect(mocks.napcatDisconnect).toHaveBeenCalledTimes(1)
    expect(mocks.qqbotStart).toHaveBeenCalledWith(currentConfig.qqbot)
    expect(manager.getState()).toMatchObject({
      active: 'qqbot',
      configured: 'qqbot',
      switcherEnabled: true,
    })
  })
})

describe('ChannelManager 状态与消息入口', () => {
  it('getState 返回生效通道、配置开关与两端状态', () => {
    currentConfig = {
      channel: { active: 'napcat', switcherEnabled: false },
      qqbot: { appId: 'test-app-id', clientSecret: 'test-client-secret' },
    }
    mocks.qqbotGetStatus.mockReturnValue('error')
    mocks.napcatGetStatus.mockReturnValue('connected')
    const manager = getChannelManager()

    expect(manager.getState()).toEqual({
      active: 'qqbot',
      configured: 'napcat',
      switcherEnabled: false,
      qqbotStatus: 'error',
      qqbotConfigured: true,
      napcatStatus: 'connected',
    })
  })

  it('注册 QQBot 消息处理器：记录事件并转交 voice-reply，异常被捕获记录', async () => {
    getChannelManager()
    const handler = mocks.setMessageHandler.mock.calls[0][0] as (
      event: Record<string, unknown>,
    ) => void
    const event = {
      post_type: 'message',
      message_type: 'private',
      user_id: 'test-user',
      raw_message: 'hello',
      __channel: 'qqbot',
    }

    handler(event)
    expect(mocks.logEvent).toHaveBeenCalledWith(event)
    expect(mocks.handleVoiceReply).toHaveBeenCalledWith(event)

    mocks.handleVoiceReply.mockRejectedValueOnce(new Error('voice boom'))
    handler(event)
    await flushAsync()
    expect(mocks.logSystem).toHaveBeenCalledWith('QQBot: 消息处理异常', {
      error: 'voice boom',
    })
  })
})
