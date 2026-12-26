import { describe, expect, it } from 'vitest'
import {
  buildConfigSavePayload,
  isMaskedSecretPlaceholder,
  isSecretKeptUnchanged,
  MASKED_SECRET_PLACEHOLDER,
  resolveEffectiveChannel,
  shouldShowMaskedHint,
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

describe('isSecretKeptUnchanged / shouldShowMaskedHint', () => {
  it('空值、空白、掩码均视为保持原密钥', () => {
    expect(isSecretKeptUnchanged('')).toBe(true)
    expect(isSecretKeptUnchanged('   ')).toBe(true)
    expect(isSecretKeptUnchanged(MASKED_SECRET_PLACEHOLDER)).toBe(true)
    expect(isSecretKeptUnchanged(undefined)).toBe(true)
  })

  it('新明文密钥不算保持原值', () => {
    expect(isSecretKeptUnchanged('new-secret')).toBe(false)
  })

  it('输入框仅在值为掩码时显示脱敏提示', () => {
    expect(shouldShowMaskedHint(MASKED_SECRET_PLACEHOLDER)).toBe(true)
    expect(shouldShowMaskedHint('')).toBe(false)
    expect(shouldShowMaskedHint('new-secret')).toBe(false)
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
    qqbot: { appId: 'app-123', clientSecret: MASKED_SECRET_PLACEHOLDER },
    ws: { url: 'ws://127.0.0.1:3001', token: '***', reconnect: true },
    log: { maxEntries: 5000, persistToFile: true, logDir: 'data/logs' },
  }

  it('保持掩码时不提交 clientSecret，避免覆盖真实密钥', () => {
    const payload = buildConfigSavePayload(baseConfig)
    expect(payload.qqbot).toEqual({ appId: 'app-123' })
    expect((payload.qqbot as Record<string, unknown>).clientSecret).toBeUndefined()
  })

  it('留空 clientSecret 时同样不提交该字段', () => {
    const payload = buildConfigSavePayload({
      ...baseConfig,
      qqbot: { appId: 'app-123', clientSecret: '   ' },
    })
    expect(payload.qqbot).toEqual({ appId: 'app-123' })
  })

  it('输入新明文密钥时正常提交', () => {
    const payload = buildConfigSavePayload({
      ...baseConfig,
      qqbot: { appId: 'app-123', clientSecret: 'brand-new-secret' },
    })
    expect(payload.qqbot).toEqual({ appId: 'app-123', clientSecret: 'brand-new-secret' })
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
    expect(payload.log).toEqual(baseConfig.log)
  })

  it('无 qqbot 配置时不凭空添加 qqbot 字段', () => {
    const payload = buildConfigSavePayload({ channel: { active: 'qqbot', switcherEnabled: false } })
    expect(payload).not.toHaveProperty('qqbot')
  })
})
