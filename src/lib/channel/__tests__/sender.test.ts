/**
 * channel/sender 单元测试（全离线 mock，不访问真实 NapCat/QQ/文件系统）
 *
 * 覆盖：qqbot 私聊文本/语音分发、napcat 文本/语音载荷构造、失败降级与目标边界。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  readFileSync: vi.fn(),
  sendAction: vi.fn(),
  getConfig: vi.fn(),
  logSystem: vi.fn(),
  getQQBotClient: vi.fn(),
  qqbotSendText: vi.fn(),
  qqbotSendVoice: vi.fn(),
}))

vi.mock('fs', () => ({
  readFileSync: mocks.readFileSync,
}))

vi.mock('@/lib/napcat-ws', () => ({
  napcatWS: { sendAction: mocks.sendAction },
}))

vi.mock('@/lib/config', () => ({
  configManager: { getConfig: mocks.getConfig },
}))

vi.mock('@/lib/logger', () => ({
  logger: { logSystem: mocks.logSystem },
}))

vi.mock('@/lib/qqbot/client', () => ({
  getQQBotClient: mocks.getQQBotClient,
}))

import { sendText, sendVoice } from '../sender'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getConfig.mockReturnValue({ tts: { format: 'wav' } })
  mocks.readFileSync.mockReturnValue(Buffer.from('abc'))
  mocks.sendAction.mockResolvedValue({ status: 'ok', message: 'ok' })
  mocks.getQQBotClient.mockReturnValue({
    sendText: mocks.qqbotSendText,
    sendVoice: mocks.qqbotSendVoice,
  })
  mocks.qqbotSendText.mockResolvedValue({ ok: true })
  mocks.qqbotSendVoice.mockResolvedValue({ ok: true })
})

describe('channel/sender sendText 官方通道分发', () => {
  it('qqbot 通道委托 QQBotClient.sendText，携带目标与被动回复参数，不调用 NapCat', async () => {
    const target = { scene: 'private' as const, userId: 'user-1' }
    const opts = { replyToMessageId: 'msg-1' }

    await expect(sendText('qqbot', target, '你好', opts)).resolves.toEqual({ ok: true })

    expect(mocks.getQQBotClient).toHaveBeenCalledTimes(1)
    expect(mocks.qqbotSendText).toHaveBeenCalledWith(target, '你好', opts)
    expect(mocks.sendAction).not.toHaveBeenCalled()
  })

  it('qqbot 发送失败结果原样返回，不降级到 NapCat', async () => {
    mocks.qqbotSendText.mockResolvedValue({ ok: false, message: 'QQBot 未连接' })

    await expect(
      sendText('qqbot', { scene: 'private', userId: 'user-2' }, 'hi'),
    ).resolves.toEqual({ ok: false, message: 'QQBot 未连接' })

    expect(mocks.sendAction).not.toHaveBeenCalled()
  })
})

describe('channel/sender sendText NapCat 分支与边界', () => {
  it('私聊文本构造 send_msg 参数并解包 status', async () => {
    await expect(
      sendText('napcat', { scene: 'private', userId: 12345 }, 'hello'),
    ).resolves.toEqual({ ok: true, message: 'ok' })

    expect(mocks.sendAction).toHaveBeenCalledWith('send_msg', {
      message_type: 'private',
      message: [{ type: 'text', data: { text: 'hello' } }],
      user_id: '12345',
    })
  })

  it('群聊文本使用 group_id 并保持字符串化', async () => {
    await sendText('napcat', { scene: 'group', groupId: 67890 }, 'group hi')

    expect(mocks.sendAction).toHaveBeenCalledWith('send_msg', {
      message_type: 'group',
      message: [{ type: 'text', data: { text: 'group hi' } }],
      group_id: '67890',
    })
  })

  it('缺少 userId/groupId 时直接返回失败，不调用 NapCat', async () => {
    await expect(sendText('napcat', { scene: 'private' }, 'x')).resolves.toEqual({
      ok: false,
      message: '缺少 userId',
    })
    await expect(sendText('napcat', { scene: 'group' }, 'x')).resolves.toEqual({
      ok: false,
      message: '缺少 groupId',
    })
    expect(mocks.sendAction).not.toHaveBeenCalled()
  })

  it('userId/groupId 为 0 时视为合法标识', async () => {
    await sendText('napcat', { scene: 'private', userId: 0 }, 'zero')
    await sendText('napcat', { scene: 'group', groupId: 0 }, 'zero')

    expect(mocks.sendAction).toHaveBeenNthCalledWith(1, 'send_msg', {
      message_type: 'private',
      message: [{ type: 'text', data: { text: 'zero' } }],
      user_id: '0',
    })
    expect(mocks.sendAction).toHaveBeenNthCalledWith(2, 'send_msg', {
      message_type: 'group',
      message: [{ type: 'text', data: { text: 'zero' } }],
      group_id: '0',
    })
  })

  it('NapCat 返回非 ok 状态时透传 failed message', async () => {
    mocks.sendAction.mockResolvedValue({ status: 'failed', message: 'not connected' })

    await expect(
      sendText('napcat', { scene: 'private', userId: 'user-3' }, 'hi'),
    ).resolves.toEqual({ ok: false, message: 'not connected' })
  })

  it('NapCat 发送抛异常时返回失败对象而不抛出', async () => {
    mocks.sendAction.mockRejectedValue(new Error('socket closed'))

    await expect(
      sendText('napcat', { scene: 'private', userId: 'user-4' }, 'hi'),
    ).resolves.toEqual({ ok: false, message: 'socket closed' })
  })
})

describe('channel/sender sendVoice 官方通道分发', () => {
  it('qqbot 通道委托 QQBotClient.sendVoice，不读取本地语音文件', async () => {
    const target = { scene: 'private' as const, userId: 'user-voice' }
    const opts = { replyToMessageId: 'msg-voice' }

    await expect(sendVoice('qqbot', target, '/tmp/fake.wav', opts)).resolves.toEqual({
      ok: true,
    })

    expect(mocks.qqbotSendVoice).toHaveBeenCalledWith(target, '/tmp/fake.wav', opts)
    expect(mocks.readFileSync).not.toHaveBeenCalled()
    expect(mocks.sendAction).not.toHaveBeenCalled()
  })

  it('qqbot 语音发送失败结果原样返回，由上层决定降级', async () => {
    mocks.qqbotSendVoice.mockResolvedValue({ ok: false, message: 'upload failed' })

    await expect(
      sendVoice('qqbot', { scene: 'private', userId: 'user-voice-2' }, '/tmp/fake.wav'),
    ).resolves.toEqual({ ok: false, message: 'upload failed' })
  })
})

describe('channel/sender sendVoice NapCat 分支与边界', () => {
  it('wav 语音读取文件并以 base64 data URI 发送给私聊', async () => {
    await expect(
      sendVoice('napcat', { scene: 'private', userId: 'user-v1' }, '/tmp/voice.wav'),
    ).resolves.toEqual({ ok: true, message: 'ok' })

    expect(mocks.readFileSync).toHaveBeenCalledWith('/tmp/voice.wav')
    expect(mocks.sendAction).toHaveBeenCalledWith('send_msg', {
      message_type: 'private',
      message: [
        { type: 'record', data: { file: 'data:audio/wav;base64,YWJj' } },
      ],
      user_id: 'user-v1',
    })
  })

  it('mp3 格式与群聊目标使用 audio/mpeg 与 group_id', async () => {
    mocks.getConfig.mockReturnValue({ tts: { format: 'mp3' } })

    await sendVoice('napcat', { scene: 'group', groupId: 'g-1' }, '/tmp/voice.mp3')

    expect(mocks.sendAction).toHaveBeenCalledWith('send_msg', {
      message_type: 'group',
      message: [
        { type: 'record', data: { file: 'data:audio/mpeg;base64,YWJj' } },
      ],
      group_id: 'g-1',
    })
  })

  it('读取语音文件失败时返回失败并记录系统日志', async () => {
    mocks.readFileSync.mockImplementation(() => {
      throw new Error('ENOENT: no such file')
    })

    await expect(
      sendVoice('napcat', { scene: 'private', userId: 'user-v2' }, '/tmp/missing.wav'),
    ).resolves.toEqual({ ok: false, message: 'ENOENT: no such file' })

    expect(mocks.sendAction).not.toHaveBeenCalled()
    expect(mocks.logSystem).toHaveBeenCalledWith('ChannelSender: 读取语音文件失败', {
      audioPath: '/tmp/missing.wav',
      error: 'ENOENT: no such file',
    })
  })

  it('NapCat 语音发送抛异常时返回失败对象而不抛出', async () => {
    mocks.sendAction.mockRejectedValue(new Error('send failed'))

    await expect(
      sendVoice('napcat', { scene: 'private', userId: 'user-v3' }, '/tmp/voice.wav'),
    ).resolves.toEqual({ ok: false, message: 'send failed' })
  })
})
