import { describe, expect, it } from 'vitest'
import {
  buildConfigSavePayload,
  DEFAULT_QQBOT_CREDENTIAL_VISIBILITY,
  DEFAULT_SECRET_VISIBILITY,
  getCredentialInputType,
  getSecretToggleLabel,
  getVisibilityToggleLabel,
  isMaskedSecretPlaceholder,
  MASKED_SECRET_PLACEHOLDER,
  QQBOT_CREDENTIAL_FIELDS,
  QQBOT_CREDENTIAL_LABELS,
  resolveEffectiveChannel,
  SECRET_FIELD_LABELS,
  toggleCredentialReveal,
} from '@/lib/ui/config'

describe('isMaskedSecretPlaceholder', () => {
  it('识别当前圆点掩码与历史 *** 掩码', () => {
    expect(isMaskedSecretPlaceholder(MASKED_SECRET_PLACEHOLDER)).toBe(true)
    expect(isMaskedSecretPlaceholder('••••••••••••')).toBe(true)
    expect(isMaskedSecretPlaceholder('***')).toBe(true)
  })

  it('明文、空值与非法类型不算掩码', () => {
    expect(isMaskedSecretPlaceholder('plain-secret')).toBe(false)
    expect(isMaskedSecretPlaceholder('')).toBe(false)
    expect(isMaskedSecretPlaceholder('   ')).toBe(false)
    expect(isMaskedSecretPlaceholder(null)).toBe(false)
    expect(isMaskedSecretPlaceholder(undefined)).toBe(false)
    expect(isMaskedSecretPlaceholder(12345)).toBe(false)
  })
})

describe('QQBot 凭据默认隐藏态与显隐切换辅助', () => {
  it('AppID 与 ClientSecret 默认均为隐藏态（password）', () => {
    expect(QQBOT_CREDENTIAL_FIELDS).toEqual(['appId', 'clientSecret'])
    expect(DEFAULT_QQBOT_CREDENTIAL_VISIBILITY).toEqual({
      appId: false,
      clientSecret: false,
    })
    for (const field of QQBOT_CREDENTIAL_FIELDS) {
      expect(getCredentialInputType(DEFAULT_QQBOT_CREDENTIAL_VISIBILITY[field])).toBe('password')
    }
  })

  it('toggleCredentialReveal 在隐藏与显示之间往返切换', () => {
    const revealed = toggleCredentialReveal(DEFAULT_QQBOT_CREDENTIAL_VISIBILITY.appId)
    expect(revealed).toBe(true)
    expect(getCredentialInputType(revealed)).toBe('text')

    const hiddenAgain = toggleCredentialReveal(revealed)
    expect(hiddenAgain).toBe(false)
    expect(getCredentialInputType(hiddenAgain)).toBe('password')
  })

  it('AppID 与 ClientSecret 的小眼睛 aria-label 文案清晰且一致', () => {
    expect(QQBOT_CREDENTIAL_LABELS.appId).toBe('QQ 机器人 AppID')
    expect(QQBOT_CREDENTIAL_LABELS.clientSecret).toBe('QQ 机器人 ClientSecret')

    expect(getVisibilityToggleLabel(QQBOT_CREDENTIAL_LABELS.appId, false)).toBe('显示 QQ 机器人 AppID')
    expect(getVisibilityToggleLabel(QQBOT_CREDENTIAL_LABELS.appId, true)).toBe('隐藏 QQ 机器人 AppID')
    expect(getVisibilityToggleLabel(QQBOT_CREDENTIAL_LABELS.clientSecret, false)).toBe('显示 QQ 机器人 ClientSecret')
    expect(getVisibilityToggleLabel(QQBOT_CREDENTIAL_LABELS.clientSecret, true)).toBe('隐藏 QQ 机器人 ClientSecret')
  })
})

