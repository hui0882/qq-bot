/**
 * voice-reply 官方通道分支单元测试（全离线 mock，不访问网络、TTS、真实文件或配置）
 *
 * 覆盖：QQ 官方私聊文本/语音分发、被动回复 message_id 透传、语音未启用/发送失败降级、
 * TTS/语音异常路径、AI 失败回退、命令分支与消息边界/防抖。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  textToSpeech: vi.fn(),
  getConfig: vi.fn(),
  getUserResponseType: vi.fn(),
  dispatchCommand: vi.fn(),
  logSystem: vi.fn(),
  logAI: vi.fn(),
  processAIMessage: vi.fn(),
  friendlyAIErrorMessage: vi.fn(),
  callLLM: vi.fn(),
  sendText: vi.fn(),
  sendVoice: vi.fn(),
  unlinkSync: vi.fn(),
  splitMessage: vi.fn((text: string) => [text]),
  calculateDelay: vi.fn(() => 0),
  sleep: vi.fn(async () => undefined),
}))

vi.mock('@/lib/tts', () => ({ textToSpeech: mocks.textToSpeech }))
vi.mock('@/lib/config', () => ({
  configManager: { getConfig: mocks.getConfig },
}))
vi.mock('@/lib/user-config', () => ({
  getUserResponseType: mocks.getUserResponseType,
}))
vi.mock('@/lib/commands', () => ({
  dispatchCommand: mocks.dispatchCommand,
}))
vi.mock('@/lib/logger', () => ({
  logger: {
    logSystem: mocks.logSystem,
    logAI: mocks.logAI,
  },
}))
vi.mock('@/lib/ai', () => ({
  processAIMessage: mocks.processAIMessage,
  friendlyAIErrorMessage: mocks.friendlyAIErrorMessage,
}))
vi.mock('@/lib/ai/llm-client', () => ({
  callLLM: mocks.callLLM,
}))
vi.mock('@/lib/channel/sender', () => ({
  sendText: mocks.sendText,
  sendVoice: mocks.sendVoice,
}))
vi.mock('fs', () => ({
  unlinkSync: mocks.unlinkSync,
}))
vi.mock('@/lib/message-splitter', () => ({
  splitMessage: mocks.splitMessage,
  calculateDelay: mocks.calculateDelay,
  sleep: mocks.sleep,
}))

import { handleVoiceReply } from '../voice-reply'
import { createOutboundContext, runInOutboundContext } from '../channel/outbound-context'

interface TestConfigOptions {
  aiEnabled?: boolean
  defaultReplyType?: 'text' | 'voice'
  ttsEnabled?: boolean
  voiceMode?: 'off' | 'always' | 'auto'
  allowUserOverride?: boolean
}

function makeConfig(options: TestConfigOptions = {}) {
  return {
    ai: {
      enabled: options.aiEnabled ?? false,
      defaultReplyType: options.defaultReplyType ?? 'text',
    },
    tts: {
      enabled: options.ttsEnabled ?? false,
    },
    voiceReply: {
      mode: options.voiceMode ?? 'off',
      allowUserOverride: options.allowUserOverride ?? false,
    },
    commands: {
      allowUserOverride: options.allowUserOverride ?? false,
    },
  }
}

function qqbotEvent(userId: string, messageId: string | undefined, text: string) {
  return {
    post_type: 'message',
    message_type: 'private',
    sub_type: 'friend',
    __channel: 'qqbot',
    user_id: userId,
    message_id: messageId,
    raw_message: text,
    message: [{ type: 'text', data: { text } }],
  } as Record<string, unknown>
}

function napcatEvent(userId: string, text: string) {
  return {
    post_type: 'message',
    message_type: 'private',
    user_id: userId,
    message_id: 99999,
    raw_message: text,
    message: [{ type: 'text', data: { text } }],
  } as Record<string, unknown>
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getConfig.mockReturnValue(makeConfig())
  mocks.getUserResponseType.mockReturnValue('text')
  mocks.dispatchCommand.mockResolvedValue(undefined)
  mocks.textToSpeech.mockResolvedValue({ success: true, audioPath: '/tmp/fake-tts.wav' })
  mocks.friendlyAIErrorMessage.mockReturnValue('AI 暂时不可用，请稍后再试')
  mocks.sendText.mockResolvedValue({ ok: true })
  mocks.sendVoice.mockResolvedValue({ ok: true })
  mocks.splitMessage.mockImplementation((text: string) => [text])
})

describe('voice-reply QQ 官方私聊文本分发', () => {
  it('AI 关闭、语音关闭时走 qqbot 文本 echo，并透传 message_id 作为被动回复', async () => {
    await handleVoiceReply(qqbotEvent('u-text-echo', 'm-text-echo', '你好'))

    expect(mocks.sendText).toHaveBeenCalledWith(
      'qqbot',
      { scene: 'private', userId: 'u-text-echo' },
      '你好',
      { replyToMessageId: 'm-text-echo' },
    )
    expect(mocks.sendVoice).not.toHaveBeenCalled()
    expect(mocks.logSystem).toHaveBeenCalledWith('TextReply: sent', {
      userId: 'u-text-echo',
      channel: 'qqbot',
    })
    expect(mocks.logAI).not.toHaveBeenCalled()
  })

  it('qqbot 缺少 message_id 时仍发送文本，replyToMessageId 为 undefined', async () => {
    await handleVoiceReply(qqbotEvent('u-no-msgid', undefined, '无消息ID'))

    expect(mocks.sendText).toHaveBeenCalledWith(
      'qqbot',
      { scene: 'private', userId: 'u-no-msgid' },
      '无消息ID',
      { replyToMessageId: undefined },
    )
  })

  it('文本发送失败时记录失败日志且不抛出', async () => {
    mocks.sendText.mockResolvedValue({ ok: false, message: 'send failed' })

    await expect(
      handleVoiceReply(qqbotEvent('u-text-fail', 'm-text-fail', '失败场景')),
    ).resolves.toBeUndefined()

    expect(mocks.logSystem).toHaveBeenCalledWith('TextReply: failed', {
      error: 'send failed',
      channel: 'qqbot',
    })
  })
})

describe('voice-reply 语音分支与降级', () => {
  it('语音未启用时：qqbot 回退文本，napcat 分支不发送', async () => {
    mocks.getConfig.mockReturnValue(makeConfig({ voiceMode: 'always', ttsEnabled: false }))

    await handleVoiceReply(qqbotEvent('u-voice-disabled', 'm-voice-disabled', '回退文本'))
    await handleVoiceReply(napcatEvent('u-napcat-voice-disabled', 'napcat文本'))

    expect(mocks.sendVoice).not.toHaveBeenCalled()
    expect(mocks.sendText).toHaveBeenCalledTimes(1)
    expect(mocks.sendText).toHaveBeenCalledWith(
      'qqbot',
      { scene: 'private', userId: 'u-voice-disabled' },
      '回退文本',
      { replyToMessageId: 'm-voice-disabled' },
    )
  })

  it('语音启用且发送成功：qqbot 走 sendVoice、透传被动回复并清理临时文件', async () => {
    mocks.getConfig.mockReturnValue(makeConfig({ voiceMode: 'always', ttsEnabled: true }))
    mocks.textToSpeech.mockResolvedValue({ success: true, audioPath: '/tmp/fake-voice-ok.wav' })

    await handleVoiceReply(qqbotEvent('u-voice-ok', 'm-voice-ok', '语音内容'))

    expect(mocks.textToSpeech).toHaveBeenCalledWith('语音内容')
    expect(mocks.sendVoice).toHaveBeenCalledWith(
      'qqbot',
      { scene: 'private', userId: 'u-voice-ok' },
      '/tmp/fake-voice-ok.wav',
      { replyToMessageId: 'm-voice-ok', transcript: '语音内容' },
    )
    expect(mocks.sendText).not.toHaveBeenCalled()
    expect(mocks.unlinkSync).toHaveBeenCalledWith('/tmp/fake-voice-ok.wav')
    expect(mocks.logSystem).toHaveBeenCalledWith('VoiceReply: sent', {
      userId: 'u-voice-ok',
      channel: 'qqbot',
    })
  })

  it('qqbot 语音发送返回失败时回退文本发送，并记录失败原因', async () => {
    mocks.getConfig.mockReturnValue(makeConfig({ voiceMode: 'always', ttsEnabled: true }))
    mocks.textToSpeech.mockResolvedValue({ success: true, audioPath: '/tmp/fake-voice-fail.wav' })
    mocks.sendVoice.mockResolvedValue({ ok: false, message: 'upload failed' })

    await handleVoiceReply(qqbotEvent('u-voice-fail', 'm-voice-fail', '降级文本'))

    expect(mocks.sendVoice).toHaveBeenCalledWith(
      'qqbot',
      { scene: 'private', userId: 'u-voice-fail' },
      '/tmp/fake-voice-fail.wav',
      { replyToMessageId: 'm-voice-fail', transcript: '降级文本' },
    )
    expect(mocks.sendText).toHaveBeenCalledWith(
      'qqbot',
      { scene: 'private', userId: 'u-voice-fail' },
      '降级文本',
      { replyToMessageId: 'm-voice-fail' },
    )
    expect(mocks.logSystem).toHaveBeenCalledWith('VoiceReply: send failed', {
      error: 'upload failed',
      channel: 'qqbot',
    })
    expect(mocks.unlinkSync).toHaveBeenCalledWith('/tmp/fake-voice-fail.wav')
  })

  it('TTS 失败时不发送文本/语音，并清理逻辑不触发', async () => {
    mocks.getConfig.mockReturnValue(makeConfig({ voiceMode: 'always', ttsEnabled: true }))
    mocks.textToSpeech.mockResolvedValue({ success: false, error: 'tts down' })

    await handleVoiceReply(qqbotEvent('u-tts-fail', 'm-tts-fail', 'TTS 失败'))

    expect(mocks.sendVoice).not.toHaveBeenCalled()
    expect(mocks.sendText).not.toHaveBeenCalled()
    expect(mocks.unlinkSync).not.toHaveBeenCalled()
    expect(mocks.logSystem).toHaveBeenCalledWith('VoiceReply: TTS failed', { error: 'tts down' })
  })

  it('sendVoice 抛出异常时记录 error 且仍清理临时文件', async () => {
    mocks.getConfig.mockReturnValue(makeConfig({ voiceMode: 'always', ttsEnabled: true }))
    mocks.textToSpeech.mockResolvedValue({ success: true, audioPath: '/tmp/fake-voice-throw.wav' })
    mocks.sendVoice.mockRejectedValue(new Error('voice crash'))

    await expect(
      handleVoiceReply(qqbotEvent('u-voice-throw', 'm-voice-throw', '异常语音')),
    ).resolves.toBeUndefined()

    expect(mocks.sendText).not.toHaveBeenCalled()
    expect(mocks.logSystem).toHaveBeenCalledWith('VoiceReply: error', { error: 'voice crash' })
    expect(mocks.unlinkSync).toHaveBeenCalledWith('/tmp/fake-voice-throw.wav')
  })
})

describe('voice-reply QQ 官方 AI 回复分支', () => {
  it('AI 调用失败时通过 qqbot 文本发送友好提示', async () => {
    mocks.getConfig.mockReturnValue(makeConfig({ aiEnabled: true, defaultReplyType: 'text' }))
    mocks.processAIMessage.mockResolvedValue({ error: 'llm down' })

    await handleVoiceReply(qqbotEvent('u-ai-err', 'm-ai-err', '提问'))

    expect(mocks.processAIMessage).toHaveBeenCalledWith(
      'u-ai-err',
      '提问',
      'text',
      expect.objectContaining({ enabled: true, defaultReplyType: 'text' }),
    )
    expect(mocks.sendText).toHaveBeenCalledWith(
      'qqbot',
      { scene: 'private', userId: 'u-ai-err' },
      'AI 暂时不可用，请稍后再试',
      { replyToMessageId: 'm-ai-err' },
    )
    expect(mocks.logAI).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u-ai-err',
        direction: 'response',
        data: expect.objectContaining({ error: 'llm down' }),
      }),
    )
  })

  it('AI 文本回复通过 qqbot 分发并保留被动回复参数', async () => {
    mocks.getConfig.mockReturnValue(makeConfig({ aiEnabled: true, defaultReplyType: 'text' }))
    mocks.processAIMessage.mockResolvedValue({ content: 'AI 文本回复' })

    await handleVoiceReply(qqbotEvent('u-ai-text', 'm-ai-text', 'AI 问题'))

    expect(mocks.processAIMessage).toHaveBeenCalledWith(
      'u-ai-text',
      'AI 问题',
      'text',
      expect.objectContaining({ enabled: true }),
    )
    expect(mocks.sendText).toHaveBeenCalledWith(
      'qqbot',
      { scene: 'private', userId: 'u-ai-text' },
      'AI 文本回复',
      { replyToMessageId: 'm-ai-text' },
    )
    expect(mocks.sendVoice).not.toHaveBeenCalled()
    expect(mocks.logAI).toHaveBeenCalledTimes(2)
  })

  it('AI 语音回复通过 qqbot sendVoice 发送并清理临时文件', async () => {
    mocks.getConfig.mockReturnValue(
      makeConfig({ aiEnabled: true, defaultReplyType: 'voice', voiceMode: 'always', ttsEnabled: true }),
    )
    mocks.processAIMessage.mockResolvedValue({ content: 'AI 语音回复' })
    mocks.textToSpeech.mockResolvedValue({ success: true, audioPath: '/tmp/fake-ai-voice.wav' })

    await handleVoiceReply(qqbotEvent('u-ai-voice', 'm-ai-voice', '语音问题'))

    expect(mocks.processAIMessage).toHaveBeenCalledWith(
      'u-ai-voice',
      '语音问题',
      'voice',
      expect.objectContaining({ enabled: true }),
    )
    expect(mocks.sendVoice).toHaveBeenCalledWith(
      'qqbot',
      { scene: 'private', userId: 'u-ai-voice' },
      '/tmp/fake-ai-voice.wav',
      { replyToMessageId: 'm-ai-voice', transcript: 'AI 语音回复' },
    )
    expect(mocks.sendText).not.toHaveBeenCalled()
    expect(mocks.unlinkSync).toHaveBeenCalledWith('/tmp/fake-ai-voice.wav')
  })
})

describe('voice-reply 命令与边界处理', () => {
  it('以 / 开头的命令交给 dispatchCommand，不直接发送回复', async () => {
    const event = qqbotEvent('u-command', 'm-command', '/help')

    await handleVoiceReply(event)

    expect(mocks.dispatchCommand).toHaveBeenCalledWith(event)
    expect(mocks.sendText).not.toHaveBeenCalled()
    expect(mocks.sendVoice).not.toHaveBeenCalled()
    expect(mocks.logAI).not.toHaveBeenCalled()
  })

  it('忽略非私聊、无有效用户、自发消息、空白内容与非消息事件', async () => {
    await handleVoiceReply({
      ...qqbotEvent('u-group', 'm-group', 'group'),
      message_type: 'group',
    })
    await handleVoiceReply(qqbotEvent('0', 'm-zero', 'zero'))
    await handleVoiceReply({ ...qqbotEvent('u-zero-num', 'm-zero-num', 'zero'), user_id: 0 })
    await handleVoiceReply({
      ...qqbotEvent('u-self', 'm-self', 'self'),
      self_id: 'u-self',
    })
    await handleVoiceReply(qqbotEvent('u-empty', 'm-empty', '   '))
    await handleVoiceReply({ post_type: 'notice', notice_type: 'group_increase' })

    expect(mocks.sendText).not.toHaveBeenCalled()
    expect(mocks.sendVoice).not.toHaveBeenCalled()
    expect(mocks.processAIMessage).not.toHaveBeenCalled()
    expect(mocks.dispatchCommand).not.toHaveBeenCalled()
  })

  it('同一用户冷却时间内重复消息只回复一次', async () => {
    await handleVoiceReply(qqbotEvent('u-debounce', 'm-debounce-1', '第一条'))
    await handleVoiceReply(qqbotEvent('u-debounce', 'm-debounce-2', '第二条'))

    expect(mocks.sendText).toHaveBeenCalledTimes(1)
    expect(mocks.sendText).toHaveBeenCalledWith(
      'qqbot',
      { scene: 'private', userId: 'u-debounce' },
      '第一条',
      { replyToMessageId: 'm-debounce-1' },
    )
  })
})

describe('voice-reply 测试注入冷却绕过', () => {
  it('请求级 bypassCooldown=true 时同一用户连续消息均会回复', async () => {
    const context = createOutboundContext({ bypassCooldown: true })

    await runInOutboundContext(context, async () => {
      await handleVoiceReply(qqbotEvent('u-bypass-cooldown', 'm-bypass-1', '第一条'))
      await handleVoiceReply(qqbotEvent('u-bypass-cooldown', 'm-bypass-2', '第二条'))
    })

    expect(mocks.sendText).toHaveBeenCalledTimes(2)
    expect(mocks.sendText).toHaveBeenNthCalledWith(
      1,
      'qqbot',
      { scene: 'private', userId: 'u-bypass-cooldown' },
      '第一条',
      { replyToMessageId: 'm-bypass-1' },
    )
    expect(mocks.sendText).toHaveBeenNthCalledWith(
      2,
      'qqbot',
      { scene: 'private', userId: 'u-bypass-cooldown' },
      '第二条',
      { replyToMessageId: 'm-bypass-2' },
    )
  })
})
