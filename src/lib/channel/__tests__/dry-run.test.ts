/**
 * 出站 dry-run、请求级上下文与旧出站路径兜底（全离线，无真实 QQ/NapCat 调用）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const mocks = vi.hoisted(() => ({
  readFileSync: vi.fn(),
  logSystem: vi.fn(),
  logDryRunOutbound: vi.fn(),
  logRequest: vi.fn(),
  logResponse: vi.fn(),
  logEvent: vi.fn(),
  getConfig: vi.fn(),
  onUpdate: vi.fn(),
  getQQBotClient: vi.fn(),
  qqbotSendText: vi.fn(),
  qqbotSendVoice: vi.fn(),
  memorySave: vi.fn(),
  validateAuth: vi.fn(),
  logOutgoingMessage: vi.fn(),
}))

vi.mock('fs', () => ({
  readFileSync: mocks.readFileSync,
}))

vi.mock('@/lib/config', () => ({
  configManager: {
    getConfig: mocks.getConfig,
    onUpdate: mocks.onUpdate,
  },
}))

vi.mock('@/lib/logger', () => ({
  logger: {
    logSystem: mocks.logSystem,
    logDryRunOutbound: mocks.logDryRunOutbound,
    logRequest: mocks.logRequest,
    logResponse: mocks.logResponse,
    logEvent: mocks.logEvent,
    logOutgoingMessage: mocks.logOutgoingMessage,
  },
}))

vi.mock('@/lib/auth', () => ({
  validateAuth: mocks.validateAuth,
}))

vi.mock('@/lib/qqbot/client', () => ({
  getQQBotClient: mocks.getQQBotClient,
}))

vi.mock('@/lib/voice-reply', () => ({
  handleVoiceReply: vi.fn(),
  handleIncomingMessage: vi.fn(),
}))

vi.mock('@/lib/memory', () => ({
  memoryManager: {
    saveConversation: mocks.memorySave,
  },
}))

import { napcatWS } from '@/lib/napcat-ws'
import { handleFriendAddNotice } from '@/lib/friend-request'
import { POST as wsPost } from '@/app/api/ws/route'
import { sendText, sendVoice } from '../sender'
import {
  createOutboundContext,
  isOutboundDryRunActive,
  isOutboundDryRunGlobalActive,
  runInOutboundContext,
} from '../outbound-context'

interface MutableNapcatWS {
  status: string
  ws: { send: ReturnType<typeof vi.fn> } | null
}

const mutableNapcatWS = napcatWS as unknown as MutableNapcatWS

beforeEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  delete process.env.NAPCAT_OUTBOUND_DRY_RUN

  mutableNapcatWS.status = 'disconnected'
  mutableNapcatWS.ws = null

  mocks.validateAuth.mockResolvedValue(true)
  mocks.getConfig.mockReturnValue({
    tts: { format: 'wav' },
    friendRequest: { welcomeMessage: '欢迎加入测试群组' },
  })
  mocks.readFileSync.mockReturnValue(Buffer.from('fake-audio'))
  mocks.getQQBotClient.mockReturnValue({
    sendText: mocks.qqbotSendText,
    sendVoice: mocks.qqbotSendVoice,
  })
  mocks.qqbotSendText.mockResolvedValue({ ok: true })
  mocks.qqbotSendVoice.mockResolvedValue({ ok: true })
})

afterEach(() => {
  vi.restoreAllMocks()
  delete process.env.NAPCAT_OUTBOUND_DRY_RUN
  mutableNapcatWS.status = 'disconnected'
  mutableNapcatWS.ws = null
})

describe('outbound-context 全局与请求级开关', () => {
  it('NAPCAT_OUTBOUND_DRY_RUN 仅 1/true 生效且大小写不敏感', () => {
    for (const value of ['1', 'true', 'TRUE', ' True ']) {
      process.env.NAPCAT_OUTBOUND_DRY_RUN = value
      expect(isOutboundDryRunGlobalActive()).toBe(true)
      expect(isOutboundDryRunActive()).toBe(true)
    }

    for (const value of ['0', 'false', 'off', '']) {
      process.env.NAPCAT_OUTBOUND_DRY_RUN = value
      expect(isOutboundDryRunGlobalActive()).toBe(false)
      expect(isOutboundDryRunActive()).toBe(false)
    }

    delete process.env.NAPCAT_OUTBOUND_DRY_RUN
    expect(isOutboundDryRunActive()).toBe(false)
  })
})

describe('请求级 dry-run 拦截与投递记录', () => {
  it('sendText 在请求级 dry-run 下不调用任何通道，写入结构化日志并记录 delivery', async () => {
    const context = createOutboundContext({ dryRun: true })

    const result = await runInOutboundContext(context, () =>
      sendText(
        'qqbot',
        { scene: 'private', userId: 'openid-dry-1' },
        '完整测试文本',
        { replyToMessageId: 'msg-dry-1' },
      ),
    )

    expect(result).toEqual({ ok: true, dryRun: true })
    expect(mocks.getQQBotClient).not.toHaveBeenCalled()
    expect(mocks.qqbotSendText).not.toHaveBeenCalled()
    expect(mocks.logDryRunOutbound).toHaveBeenCalledWith({
      channel: 'qqbot',
      scene: 'private',
      userId: 'openid-dry-1',
      targetId: 'openid-dry-1',
      contentType: 'text',
      text: '完整测试文本',
      replyToMessageId: 'msg-dry-1',
      simulated: true,
      dryRun: true,
    })
    expect(context.deliveries).toEqual([
      expect.objectContaining({
        channel: 'qqbot',
        scene: 'private',
        targetId: 'openid-dry-1',
        contentType: 'text',
        text: '完整测试文本',
        replyToMessageId: 'msg-dry-1',
        dryRun: true,
        ok: true,
        timestamp: expect.any(Number),
      }),
    ])
  })

  it('sendVoice 含 transcript 时在读取文件/调用通道前拦截，并记录完整文字与 audioPath', async () => {
    const context = createOutboundContext({ dryRun: true })
    const sendActionSpy = vi.spyOn(napcatWS, 'sendAction')

    await runInOutboundContext(context, async () => {
      await sendVoice(
        'qqbot',
        { scene: 'private', userId: 'openid-voice-1' },
        '/tmp/not-read-qqbot.wav',
        { transcript: '语音完整正文一', replyToMessageId: 'msg-voice-1' },
      )
      await sendVoice(
        'napcat',
        { scene: 'group', groupId: 'group-voice-1' },
        '/tmp/not-read-napcat.wav',
        { transcript: '语音完整正文二' },
      )
    })

    expect(mocks.readFileSync).not.toHaveBeenCalled()
    expect(mocks.getQQBotClient).not.toHaveBeenCalled()
    expect(mocks.qqbotSendVoice).not.toHaveBeenCalled()
    expect(sendActionSpy).not.toHaveBeenCalled()

    expect(mocks.logDryRunOutbound).toHaveBeenNthCalledWith(1, {
      channel: 'qqbot',
      scene: 'private',
      userId: 'openid-voice-1',
      targetId: 'openid-voice-1',
      contentType: 'voice',
      transcript: '语音完整正文一',
      audioPath: '/tmp/not-read-qqbot.wav',
      replyToMessageId: 'msg-voice-1',
      simulated: true,
      dryRun: true,
    })
    expect(mocks.logDryRunOutbound).toHaveBeenNthCalledWith(2, {
      channel: 'napcat',
      scene: 'group',
      groupId: 'group-voice-1',
      targetId: 'group-voice-1',
      contentType: 'voice',
      transcript: '语音完整正文二',
      audioPath: '/tmp/not-read-napcat.wav',
      simulated: true,
      dryRun: true,
    })

    expect(context.deliveries).toHaveLength(2)
    expect(context.deliveries[0]).toMatchObject({
      channel: 'qqbot',
      contentType: 'voice',
      transcript: '语音完整正文一',
      audioPath: '/tmp/not-read-qqbot.wav',
      dryRun: true,
      ok: true,
    })
    expect(context.deliveries[1]).toMatchObject({
      channel: 'napcat',
      targetId: 'group-voice-1',
      contentType: 'voice',
      transcript: '语音完整正文二',
      dryRun: true,
      ok: true,
    })
  })

  it('全局 NAPCAT_OUTBOUND_DRY_RUN=1 在无请求上下文时也拦截底层发送', async () => {
    process.env.NAPCAT_OUTBOUND_DRY_RUN = '1'
    const sendActionSpy = vi.spyOn(napcatWS, 'sendAction')

    const result = await sendText(
      'napcat',
      { scene: 'private', userId: 'global-dry-user' },
      '全局 dry-run 文本',
    )

    expect(result).toEqual({ ok: true, dryRun: true })
    expect(sendActionSpy).not.toHaveBeenCalled()
    expect(mocks.logDryRunOutbound).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'napcat',
        userId: 'global-dry-user',
        text: '全局 dry-run 文本',
        simulated: true,
        dryRun: true,
      }),
    )
  })

  it('请求级 dry-run 与并发普通请求隔离，不互相污染 deliveries', async () => {
    let releaseLive: (() => void) | undefined
    const liveGate = new Promise<void>((resolve) => {
      releaseLive = resolve
    })
    const sendActionSpy = vi.spyOn(napcatWS, 'sendAction').mockImplementation(async () => {
      await liveGate
      return { status: 'ok', retcode: 0, data: null, message: 'ok' }
    })

    const liveContext = createOutboundContext({ dryRun: false })
    const dryContext = createOutboundContext({ dryRun: true })

    const livePromise = runInOutboundContext(liveContext, () =>
      sendText('napcat', { scene: 'private', userId: 'live-user' }, '真实链路文本'),
    )

    const dryResult = await runInOutboundContext(dryContext, () =>
      sendText('napcat', { scene: 'private', userId: 'dry-user' }, 'dry-run 文本'),
    )
    releaseLive?.()
    const liveResult = await livePromise

    expect(dryResult).toEqual({ ok: true, dryRun: true })
    expect(liveResult).toMatchObject({ ok: true })
    expect(liveResult.dryRun).toBeUndefined()
    expect(sendActionSpy).toHaveBeenCalledTimes(1)
    expect(sendActionSpy).toHaveBeenCalledWith('send_msg', expect.objectContaining({
      user_id: 'live-user',
    }))

    expect(dryContext.deliveries).toEqual([
      expect.objectContaining({ targetId: 'dry-user', text: 'dry-run 文本', dryRun: true, ok: true }),
    ])
    expect(liveContext.deliveries).toEqual([
      expect.objectContaining({ targetId: 'live-user', text: '真实链路文本', dryRun: false, ok: true }),
    ])
  })
})

describe('旧出站路径 dry-run 兜底', () => {
  it('friend-request 欢迎语改走 sender，dry-run 下不触达 NapCat 且不写记忆副作用', async () => {
    const sendActionSpy = vi.spyOn(napcatWS, 'sendAction')
    const context = createOutboundContext({ dryRun: true })

    await runInOutboundContext(context, () =>
      handleFriendAddNotice({
        post_type: 'notice',
        notice_type: 'friend_add',
        user_id: 123456789,
      }),
    )

    expect(sendActionSpy).not.toHaveBeenCalled()
    expect(mocks.memorySave).not.toHaveBeenCalled()
    expect(mocks.logDryRunOutbound).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'napcat',
        scene: 'private',
        userId: '123456789',
        contentType: 'text',
        text: '欢迎加入测试群组',
        simulated: true,
        dryRun: true,
      }),
    )
    expect(context.deliveries).toHaveLength(1)
    expect(context.deliveries[0]).toMatchObject({
      channel: 'napcat',
      targetId: '123456789',
      contentType: 'text',
      text: '欢迎加入测试群组',
      dryRun: true,
      ok: true,
    })
  })

  it('napcatWS.sendAction 对 send_msg 做防御性 dry-run 拦截，绝不调用底层 WebSocket', async () => {
    const wsSend = vi.fn()
    mutableNapcatWS.status = 'connected'
    mutableNapcatWS.ws = { send: wsSend }
    const context = createOutboundContext({ dryRun: true })

    const response = await runInOutboundContext(context, () =>
      napcatWS.sendAction('send_msg', {
        message_type: 'private',
        user_id: 'openid-direct-1',
        message: [{ type: 'text', data: { text: '底层兜底文本' } }],
      }),
    )

    expect(wsSend).not.toHaveBeenCalled()
    expect(response).toEqual({
      status: 'ok',
      retcode: 0,
      data: { dryRun: true, simulated: true },
      message: 'dry-run simulated',
    })
    expect(mocks.logDryRunOutbound).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'napcat',
        scene: 'private',
        userId: 'openid-direct-1',
        targetId: 'openid-direct-1',
        contentType: 'text',
        text: '底层兜底文本',
        simulated: true,
        dryRun: true,
      }),
    )
    expect(context.deliveries).toHaveLength(1)
    expect(context.deliveries[0]).toMatchObject({
      channel: 'napcat',
      targetId: 'openid-direct-1',
      dryRun: true,
      ok: true,
    })
  })
})

describe('旧出站 API dry-run 拦截', () => {
  it('/api/ws send_msg 在 dry-run 下返回模拟成功且不调用 napcatWS.sendAction', async () => {
    process.env.NAPCAT_OUTBOUND_DRY_RUN = '1'
    const sendActionSpy = vi.spyOn(napcatWS, 'sendAction')
    const request = new NextRequest('http://localhost:8090/api/ws', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'send_msg',
        params: {
          message_type: 'private',
          user_id: 'openid-ws-route-1',
          message: [{ type: 'text', data: { text: 'API 兜底文本' } }],
        },
      }),
    })

    const response = await wsPost(request)
    const json = await response.json()

    expect(response.status).toBe(200)
    expect(json).toEqual({
      status: 'ok',
      retcode: 0,
      data: { dryRun: true, simulated: true },
      message: 'dry-run simulated',
    })
    expect(sendActionSpy).not.toHaveBeenCalled()
    expect(mocks.logOutgoingMessage).not.toHaveBeenCalled()
    expect(mocks.logDryRunOutbound).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'napcat',
        scene: 'private',
        userId: 'openid-ws-route-1',
        targetId: 'openid-ws-route-1',
        contentType: 'text',
        text: 'API 兜底文本',
        simulated: true,
        dryRun: true,
      }),
    )
  })
})