describe('AI / TTS API Key 默认隐藏态与小眼睛辅助', () => {
  it('aiApiKey 与 ttsApiKey 默认均为隐藏态（password）', () => {
    expect(DEFAULT_SECRET_VISIBILITY.aiApiKey).toBe(false)
    expect(DEFAULT_SECRET_VISIBILITY.ttsApiKey).toBe(false)
    expect(getCredentialInputType(DEFAULT_SECRET_VISIBILITY.aiApiKey)).toBe('password')
    expect(getCredentialInputType(DEFAULT_SECRET_VISIBILITY.ttsApiKey)).toBe('password')
  })

  it('小眼睛切换在隐藏与显示之间往返切换', () => {
    const aiRevealed = toggleCredentialReveal(DEFAULT_SECRET_VISIBILITY.aiApiKey)
    const ttsRevealed = toggleCredentialReveal(DEFAULT_SECRET_VISIBILITY.ttsApiKey)
    expect(aiRevealed).toBe(true)
    expect(ttsRevealed).toBe(true)
    expect(getCredentialInputType(aiRevealed)).toBe('text')
    expect(getCredentialInputType(ttsRevealed)).toBe('text')
    expect(getCredentialInputType(toggleCredentialReveal(aiRevealed))).toBe('password')
    expect(getCredentialInputType(toggleCredentialReveal(ttsRevealed))).toBe('password')
  })

  it('aria-label 清晰区分 AI API Key 与 TTS API Key', () => {
    expect(SECRET_FIELD_LABELS.aiApiKey).toBe('AI API Key')
    expect(SECRET_FIELD_LABELS.ttsApiKey).toBe('TTS API Key')
    expect(getSecretToggleLabel('aiApiKey', false)).toBe('显示 AI API Key')
    expect(getSecretToggleLabel('aiApiKey', true)).toBe('隐藏 AI API Key')
    expect(getSecretToggleLabel('ttsApiKey', false)).toBe('显示 TTS API Key')
    expect(getSecretToggleLabel('ttsApiKey', true)).toBe('隐藏 TTS API Key')
  })
})

describe('resolveEffectiveChannel', () => {
  it('switcherEnabled=false 时强制 qqbot', () => {
    expect(resolveEffectiveChannel({ channel: { active: 'napcat', switcherEnabled: false } })).toBe('qqbot')
  })

  it('switcherEnabled=true 且 active=napcat 时为 napcat', () => {
    expect(resolveEffectiveChannel({ channel: { active: 'napcat', switcherEnabled: true } })).toBe('napcat')
  })

  it('switcherEnabled=true 且 active=qqbot 时为 qqbot', () => {
    expect(resolveEffectiveChannel({ channel: { active: 'qqbot', switcherEnabled: true } })).toBe('qqbot')
    expect(resolveEffectiveChannel({})).toBe('qqbot')
  })
})

