/**
 * /api/test/inject 路由单元测试（全离线 mock，不读取真实配置、不连接真实 QQ/NapCat）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  logSystem: vi.fn(),
  logDryRunOutbound: vi.fn(),
  logAI: vi.fn(),
  getQQBotClient: vi.fn(),
  qqbotGetStatus: vi.fn(),
  qqbotIsConfigured: vi.fn(),
  qqbotSendText: vi.fn(),
  qqbotSendVoice: vi.fn(),
  napcatGetStatus: vi.fn(),
  napcatGetConnectionInfo: vi.fn(),
  napcatSendAction: vi.fn(),
  processAIMessage: vi.fn(),
  friendlyAIErrorMessage: vi.fn(),
  dispatchCommand: vi.fn(),
  textToSpeech: vi.fn(),
  getUserResponseType: vi.fn(),
  readFileSync: vi.fn(),
  unlinkSync: vi.fn(),
}))

vi.mock('@/lib/config', () => ({
  configManager: {
    getConfig: mocks.getConfig,
  },
}))

vi.mock('@/lib/logger', () => ({
  logger: {
    logSystem: mocks.logSystem,
    logDryRunOutbound: mocks.logDryRunOutbound,
    logAI: mocks.logAI,
    logTool: vi.fn(),
    logEvent: vi.fn(),
    logRequest: vi.fn(),
    logResponse: vi.fn(),
    getLogs: vi.fn(),
  },
}))

vi.mock('@/lib/qqbot/client', () => ({
  getQQBotClient: mocks.getQQBotClient,
}))

vi.mock('@/lib/napcat-ws', () => ({
  napcatWS: {
    getStatus: mocks.napcatGetStatus,
    getConnectionInfo: mocks.napcatGetConnectionInfo,
    sendAction: mocks.napcatSendAction,
  },
}))

vi.mock('@/lib/ai', () => ({
  processAIMessage: mocks.processAIMessage,
  friendlyAIErrorMessage: mocks.friendlyAIErrorMessage,
}))

vi.mock('@/lib/ai/llm-client', () => ({
  callLLM: vi.fn(),
}))

vi.mock('@/lib/commands', () => ({
  dispatchCommand: mocks.dispatchCommand,
}))

vi.mock('@/lib/tts', () => ({
  textToSpeech: mocks.textToSpeech,
}))

vi.mock('@/lib/user-config', () => ({
  getUserResponseType: mocks.getUserResponseType,
}))

vi.mock('fs', () => ({
  readFileSync: mocks.readFileSync,
  unlinkSync: mocks.unlinkSync,
}))

import { GET, POST } from '../route'

const VALID_TOKEN = 'test-auth-token-dummy'

interface MakeConfigOptions {
  channel?: 'qqbot' | 'napcat'
  switcherEnabled?: boolean
  aiEnabled?: boolean
  defaultReplyType?: 'text' | 'voice'
}

function makeConfig(options: MakeConfigOptions = {}) {
  return {
    channel: {
      active: options.channel ?? 'qqbot',
      switcherEnabled: options.switcherEnabled ?? false,
    },
    qqbot: {
      appId: 'dummy-test-app-id',
      clientSecret: 'dummy-test-client-secret',
    },
    tts: {
      enabled: false,
      format: 'wav',
    },
    voiceReply: {
      mode: 'off',
      allowUserOverride: false,
    },
    commands: {
      enabled: true,
      allowUserOverride: false,
      definitions: [],
    },
    ai: {
      enabled: options.aiEnabled ?? false,
      defaultReplyType: options.defaultReplyType ?? 'text',
    },
    auth: {
      token: VALID_TOKEN,
    },
    log: {
      maxEntries: 100,
      persistToFile: false,
      logDir: '/nonexistent-test-log-dir',
    },
  }
}

function authHeaders(token = VALID_TOKEN): Record<string, string> {
  return { authorization: `Bearer ${token}` }
}

function getRequest(token?: string): NextRequest {
  return new NextRequest('http://localhost:8090/api/test/inject', {
    method: 'GET',
    headers: token === undefined ? {} : authHeaders(token),
  })
}

function postRequest(body: unknown, token?: string): NextRequest {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  }
  if (token !== undefined) {
    Object.assign(headers, authHeaders(token))
  }
  return new NextRequest('http://localhost:8090/api/test/inject', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.NAPCAT_OUTBOUND_DRY_RUN

  mocks.getConfig.mockReturnValue(makeConfig())
  mocks.qqbotGetStatus.mockReturnValue('connected')
  mocks.qqbotIsConfigured.mockReturnValue(true)
  mocks.qqbotSendText.mockResolvedValue({ ok: true })
  mocks.qqbotSendVoice.mockResolvedValue({ ok: true })
  mocks.getQQBotClient.mockReturnValue({
    getStatus: mocks.qqbotGetStatus,
    isConfigured: mocks.qqbotIsConfigured,
    sendText: mocks.qqbotSendText,
    sendVoice: mocks.qqbotSendVoice,
  })
  mocks.napcatGetStatus.mockReturnValue('disconnected')
  mocks.napcatGetConnectionInfo.mockReturnValue({
    status: 'disconnected',
    connectedAt: null,
    reconnectCount: 0,
  })
  mocks.napcatSendAction.mockResolvedValue({ status: 'ok', retcode: 0, data: null, message: 'ok' })
  mocks.processAIMessage.mockResolvedValue({ content: '模拟 AI 回复' })
  mocks.friendlyAIErrorMessage.mockReturnValue('AI 暂时不可用，请稍后再试')
  mocks.dispatchCommand.mockResolvedValue(true)
  mocks.getUserResponseType.mockReturnValue('text')
})

afterEach(() => {
  delete process.env.NAPCAT_OUTBOUND_DRY_RUN
})

describe('Bearer 鉴权与 GET 状态检查', () => {
  it('GET 无 token 或 token 错误时返回 401', async () => {
    const missing = await GET(getRequest())
    const wrong = await GET(getRequest('wrong-token'))

    expect(missing.status).toBe(401)
    expect(wrong.status).toBe(401)
    await expect(missing.json()).resolves.toMatchObject({ success: false })
    await expect(wrong.json()).resolves.toMatchObject({ success: false })
  })

  it('GET 正确 token 返回当前有效通道完整状态', async () => {
    const res = await GET(getRequest(VALID_TOKEN))
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json).toMatchObject({
      success: true,
      data: {
        activeChannel: 'qqbot',
        qqbotStatus: 'connected',
        qqbotConfigured: true,
        napcatStatus: 'disconnected',
        dryRunGlobal: false,
        ready: true,
        wsStatus: 'connected',
      },
    })
  })

  it('GET 在 NapCat 生效通道下用 napcat 状态计算 ready/wsStatus', async () => {
    mocks.getConfig.mockReturnValue(makeConfig({ channel: 'napcat', switcherEnabled: true }))
    mocks.napcatGetStatus.mockReturnValue('connected')

    const res = await GET(getRequest(VALID_TOKEN))
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.data).toMatchObject({
      activeChannel: 'napcat',
      qqbotStatus: 'connected',
      napcatStatus: 'connected',
      ready: true,
      wsStatus: 'connected',
    })
  })

  it('POST 无 token 或 token 错误时返回 401 且不处理消息', async () => {
    const body = { text: '不应处理', channel: 'qqbot', openid: 'openid-auth-1', dryRun: true }

    const missing = await POST(postRequest(body))
    const wrong = await POST(postRequest(body, 'wrong-token'))

    expect(missing.status).toBe(401)
    expect(wrong.status).toBe(401)
    expect(mocks.qqbotSendText).not.toHaveBeenCalled()
    expect(mocks.logDryRunOutbound).not.toHaveBeenCalled()
    expect(mocks.processAIMessage).not.toHaveBeenCalled()
  })
})

describe('POST /api/test/inject 参数校验与事件路径', () => {
  it('qqbot 缺 openid 或使用数字 userId 时返回 400 并提示 --openid', async () => {
    const missing = await POST(postRequest({
      text: '缺 openid',
      channel: 'qqbot',
      dryRun: true,
    }, VALID_TOKEN))
    const numeric = await POST(postRequest({
      text: '数字 userId',
      channel: 'qqbot',
      userId: 999999,
      dryRun: true,
    }, VALID_TOKEN))

    expect(missing.status).toBe(400)
    expect(numeric.status).toBe(400)
    const missingJson = await missing.json()
    expect(missingJson.error).toContain('openid')
    expect(missingJson.error).toContain('--openid')
    expect(mocks.qqbotSendText).not.toHaveBeenCalled()
  })

  it('不传 messageId 时事件不带 message_id，dry-run 走完整 echo 并返回真实 deliveries', async () => {
    mocks.qqbotGetStatus.mockReturnValue('disconnected')

    const res = await POST(postRequest({
      text: '主动推送测试',
      channel: 'qqbot',
      openid: 'openid-active-push-1',
      dryRun: true,
    }, VALID_TOKEN))
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json).toMatchObject({
      success: true,
      mode: 'dry-run',
      channel: 'qqbot',
      handled: true,
      error: null,
    })
    expect(json.deliveries).toHaveLength(1)
    expect(json.deliveries[0]).toMatchObject({
      channel: 'qqbot',
      scene: 'private',
      targetId: 'openid-active-push-1',
      contentType: 'text',
      text: '主动推送测试',
      dryRun: true,
      ok: true,
    })
    expect(json.deliveries[0]).not.toHaveProperty('replyToMessageId')
    expect(mocks.qqbotSendText).not.toHaveBeenCalled()
    expect(mocks.logDryRunOutbound).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'qqbot',
        userId: 'openid-active-push-1',
        text: '主动推送测试',
        simulated: true,
        dryRun: true,
      }),
    )
  })

  it('显式传入 messageId 时 deliveries 携带 replyToMessageId（被动回复路径）', async () => {
    const res = await POST(postRequest({
      text: '被动回复测试',
      channel: 'qqbot',
      openid: 'openid-passive-1',
      messageId: 'msg-real-1',
      dryRun: true,
    }, VALID_TOKEN))
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.deliveries[0]).toMatchObject({
      replyToMessageId: 'msg-real-1',
      dryRun: true,
      ok: true,
    })
  })

  it('dryRun:true 走 mock AI 长记忆链路并返回模拟 AI 回复 delivery', async () => {
    mocks.getConfig.mockReturnValue(makeConfig({ aiEnabled: true, defaultReplyType: 'text' }))
    mocks.processAIMessage.mockResolvedValue({ content: '模拟 AI 回复' })

    const res = await POST(postRequest({
      text: 'AI 测试消息',
      channel: 'qqbot',
      openid: 'openid-ai-1',
      dryRun: true,
    }, VALID_TOKEN))
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json).toMatchObject({
      success: true,
      mode: 'dry-run',
      handled: true,
      error: null,
    })
    expect(mocks.processAIMessage).toHaveBeenCalledWith(
      'openid-ai-1',
      'AI 测试消息',
      'text',
      expect.objectContaining({ enabled: true }),
    )
    expect(json.deliveries).toHaveLength(1)
    expect(json.deliveries[0]).toMatchObject({
      channel: 'qqbot',
      targetId: 'openid-ai-1',
      text: '模拟 AI 回复',
      dryRun: true,
      ok: true,
    })
    expect(mocks.qqbotSendText).not.toHaveBeenCalled()
  })

  it('NapCat 通道保留数字 userId/selfId 兼容并返回 napcat delivery', async () => {
    mocks.getConfig.mockReturnValue(makeConfig({ channel: 'napcat', switcherEnabled: true }))

    const res = await POST(postRequest({
      text: 'NapCat 兼容测试',
      userId: 123456789,
      selfId: 987654321,
      dryRun: true,
    }, VALID_TOKEN))
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json).toMatchObject({
      success: true,
      mode: 'dry-run',
      channel: 'napcat',
      target: {
        scene: 'private',
        userId: 123456789,
        selfId: 987654321,
      },
      handled: true,
    })
    expect(json.deliveries).toHaveLength(1)
    expect(json.deliveries[0]).toMatchObject({
      channel: 'napcat',
      targetId: '123456789',
      text: 'NapCat 兼容测试',
      dryRun: true,
      ok: true,
    })
    expect(mocks.napcatSendAction).not.toHaveBeenCalled()
  })
})

describe('POST /api/test/inject 真实结果与冷却绕过', () => {
  it('真实发送失败时返回 HTTP 502 与 success:false，不再假报成功', async () => {
    mocks.qqbotSendText.mockResolvedValue({ ok: false, message: 'QQBot 未连接' })

    const res = await POST(postRequest({
      text: '真实失败测试',
      channel: 'qqbot',
      openid: 'openid-fail-1',
    }, VALID_TOKEN))
    const json = await res.json()

    expect(res.status).toBe(502)
    expect(json).toMatchObject({
      success: false,
      mode: 'live',
      channel: 'qqbot',
      handled: true,
      error: 'QQBot 未连接',
    })
    expect(json.deliveries).toEqual([
      expect.objectContaining({
        channel: 'qqbot',
        targetId: 'openid-fail-1',
        text: '真实失败测试',
        dryRun: false,
        ok: false,
        error: 'QQBot 未连接',
      }),
    ])
    expect(mocks.qqbotSendText).toHaveBeenCalledTimes(1)
  })

  it('连续两次注入同一用户不被 3 秒防抖冷却吞掉', async () => {
    const first = await POST(postRequest({
      text: '连续注入一',
      channel: 'qqbot',
      openid: 'openid-cooldown-1',
      dryRun: true,
    }, VALID_TOKEN))
    const second = await POST(postRequest({
      text: '连续注入二',
      channel: 'qqbot',
      openid: 'openid-cooldown-1',
      dryRun: true,
    }, VALID_TOKEN))
    const firstJson = await first.json()
    const secondJson = await second.json()

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(firstJson.deliveries).toHaveLength(1)
    expect(secondJson.deliveries).toHaveLength(1)
    expect(firstJson.deliveries[0].text).toBe('连续注入一')
    expect(secondJson.deliveries[0].text).toBe('连续注入二')
    expect(mocks.logDryRunOutbound).toHaveBeenCalledTimes(2)
  })
})
