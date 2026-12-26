/**
 * /api/channel 路由单元测试（全离线 mock ChannelManager）
 *
 * 覆盖：鉴权、通道状态查询、通道切换成功/拒绝/异常与参数校验。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { NextRequest } from 'next/server'

const mocks = vi.hoisted(() => ({
  validateAuth: vi.fn(),
  ensureStarted: vi.fn(),
  getState: vi.fn(),
  switchChannel: vi.fn(),
  getChannelManager: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({
  validateAuth: mocks.validateAuth,
}))

vi.mock('@/lib/channel/manager', () => ({
  getChannelManager: mocks.getChannelManager,
}))

import { GET, POST } from '../route'

const channelState = {
  active: 'qqbot',
  configured: 'qqbot',
  switcherEnabled: false,
  qqbotStatus: 'connected',
  qqbotConfigured: true,
  napcatStatus: 'disconnected',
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
  mocks.ensureStarted.mockReturnValue(undefined)
  mocks.getState.mockReturnValue(channelState)
  mocks.switchChannel.mockResolvedValue({ success: true })
  mocks.getChannelManager.mockReturnValue({
    ensureStarted: mocks.ensureStarted,
    getState: mocks.getState,
    switchChannel: mocks.switchChannel,
  })
})

describe('GET /api/channel', () => {
  it('未鉴权返回 401 且不触发管理器', async () => {
    mocks.validateAuth.mockResolvedValue(false)

    const res = await GET()

    expect(res.status).toBe(401)
    await expect(res.json()).resolves.toEqual({ success: false, message: 'Unauthorized' })
    expect(mocks.ensureStarted).not.toHaveBeenCalled()
    expect(mocks.getState).not.toHaveBeenCalled()
  })

  it('已鉴权时确保通道启动并返回状态', async () => {
    const res = await GET()
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json).toEqual({ success: true, data: channelState })
    expect(mocks.ensureStarted).toHaveBeenCalledTimes(1)
    expect(mocks.getState).toHaveBeenCalledTimes(1)
  })
})

describe('POST /api/channel', () => {
  it('未鉴权返回 401 且不切换', async () => {
    mocks.validateAuth.mockResolvedValue(false)

    const res = await POST(requestWithBody({ channel: 'napcat' }))

    expect(res.status).toBe(401)
    expect(mocks.switchChannel).not.toHaveBeenCalled()
  })

  it('非法 JSON 返回 400 Invalid request', async () => {
    const res = await POST(requestWithInvalidJson())

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ success: false, message: 'Invalid request' })
    expect(mocks.switchChannel).not.toHaveBeenCalled()
  })

  it('非法通道值返回 400 Invalid channel，不触发管理器', async () => {
    const res = await POST(requestWithBody({ channel: 'unknown' }))

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ success: false, message: 'Invalid channel' })
    expect(mocks.getChannelManager).not.toHaveBeenCalled()
    expect(mocks.switchChannel).not.toHaveBeenCalled()
  })

  it('切换被策略拒绝时返回 403 与原因', async () => {
    mocks.switchChannel.mockResolvedValue({
      success: false,
      message: 'NapCat 通道切换未启用（需在配置文件中将 channel.switcherEnabled 设为 true）',
    })

    const res = await POST(requestWithBody({ channel: 'napcat' }))

    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toEqual({
      success: false,
      message: 'NapCat 通道切换未启用（需在配置文件中将 channel.switcherEnabled 设为 true）',
    })
    expect(mocks.ensureStarted).toHaveBeenCalledTimes(1)
    expect(mocks.switchChannel).toHaveBeenCalledWith('napcat')
  })

  it('切换成功时返回 200 与最新通道状态', async () => {
    const napcatState = {
      ...channelState,
      active: 'napcat',
      configured: 'napcat',
      switcherEnabled: true,
    }
    mocks.getState.mockReturnValue(napcatState)
    mocks.switchChannel.mockResolvedValue({ success: true })

    const res = await POST(requestWithBody({ channel: 'napcat' }))

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ success: true, data: napcatState })
    expect(mocks.ensureStarted).toHaveBeenCalledTimes(1)
    expect(mocks.switchChannel).toHaveBeenCalledWith('napcat')
  })

  it('管理器抛异常时返回 400 Invalid request', async () => {
    mocks.switchChannel.mockRejectedValue(new Error('unexpected'))

    const res = await POST(requestWithBody({ channel: 'qqbot' }))

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ success: false, message: 'Invalid request' })
  })
})