describe('buildConfigSavePayload', () => {
  const baseConfig = {
    channel: { active: 'napcat', switcherEnabled: false },
    qqbot: { appId: 'app-123', clientSecret: 'real-client-secret' },
    ws: { url: 'ws://127.0.0.1:3001', token: 'real-ws-token', reconnect: true },
    ai: {
      enabled: true,
      baseUrl: 'https://ai.example.test/v1',
      apiKey: 'fake-ai-key',
      model: 'fake-ai-model',
      maxTokens: 4096,
      temperature: 0.3,
      maxContextRounds: 12,
      defaultReplyType: 'text',
      debugContext: false,
      fileReplyEnabled: false,
      systemPrompt: 'fake system prompt',
    },
    tts: {
      enabled: true,
      apiUrl: 'https://tts.example.test/v1',
      apiKey: 'fake-tts-key',
      model: 'fake-tts-model',
      voice: 'fake-voice',
      style: 'fake-style',
      format: 'wav',
    },
    log: { maxEntries: 5000, persistToFile: true, logDir: 'data/logs' },
  }

  it('真实配置保持不变时原样提交 appId/clientSecret，后端按原值落盘', () => {
    const payload = buildConfigSavePayload(baseConfig)
    expect(payload.qqbot).toEqual({
      appId: 'app-123',
      clientSecret: 'real-client-secret',
    })
  })

  it('修改为新的明文 appId/clientSecret 时正常提交', () => {
    const payload = buildConfigSavePayload({
      ...baseConfig,
      qqbot: { appId: 'app-456', clientSecret: 'brand-new-secret' },
    })
    expect(payload.qqbot).toEqual({
      appId: 'app-456',
      clientSecret: 'brand-new-secret',
    })
  })

  it('清空 clientSecret 时提交空字符串，支持清空已保存配置', () => {
    const payload = buildConfigSavePayload({
      ...baseConfig,
      qqbot: { appId: 'app-123', clientSecret: '' },
    })
    expect(payload.qqbot).toEqual({ appId: 'app-123', clientSecret: '' })
  })

  it('意外保留脱敏占位符时不提交 clientSecret，避免覆盖真实密钥', () => {
    const payload = buildConfigSavePayload({
      ...baseConfig,
      qqbot: { appId: 'app-123', clientSecret: MASKED_SECRET_PLACEHOLDER },
    })
    expect(payload.qqbot).toEqual({ appId: 'app-123' })
    expect((payload.qqbot as Record<string, unknown>).clientSecret).toBeUndefined()
  })

  it('历史 *** 占位符同样不下发 clientSecret', () => {
    const payload = buildConfigSavePayload({
      ...baseConfig,
      qqbot: { appId: 'app-123', clientSecret: '***' },
    })
    expect(payload.qqbot).toEqual({ appId: 'app-123' })
  })

  it('channel 仅提交有效 active，不下发 switcherEnabled', () => {
    const payload = buildConfigSavePayload(baseConfig)
    expect(payload.channel).toEqual({ active: 'qqbot' })
    expect(payload.channel).not.toHaveProperty('switcherEnabled')

    const payloadEnabled = buildConfigSavePayload({
      ...baseConfig,
      channel: { active: 'napcat', switcherEnabled: true },
    })
    expect(payloadEnabled.channel).toEqual({ active: 'napcat' })
  })

  it('其余配置分区原样保留', () => {
    const payload = buildConfigSavePayload(baseConfig)
    expect(payload.ws).toEqual(baseConfig.ws)
    expect(payload.ai).toEqual(baseConfig.ai)
    expect(payload.tts).toEqual(baseConfig.tts)
    expect(payload.log).toEqual(baseConfig.log)
  })

  it('AI/TTS 真实配置保持不变时原样提交真实 apiKey', () => {
    const payload = buildConfigSavePayload(baseConfig)
    expect(payload.ai).toEqual(baseConfig.ai)
    expect(payload.tts).toEqual(baseConfig.tts)
  })

  it('修改 AI/TTS 非密钥字段时保留原真实 apiKey', () => {
    const ai = { ...baseConfig.ai, model: 'fake-ai-model-updated', temperature: 0 }
    const tts = { ...baseConfig.tts, voice: 'fake-voice-updated', format: 'mp3' }
    const payload = buildConfigSavePayload({ ...baseConfig, ai, tts })
    expect(payload.ai).toEqual(ai)
    expect(payload.tts).toEqual(tts)
  })

  it('清空 AI/TTS apiKey 时提交空字符串，支持清空已保存配置', () => {
    const payload = buildConfigSavePayload({
      ...baseConfig,
      ai: { ...baseConfig.ai, apiKey: '' },
      tts: { ...baseConfig.tts, apiKey: '' },
    })
    expect((payload.ai as Record<string, unknown>).apiKey).toBe('')
    expect((payload.tts as Record<string, unknown>).apiKey).toBe('')
  })

  it('AI/TTS apiKey 意外为掩码时不提交该字段，保留其余配置', () => {
    const payload = buildConfigSavePayload({
      ...baseConfig,
      ai: { ...baseConfig.ai, apiKey: MASKED_SECRET_PLACEHOLDER },
      tts: { ...baseConfig.tts, apiKey: '***' },
    })
    expect(payload.ai).toEqual({ ...baseConfig.ai, apiKey: undefined })
    expect(payload.ai).not.toHaveProperty('apiKey')
    expect(payload.tts).not.toHaveProperty('apiKey')
    expect((payload.ai as Record<string, unknown>).model).toBe('fake-ai-model')
    expect((payload.tts as Record<string, unknown>).model).toBe('fake-tts-model')
  })

  it('无 qqbot 配置时不凭空添加 qqbot 字段', () => {
    const payload = buildConfigSavePayload({ channel: { active: 'qqbot', switcherEnabled: false } })
    expect(payload).not.toHaveProperty('qqbot')
  })
})
