/**
 * /api/config 路由单元测试（全离线 mock，不初始化真实 configManager）
 *
 * 覆盖：鉴权、GET 脱敏返回、POST 掩码占位符不覆盖 clientSecret、新明文可更新、
 * 空字符串清空语义、通道切换限制与其他密钥字段掩码过滤。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { NextRequest } from 'next/server'

const mocks = vi.hoisted(() => ({
  validateAuth: vi.fn(),
  getConfig: vi.fn(),
  getMaskedConfig: vi.fn(),
  updateConfig: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({
  validateAuth: mocks.validateAuth,
}))

vi.mock('@/lib/config', () => ({
  configManager: {
    getConfig: mocks.getConfig,
    getMaskedConfig: mocks.getMaskedConfig,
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
    tts: { enabled: false, apiUrl: '', apiKey: 'fake-tts-key', model: '', voice: '', style: '', format: 'wav' },
    voiceReply: { mode: 'off', allowUserOverride: false },
    friendRequest: { mode: 'auto', welcomeMessage: '' },
    auth: { token: 'fake-auth-token' },
    log: { maxEntries: 5000, persistToFile: false, logDir: 'data/logs' },
    commands: { enabled: true, prefix: '/', allowUserOverride: false, definitions: [] },
    ai: { enabled: false, baseUrl: '', apiKey: 'fake-ai-key', model: '' },
  }
}

function maskedConfig() {
  const cfg = baseConfig()
  return {
    ...cfg,
    qqbot: { ...cfg.qqbot, clientSecret: '••••••••' },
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
  mocks.getMaskedConfig.mockReturnValue(maskedConfig())
  mocks.updateConfig.mockImplementation(() => undefined)
})

describe('GET /api/config', () => {
  it('未鉴权返回 401 且不读取配置', async () => {
    mocks.validateAuth.mockResolvedValue(false)

    const res = await GET()

    expect(res.status).toBe(401)
    await expect(res.json()).resolves.toEqual({ success: false, message: 'Unauthorized' })
    expect(mocks.getMaskedConfig).not.toHaveBeenCalled()
  })

  it('已鉴权返回 getMaskedConfig 结果，响应中不出现真实 clientSecret', async () => {
    const res = await GET()
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.success).toBe(true)
    expect(json.data.qqbot.clientSecret).toBe('••••••••')
    expect(JSON.stringify(json)).not.toContain('fake-client-secret')
    expect(mocks.getMaskedConfig).toHaveBeenCalledTimes(1)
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

describe('POST /api/config qqbot.clientSecret 脱敏保底', () => {
  it('收到圆点掩码时不覆盖 clientSecret，其余字段正常更新', async () => {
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

  it('未提供 clientSecret 时不覆盖', async () => {
    const res = await POST(requestWithBody({ qqbot: { appId: 'new-app-id' } }))

    expect(res.status).toBe(200)
    expect(mocks.updateConfig).toHaveBeenCalledWith({ qqbot: { appId: 'new-app-id' } })
  })

  it('提交新的非掩码明文值时正常更新 clientSecret', async () => {
    const res = await POST(
      requestWithBody({ qqbot: { appId: 'fake-app-id', clientSecret: 'new-plain-secret' } }),
    )

    expect(res.status).toBe(200)
    expect(mocks.updateConfig).toHaveBeenCalledWith({
      qqbot: { appId: 'fake-app-id', clientSecret: 'new-plain-secret' },
    })
  })

  it('提交空字符串时按现有策略清空 clientSecret', async () => {
    const res = await POST(requestWithBody({ qqbot: { clientSecret: '' } }))

    expect(res.status).toBe(200)
    expect(mocks.updateConfig).toHaveBeenCalledWith({ qqbot: { clientSecret: '' } })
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
