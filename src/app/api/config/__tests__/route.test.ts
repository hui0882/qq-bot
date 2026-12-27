/**
 * /api/config 路由单元测试（全离线 mock，不初始化真实 configManager）
 *
 * 覆盖：鉴权、GET 返回真实 qqbot/ai/tts 配置、POST 掩码占位符防覆盖、
 * 新明文更新/保持不变/空字符串清空语义、通道切换限制与其他密钥字段过滤。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { NextRequest } from 'next/server'

const mocks = vi.hoisted(() => ({
  validateAuth: vi.fn(),
  getConfig: vi.fn(),
  updateConfig: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({
  validateAuth: mocks.validateAuth,
}))

vi.mock('@/lib/config', () => ({
  configManager: {
    getConfig: mocks.getConfig,
    updateConfig: mocks.updateConfig,
  },
  isMaskedSecretValue: (value: unknown) => value === '***' || value === '••••••••',
}))

import { GET, POST } from '../route'

function baseConfig(switcherEnabled = false) {
  return {
    channel: { active: 'qqbot' as const, switcherEnabled },
    qqbot: { appId: 'fake-app-id', clientSecret: 'fake-client-secret' },
    ws: { url: '', token: 'fake-ws-token', reconnect: true, reconnectInterval: 5000, maxReconnectInterval: 30000 },
    tts: {
      enabled: true,
      apiUrl: 'https://tts.example.test/v1/chat/completions',
      apiKey: 'fake-tts-key',
      model: 'fake-tts-model',
      voice: 'fake-voice',
      style: 'fake-style',
      format: 'wav' as const,
    },
    voiceReply: { mode: 'off', allowUserOverride: false },
    friendRequest: { mode: 'auto', welcomeMessage: '' },
    auth: { token: 'fake-auth-token' },
    log: { maxEntries: 5000, persistToFile: false, logDir: 'data/logs' },
    commands: { enabled: true, prefix: '/', allowUserOverride: false, definitions: [] },
    ai: {
      enabled: true,
      baseUrl: 'https://ai.example.test/v1',
      apiKey: 'fake-ai-key',
      model: 'fake-ai-model',
      maxTokens: 4096,
      temperature: 0.3,
      maxContextRounds: 12,
      defaultReplyType: 'text' as const,
      debugContext: false,
      fileReplyEnabled: false,
      systemPrompt: 'fake system prompt',
    },
  }
}

function requestWithBody(body: unknown): NextRequest {
  return {
    json: async () => body,
  } as unknown as NextRequest
}

function requestWithInvalidJson(): NextRequest {
  return {
    json: async () => {
      throw new SyntaxError('Unexpected token')
    },
  } as unknown as NextRequest
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.validateAuth.mockResolvedValue(true)
  mocks.getConfig.mockReturnValue(baseConfig())
  mocks.updateConfig.mockImplementation(() => undefined)
})

describe('GET /api/config', () => {
  it('未鉴权返回 401 且不读取配置', async () => {
    mocks.validateAuth.mockResolvedValue(false)

    const res = await GET()

    expect(res.status).toBe(401)
    await expect(res.json()).resolves.toEqual({ success: false, message: 'Unauthorized' })
    expect(mocks.getConfig).not.toHaveBeenCalled()
  })

  it('管理员鉴权后返回真实 appId 与 clientSecret，其他字段保持原有返回行为', async () => {
    const res = await GET()
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.success).toBe(true)
    expect(json.data.qqbot).toEqual({
      appId: 'fake-app-id',
      clientSecret: 'fake-client-secret',
    })
    expect(json.data.qqbot.clientSecret).not.toBe('••••••••')
    expect(json.data).toEqual(baseConfig())
    expect(json.data.ws.token).toBe('fake-ws-token')
    expect(json.data.auth.token).toBe('fake-auth-token')
    expect(mocks.getConfig).toHaveBeenCalledTimes(1)
  })

  it('管理员鉴权后返回 ai/tts 完整真实配置，apiKey 不再替换为掩码', async () => {
    const res = await GET()
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.data.ai).toEqual(baseConfig().ai)
    expect(json.data.tts).toEqual(baseConfig().tts)
    expect(json.data.ai.apiKey).toBe('fake-ai-key')
    expect(json.data.tts.apiKey).toBe('fake-tts-key')
    expect(json.data.ai.apiKey).not.toBe('••••••••')
    expect(json.data.tts.apiKey).not.toBe('••••••••')
  })
})

describe('POST /api/config 鉴权与通道限制', () => {
  it('未鉴权返回 401 且不更新配置', async () => {
    mocks.validateAuth.mockResolvedValue(false)

    const res = await POST(requestWithBody({ qqbot: { appId: 'new-app-id' } }))

    expect(res.status).toBe(401)
    expect(mocks.updateConfig).not.toHaveBeenCalled()
  })

  it('非法 JSON 返回 400 Invalid request', async () => {
    const res = await POST(requestWithInvalidJson())

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ success: false, message: 'Invalid request' })
    expect(mocks.updateConfig).not.toHaveBeenCalled()
  })

  it('非法 channel.active 返回 400', async () => {
    const res = await POST(requestWithBody({ channel: { active: 'unknown' } }))

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ success: false, message: 'Invalid channel' })
    expect(mocks.updateConfig).not.toHaveBeenCalled()
  })

  it('switcherEnabled=false 时拒绝切到 napcat（即使请求体携带 switcherEnabled=true）', async () => {
    const res = await POST(
      requestWithBody({ channel: { active: 'napcat', switcherEnabled: true } }),
    )

    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toEqual({
      success: false,
      message: 'NapCat channel is disabled (set channel.switcherEnabled=true in config file)',
    })
    expect(mocks.updateConfig).not.toHaveBeenCalled()
  })

  it('switcherEnabled=true 时允许切到 napcat，且只提交 active 字段', async () => {
    mocks.getConfig.mockReturnValue(baseConfig(true))

    const res = await POST(requestWithBody({ channel: { active: 'napcat' } }))

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      success: true,
      message: 'Config updated, hot-reload triggered',
    })
    expect(mocks.updateConfig).toHaveBeenCalledWith({ channel: { active: 'napcat' } })
  })

  it('ws.url 非法时返回 400，不更新配置', async () => {
    const res = await POST(requestWithBody({ ws: { url: 'http://invalid' } }))

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ success: false, message: 'Invalid WebSocket URL' })
    expect(mocks.updateConfig).not.toHaveBeenCalled()
  })

  it('auth.token 为纯空白时返回 400 Token cannot be empty', async () => {
    const res = await POST(requestWithBody({ auth: { token: '   ' } }))

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ success: false, message: 'Token cannot be empty' })
    expect(mocks.updateConfig).not.toHaveBeenCalled()
  })
})

describe('POST /api/config qqbot 凭据更新语义', () => {
  it('提交新的明文 appId/clientSecret 时正常更新', async () => {
    const res = await POST(
      requestWithBody({
        qqbot: { appId: 'new-app-id', clientSecret: 'new-plain-secret' },
      }),
    )

    expect(res.status).toBe(200)
    expect(mocks.updateConfig).toHaveBeenCalledWith({
      qqbot: { appId: 'new-app-id', clientSecret: 'new-plain-secret' },
    })
  })

  it('未提供 clientSecret 时保持原值不变', async () => {
    const res = await POST(requestWithBody({ qqbot: { appId: 'new-app-id' } }))

    expect(res.status).toBe(200)
    expect(mocks.updateConfig).toHaveBeenCalledWith({ qqbot: { appId: 'new-app-id' } })
  })

  it('提交空字符串 appId/clientSecret 时原样提交以支持清空', async () => {
    const res = await POST(
      requestWithBody({ qqbot: { appId: '', clientSecret: '' } }),
    )

    expect(res.status).toBe(200)
    expect(mocks.updateConfig).toHaveBeenCalledWith({
      qqbot: { appId: '', clientSecret: '' },
    })
  })

  it('收到意外圆点掩码时不覆盖 clientSecret，其余字段正常更新', async () => {
    const res = await POST(
      requestWithBody({ qqbot: { appId: 'new-app-id', clientSecret: '••••••••' } }),
    )

    expect(res.status).toBe(200)
    expect(mocks.updateConfig).toHaveBeenCalledTimes(1)
    const partial = mocks.updateConfig.mock.calls[0][0]
    expect(partial.qqbot).toEqual({ appId: 'new-app-id' })
    expect('clientSecret' in partial.qqbot).toBe(false)
  })

  it('收到历史 *** 占位符时同样不覆盖 clientSecret', async () => {
    const res = await POST(
      requestWithBody({ qqbot: { appId: 'new-app-id', clientSecret: '***' } }),
    )

    expect(res.status).toBe(200)
    const partial = mocks.updateConfig.mock.calls[0][0]
    expect(partial.qqbot).toEqual({ appId: 'new-app-id' })
    expect('clientSecret' in partial.qqbot).toBe(false)
  })
})

describe('POST /api/config AI/TTS 模型配置更新语义', () => {
  it('提交完整 ai/tts 明文配置（含 apiKey）时正常更新', async () => {
    const nextAi = {
      ...baseConfig().ai,
      baseUrl: 'https://new-ai.example.test/v1',
      apiKey: 'new-fake-ai-key',
      model: 'new-fake-ai-model',
      maxTokens: 1024,
      temperature: 0,
      maxContextRounds: 6,
      systemPrompt: 'new fake system prompt',
    }
    const nextTts = {
      ...baseConfig().tts,
      apiUrl: 'https://new-tts.example.test/v1',
      apiKey: 'new-fake-tts-key',
      model: 'new-fake-tts-model',
      voice: 'new-fake-voice',
      style: 'new-fake-style',
      format: 'mp3',
    }

    const res = await POST(requestWithBody({ ai: nextAi, tts: nextTts }))

    expect(res.status).toBe(200)
    expect(mocks.updateConfig).toHaveBeenCalledWith({ ai: nextAi, tts: nextTts })
  })

  it('原样回传真实 ai/tts 配置时保持不变并正常提交', async () => {
    const current = baseConfig()

    const res = await POST(requestWithBody({ ai: current.ai, tts: current.tts }))

    expect(res.status).toBe(200)
    expect(mocks.updateConfig).toHaveBeenCalledWith({ ai: current.ai, tts: current.tts })
  })

  it('未提供 ai/tts apiKey 时仅提交其他字段，由 ConfigManager 保留原值', async () => {
    const res = await POST(
      requestWithBody({
        ai: { model: 'fake-ai-model-updated', temperature: 0.5 },
        tts: { voice: 'fake-voice-updated' },
      }),
    )

    expect(res.status).toBe(200)
    expect(mocks.updateConfig).toHaveBeenCalledWith({
      ai: { model: 'fake-ai-model-updated', temperature: 0.5 },
      tts: { voice: 'fake-voice-updated' },
    })
  })

  it('ai/tts apiKey 提交空字符串时原样提交以清空', async () => {
    const res = await POST(requestWithBody({ ai: { apiKey: '' }, tts: { apiKey: '' } }))

    expect(res.status).toBe(200)
    expect(mocks.updateConfig).toHaveBeenCalledWith({
      ai: { apiKey: '' },
      tts: { apiKey: '' },
    })
  })
})

describe('POST /api/config 其他密钥字段掩码兼容', () => {
  it('ws.token / tts.apiKey / ai.apiKey / auth.token 掩码均不提交覆盖', async () => {
    const res = await POST(
      requestWithBody({
        ws: { url: 'ws://localhost:3001', token: '••••••••', reconnect: true },
        tts: { enabled: true, apiKey: '***' },
        ai: { enabled: true, apiKey: '••••••••', model: 'test-model' },
        auth: { token: '••••••••' },
      }),
    )

    expect(res.status).toBe(200)
    expect(mocks.updateConfig).toHaveBeenCalledWith({
      ws: { url: 'ws://localhost:3001', reconnect: true },
      tts: { enabled: true },
      ai: { enabled: true, model: 'test-model' },
    })
  })

  it('提供新明文 token/apiKey 时正常提交', async () => {
    const res = await POST(
      requestWithBody({
        ws: { token: 'new-ws-token' },
        tts: { apiKey: 'new-tts-key' },
        ai: { apiKey: 'new-ai-key' },
        auth: { token: 'new-auth-token' },
      }),
    )

    expect(res.status).toBe(200)
    expect(mocks.updateConfig).toHaveBeenCalledWith({
      ws: { token: 'new-ws-token' },
      tts: { apiKey: 'new-tts-key' },
      ai: { apiKey: 'new-ai-key' },
      auth: { token: 'new-auth-token' },
    })
  })
})
