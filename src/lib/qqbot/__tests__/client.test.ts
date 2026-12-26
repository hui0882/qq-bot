/**
 * QQBotClient 单元测试（全离线 mock SDK，不发起真实网络请求、不读写真实配置）
 *
 * 覆盖：配置校验、启动/停止生命周期、状态上报、事件归一化与分发、
 * sendText/sendVoice、同一 msg_id 连续被动回复的 msg_seq 递增及异常路径。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

interface FakeBotInstance {
  options: Record<string, unknown>
  handlers: Map<string, (event: Record<string, unknown>) => void>
  startCalls: number
  stopCalls: number
}

interface FakeEntryCall {
  kind: 'user' | 'group'
  id: string
  args: unknown[]
}

const sdkState = vi.hoisted(() => ({
  bots: [] as FakeBotInstance[],
  calls: [] as FakeEntryCall[],
  audioArgs: [] as string[],
  startError: null as Error | null,
  stopError: null as Error | null,
  sendError: null as Error | null,
}))

vi.mock('qq-official-bot', () => {
  class FakeBot implements FakeBotInstance {
    options: Record<string, unknown>
    handlers = new Map<string, (event: Record<string, unknown>) => void>()
    startCalls = 0
    stopCalls = 0

    constructor(options: Record<string, unknown>) {
      this.options = options
      sdkState.bots.push(this)
    }

    on(event: string, handler: (event: Record<string, unknown>) => void) {
      this.handlers.set(event, handler)
      return this
    }

    async start() {
      this.startCalls += 1
      if (sdkState.startError) throw sdkState.startError
    }

    async stop() {
      this.stopCalls += 1
      if (sdkState.stopError) throw sdkState.stopError
    }

    private entry(kind: 'user' | 'group', id: string) {
      return {
        send: async (...args: unknown[]) => {
          sdkState.calls.push({ kind, id, args })
          if (sdkState.sendError) throw sdkState.sendError
          return {}
        },
      }
    }

    user(id: string) {
      return this.entry('user', id)
    }

    group(id: string) {
      return this.entry('group', id)
    }
  }

  return {
    Bot: FakeBot,
    ReceiverMode: { WEBSOCKET: 'websocket' },
    segment: {
      audio: vi.fn((audioPath: string) => {
        sdkState.audioArgs.push(audioPath)
        return { type: 'audio', data: { file: audioPath } }
      }),
    },
  }
})

const { mockLogSystem } = vi.hoisted(() => ({
  mockLogSystem: vi.fn(),
}))

vi.mock('@/lib/logger', () => ({
  logger: { logSystem: mockLogSystem },
}))

import { getQQBotClient } from '../client'

const TEST_CONFIG = {
  appId: 'test-app-id',
  clientSecret: 'test-client-secret',
}

function createClient() {
  delete (globalThis as { __qqBotClient?: unknown }).__qqBotClient
  return getQQBotClient()
}

beforeEach(() => {
  vi.clearAllMocks()
  sdkState.bots.length = 0
  sdkState.calls.length = 0
  sdkState.audioArgs.length = 0
  sdkState.startError = null
  sdkState.stopError = null
  sdkState.sendError = null
})

describe('QQBotClient 配置校验', () => {
  it('isConfigured 仅在 appId 与 clientSecret 均非空（去除空白后）时为 true', () => {
    const client = createClient()

    expect(client.isConfigured({ appId: '', clientSecret: '' })).toBe(false)
    expect(client.isConfigured({ appId: '   ', clientSecret: 'secret' })).toBe(false)
    expect(client.isConfigured({ appId: 'app', clientSecret: '   ' })).toBe(false)
    expect(client.isConfigured({ appId: 'app', clientSecret: 'secret' })).toBe(true)
    expect(client.isConfigured({ appId: ' app ', clientSecret: ' secret ' })).toBe(true)
  })

  it('makeConfigKey 同时包含 appId 与 clientSecret，配置变化时 key 不同', () => {
    const client = createClient()

    expect(client.makeConfigKey({ appId: 'a', clientSecret: 'b' })).toBe('a:b')
    expect(client.makeConfigKey({ appId: 'a', clientSecret: 'c' })).not.toBe(
      client.makeConfigKey({ appId: 'a', clientSecret: 'b' }),
    )
  })
})

describe('QQBotClient 启动/停止生命周期与状态上报', () => {
  it('未配置时 start 跳过连接，不创建 SDK 实例且保持 disconnected', async () => {
    const client = createClient()

    await client.start({ appId: '  ', clientSecret: '' })

    expect(sdkState.bots).toHaveLength(0)
    expect(client.getStatus()).toBe('disconnected')
    expect(client.getConfigKey()).toBe('')
    expect(mockLogSystem).toHaveBeenCalledWith('QQBot: 未配置 AppID/ClientSecret，跳过连接')
  })

  it('start 成功时注册事件、启动 SDK 并进入 connected 状态', async () => {
    const client = createClient()

    await client.start({ appId: 'test-app-id', clientSecret: 'test-client-secret' })

    expect(sdkState.bots).toHaveLength(1)
    expect(sdkState.bots[0].options).toMatchObject({
      appid: 'test-app-id',
      secret: 'test-client-secret',
      intents: ['GROUP_AND_C2C_EVENT'],
      mode: 'websocket',
      logLevel: 'info',
    })
    expect(sdkState.bots[0].startCalls).toBe(1)
    expect(sdkState.bots[0].handlers.has('message.private')).toBe(true)
    expect(sdkState.bots[0].handlers.has('message.group')).toBe(true)
    expect(sdkState.bots[0].handlers.has('error')).toBe(true)
    expect(client.getStatus()).toBe('connected')
    expect(client.getConfigKey()).toBe('test-app-id:test-client-secret')
    expect(mockLogSystem).toHaveBeenCalledWith('QQBot: 已启动连接', { appId: 'test-app-id' })
  })

  it('start 失败时上报 error、清理 configKey，并可被 stop 重置为 disconnected', async () => {
    sdkState.startError = new Error('sdk start failed')
    const client = createClient()

    await client.start(TEST_CONFIG)

    expect(client.getStatus()).toBe('error')
    expect(client.getConfigKey()).toBe('')
    expect(mockLogSystem).toHaveBeenCalledWith('QQBot: 启动失败', { error: 'sdk start failed' })

    await client.stop()
    expect(client.getStatus()).toBe('disconnected')
  })

  it('重复 start 会先停止旧实例，再启动新配置', async () => {
    const client = createClient()
    await client.start(TEST_CONFIG)
    const firstBot = sdkState.bots[0]

    await client.start({ appId: 'test-app-id-2', clientSecret: 'test-client-secret-2' })

    expect(firstBot.stopCalls).toBe(1)
    expect(sdkState.bots).toHaveLength(2)
    expect(sdkState.bots[1].startCalls).toBe(1)
    expect(client.getStatus()).toBe('connected')
    expect(client.getConfigKey()).toBe('test-app-id-2:test-client-secret-2')
    expect(mockLogSystem).toHaveBeenCalledWith('QQBot: 已停止连接')
  })

  it('stop 在无实例时安全；停止异常仍归位 disconnected 且不抛出', async () => {
    const client = createClient()
    await client.stop()
    expect(client.getStatus()).toBe('disconnected')

    await client.start(TEST_CONFIG)
    sdkState.stopError = new Error('stop failed')

    await expect(client.stop()).resolves.toBeUndefined()
    expect(sdkState.bots[0].stopCalls).toBe(1)
    expect(client.getStatus()).toBe('disconnected')
    expect(client.getConfigKey()).toBe('')
    expect(mockLogSystem).toHaveBeenCalledWith('QQBot: 停止连接异常', { error: 'stop failed' })

    await client.stop()
    expect(sdkState.bots[0].stopCalls).toBe(1)
  })
})

describe('QQBotClient 事件处理', () => {
  it('私聊 friend 事件归一化后交给处理器，非 friend 私聊被忽略', async () => {
    const client = createClient()
    const handler = vi.fn()
    client.setMessageHandler(handler)
    await client.start(TEST_CONFIG)
    const onPrivate = sdkState.bots[0].handlers.get('message.private')!

    onPrivate({
      id: 'msg-private-1',
      content: '你好',
      sub_type: 'friend',
      sender: { user_openid: 'user-a', user_name: '测试用户' },
    })

    expect(handler).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledWith({
      post_type: 'message',
      message_type: 'private',
      sub_type: 'friend',
      self_id: 0,
      user_id: 'user-a',
      message_id: 'msg-private-1',
      raw_message: '你好',
      message: [{ type: 'text', data: { text: '你好' } }],
      sender: { user_id: 'user-a', nickname: '测试用户' },
      time: expect.any(Number),
      __channel: 'qqbot',
    })

    onPrivate({
      id: 'msg-private-2',
      content: '忽略',
      sub_type: 'group',
      sender: { user_openid: 'user-a' },
    })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('消息处理器抛异常时被捕获并记录系统日志', async () => {
    const client = createClient()
    client.setMessageHandler(() => {
      throw new Error('handler boom')
    })
    await client.start(TEST_CONFIG)
    const onPrivate = sdkState.bots[0].handlers.get('message.private')!

    expect(() =>
      onPrivate({
        id: 'msg-private-3',
        content: 'hello',
        sub_type: 'friend',
        sender: { user_openid: 'user-b' },
      }),
    ).not.toThrow()
    expect(mockLogSystem).toHaveBeenCalledWith('QQBot: 消息处理异常', { error: 'handler boom' })
  })

  it('群消息只记录日志不进入私聊处理器；SDK error 事件记录连接错误', async () => {
    const client = createClient()
    const handler = vi.fn()
    client.setMessageHandler(handler)
    await client.start(TEST_CONFIG)
    const onGroup = sdkState.bots[0].handlers.get('message.group')!
    const onError = sdkState.bots[0].handlers.get('error')!

    onGroup({ group_id: 'group-1', sender: { user_openid: 'user-c' } })
    onError(new Error('socket closed') as unknown as Record<string, unknown>)

    expect(handler).not.toHaveBeenCalled()
    expect(mockLogSystem).toHaveBeenCalledWith('QQBot: 收到群消息（暂不处理）', {
      groupId: 'group-1',
      userId: 'user-c',
    })
    expect(mockLogSystem).toHaveBeenCalledWith('QQBot: 连接错误', { error: 'socket closed' })
  })
})

describe('QQBotClient sendText', () => {
  it('未连接时返回失败结果而非抛出', async () => {
    const client = createClient()

    await expect(
      client.sendText({ scene: 'private', userId: 'user-1' }, 'hello'),
    ).resolves.toEqual({ ok: false, message: 'QQBot 未连接' })
    expect(mockLogSystem).toHaveBeenCalledWith('QQBot: 发送文本失败', { error: 'QQBot 未连接' })
  })

  it('缺少用户/群标识时返回明确错误，0 视为合法标识', async () => {
    const client = createClient()
    await client.start(TEST_CONFIG)

    await expect(client.sendText({ scene: 'private' }, 'x')).resolves.toEqual({
      ok: false,
      message: '缺少 userId',
    })
    await expect(client.sendText({ scene: 'group' }, 'x')).resolves.toEqual({
      ok: false,
      message: '缺少 groupId',
    })

    await expect(client.sendText({ scene: 'private', userId: 0 }, 'zero-user')).resolves.toEqual({
      ok: true,
    })
    await expect(client.sendText({ scene: 'group', groupId: 0 }, 'zero-group')).resolves.toEqual({
      ok: true,
    })
    expect(sdkState.calls).toEqual([
      { kind: 'user', id: '0', args: ['zero-user', undefined, undefined] },
      { kind: 'group', id: '0', args: ['zero-group', undefined, undefined] },
    ])
  })

  it('私聊/群聊文本发送正确路由，普通回复不带被动回复参数', async () => {
    const client = createClient()
    await client.start(TEST_CONFIG)

    await expect(
      client.sendText({ scene: 'private', userId: 'user-2' }, '私聊文本'),
    ).resolves.toEqual({ ok: true })
    await expect(
      client.sendText({ scene: 'group', groupId: 'group-2' }, '群聊文本'),
    ).resolves.toEqual({ ok: true })

    expect(sdkState.calls).toEqual([
      { kind: 'user', id: 'user-2', args: ['私聊文本', undefined, undefined] },
      { kind: 'group', id: 'group-2', args: ['群聊文本', undefined, undefined] },
    ])
  })

  it('同 msg_id 连续被动回复时 msg_seq 依次递增，不同 msg_id 独立计数', async () => {
    const client = createClient()
    await client.start(TEST_CONFIG)
    const target = { scene: 'private' as const, userId: 'user-seq' }

    await client.sendText(target, '1', { replyToMessageId: 'msg-seq-a' })
    await client.sendText(target, '2', { replyToMessageId: 'msg-seq-a' })
    await client.sendText(target, '3', { replyToMessageId: 'msg-seq-a' })
    await client.sendText(target, '4', { replyToMessageId: 'msg-seq-b' })

    expect(sdkState.calls.map((call) => call.args)).toEqual([
      ['1', { id: 'msg-seq-a' }, { msgSeq: 1 }],
      ['2', { id: 'msg-seq-a' }, { msgSeq: 2 }],
      ['3', { id: 'msg-seq-a' }, { msgSeq: 3 }],
      ['4', { id: 'msg-seq-b' }, { msgSeq: 1 }],
    ])
  })

  it('显式传入 msgSeq 时使用显式值且不消耗自动计数', async () => {
    const client = createClient()
    await client.start(TEST_CONFIG)
    const target = { scene: 'private' as const, userId: 'user-seq-explicit' }

    await client.sendText(target, 'explicit', { replyToMessageId: 'msg-explicit', msgSeq: 9 })
    await client.sendText(target, 'auto', { replyToMessageId: 'msg-explicit' })

    expect(sdkState.calls[0].args).toEqual([
      'explicit',
      { id: 'msg-explicit' },
      { msgSeq: 9 },
    ])
    expect(sdkState.calls[1].args).toEqual([
      'auto',
      { id: 'msg-explicit' },
      { msgSeq: 1 },
    ])
  })

  it('底层发送异常时返回失败结果并记录日志', async () => {
    sdkState.sendError = new Error('send text failed')
    const client = createClient()
    await client.start(TEST_CONFIG)

    await expect(
      client.sendText({ scene: 'private', userId: 'user-3' }, 'hi'),
    ).resolves.toEqual({ ok: false, message: 'send text failed' })
    expect(mockLogSystem).toHaveBeenCalledWith('QQBot: 发送文本失败', { error: 'send text failed' })
  })
})

describe('QQBotClient sendVoice', () => {
  it('未连接或缺少目标标识时返回失败结果', async () => {
    const client = createClient()

    await expect(
      client.sendVoice({ scene: 'private', userId: 'user-v' }, '/tmp/fake.wav'),
    ).resolves.toEqual({ ok: false, message: 'QQBot 未连接' })

    await client.start(TEST_CONFIG)
    await expect(
      client.sendVoice({ scene: 'private' }, '/tmp/fake.wav'),
    ).resolves.toEqual({ ok: false, message: '缺少 userId' })
    await expect(
      client.sendVoice({ scene: 'group' }, '/tmp/fake.wav'),
    ).resolves.toEqual({ ok: false, message: '缺少 groupId' })
  })

  it('语音发送使用 SDK segment.audio，并透传被动回复参数与 msg_seq 递增', async () => {
    const client = createClient()
    await client.start(TEST_CONFIG)
    const target = { scene: 'private' as const, userId: 'user-voice' }

    await expect(
      client.sendVoice(target, '/tmp/fake-voice.wav', { replyToMessageId: 'msg-voice-a' }),
    ).resolves.toEqual({ ok: true })
    await expect(
      client.sendVoice(target, '/tmp/fake-voice.wav', { replyToMessageId: 'msg-voice-a' }),
    ).resolves.toEqual({ ok: true })

    expect(sdkState.audioArgs).toEqual(['/tmp/fake-voice.wav', '/tmp/fake-voice.wav'])
    expect(sdkState.calls[0]).toEqual({
      kind: 'user',
      id: 'user-voice',
      args: [
        [{ type: 'audio', data: { file: '/tmp/fake-voice.wav' } }],
        { id: 'msg-voice-a' },
        { msgSeq: 1 },
      ],
    })
    expect(sdkState.calls[1].args[1]).toEqual({ id: 'msg-voice-a' })
    expect(sdkState.calls[1].args[2]).toEqual({ msgSeq: 2 })
  })

  it('语音发送异常时返回失败结果并记录日志', async () => {
    sdkState.sendError = new Error('voice upload failed')
    const client = createClient()
    await client.start(TEST_CONFIG)

    await expect(
      client.sendVoice({ scene: 'private', userId: 'user-voice-err' }, '/tmp/fake.wav'),
    ).resolves.toEqual({ ok: false, message: 'voice upload failed' })
    expect(mockLogSystem).toHaveBeenCalledWith('QQBot: 发送语音失败', {
      error: 'voice upload failed',
    })
  })
})
