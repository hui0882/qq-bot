/**
 * ConfigManager QQBot / AI / TTS 真实配置读取与更新语义单元测试（全离线）
 *
 * 通过 mock fs/chokidar/DB/调度器，确保测试绝不读写真实 data/config.json，
 * 也不初始化真实数据库或定时任务。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { PlatformConfig } from '@/types/napcat'

const fsState = vi.hoisted(() => ({
  configJson: '',
  templateJson: JSON.stringify({
    qqbot: { appId: '', clientSecret: '' },
    channel: { active: 'qqbot', switcherEnabled: false },
  }),
  reads: [] as string[],
  writes: [] as Array<{ path: string; data: string }>,
}))

vi.mock('fs', () => ({
  existsSync: vi.fn((filePath: string) => {
    const p = String(filePath)
    return p.endsWith('config.json') || p.endsWith('config.template.json')
  }),
  readFileSync: vi.fn((filePath: string) => {
    const p = String(filePath)
    fsState.reads.push(p)
    if (p.endsWith('config.template.json')) return fsState.templateJson
    if (p.endsWith('config.json')) return fsState.configJson
    throw new Error(`unexpected read: ${p}`)
  }),
  writeFileSync: vi.fn((filePath: string, data: string) => {
    const p = String(filePath)
    fsState.writes.push({ path: p, data: String(data) })
    if (p.endsWith('config.json')) fsState.configJson = String(data)
  }),
  copyFileSync: vi.fn(),
  mkdirSync: vi.fn(),
}))

vi.mock('chokidar', () => ({
  watch: vi.fn(() => ({
    on: vi.fn(),
    close: vi.fn(),
  })),
}))

vi.mock('@/lib/db/init', () => ({
  initializeDatabase: vi.fn(async () => undefined),
}))

vi.mock('@/lib/cron/engine', () => ({
  getCronEngine: vi.fn(() => ({ start: vi.fn() })),
}))

async function loadConfigModule(fakeConfig: Record<string, unknown>) {
  fsState.configJson = JSON.stringify(fakeConfig)
  vi.resetModules()
  delete (globalThis as { __configManager?: unknown }).__configManager
  return import('../config')
}

beforeEach(() => {
  vi.clearAllMocks()
  fsState.reads.length = 0
  fsState.writes.length = 0
})

describe('ConfigManager.getConfig 返回真实 QQBot 配置', () => {
  it('返回真实的 appId 与 clientSecret（不再脱敏），修改返回值不污染内部配置', async () => {
    const mod = await loadConfigModule({
      channel: { active: 'qqbot', switcherEnabled: false },
      qqbot: { appId: 'fake-app-id', clientSecret: 'fake-client-secret' },
    })

    const current = mod.configManager.getConfig()

    expect(mod.MASKED_SECRET).toBe('••••••••')
    expect(current.qqbot).toEqual({
      appId: 'fake-app-id',
      clientSecret: 'fake-client-secret',
    })
    expect(current.qqbot.clientSecret).not.toBe(mod.MASKED_SECRET)

    // 调用方修改返回的 qqbot 副本不应污染内部真实配置
    current.qqbot.clientSecret = 'tampered'
    expect(mod.configManager.getConfig().qqbot.clientSecret).toBe('fake-client-secret')
    mod.configManager.destroy()
  })

  it('clientSecret 为空时返回空字符串，其他敏感字段保持原有真实返回值', async () => {
    const mod = await loadConfigModule({
      qqbot: { appId: 'fake-app-id', clientSecret: '' },
      ws: { token: 'fake-ws-token' },
      auth: { token: 'fake-auth-token' },
    })

    const config = mod.configManager.getConfig()

    expect(config.qqbot).toEqual({ appId: 'fake-app-id', clientSecret: '' })
    expect(config.ws.token).toBe('fake-ws-token')
    expect(config.auth.token).toBe('fake-auth-token')
    mod.configManager.destroy()
  })

  it('返回 ai 与 tts 的完整真实配置（apiKey 不掩码），并隔离返回副本', async () => {
    const aiConfig = {
      enabled: true,
      baseUrl: 'https://ai.example.test/v1',
      apiKey: 'fake-ai-api-key',
      model: 'fake-ai-model',
      maxTokens: 4096,
      temperature: 0.3,
      maxContextRounds: 12,
      defaultReplyType: 'voice' as const,
      debugContext: true,
      fileReplyEnabled: false,
      systemPrompt: 'fake system prompt',
    }
    const ttsConfig = {
      enabled: true,
      apiUrl: 'https://tts.example.test/v1/chat/completions',
      apiKey: 'fake-tts-api-key',
      model: 'fake-tts-model',
      voice: 'fake-voice',
      style: 'fake-style',
      format: 'mp3' as const,
    }
    const mod = await loadConfigModule({ ai: aiConfig, tts: ttsConfig })

    const current = mod.configManager.getConfig()

    expect(current.ai).toEqual(aiConfig)
    expect(current.tts).toEqual(ttsConfig)
    expect(current.ai.apiKey).toBe('fake-ai-api-key')
    expect(current.tts.apiKey).toBe('fake-tts-api-key')
    expect(current.ai.apiKey).not.toBe(mod.MASKED_SECRET)
    expect(current.tts.apiKey).not.toBe(mod.MASKED_SECRET)

    current.ai.apiKey = 'tampered-ai-key'
    current.tts.apiKey = 'tampered-tts-key'
    expect(mod.configManager.getConfig().ai.apiKey).toBe('fake-ai-api-key')
    expect(mod.configManager.getConfig().tts.apiKey).toBe('fake-tts-api-key')
    mod.configManager.destroy()
  })

  it('isMaskedSecretValue 识别历史 *** 与圆点掩码，不误判明文/空值', async () => {
    const mod = await loadConfigModule({})

    expect(mod.isMaskedSecretValue('***')).toBe(true)
    expect(mod.isMaskedSecretValue('••••••••')).toBe(true)
    expect(mod.isMaskedSecretValue('plain-secret')).toBe(false)
    expect(mod.isMaskedSecretValue('')).toBe(false)
    expect(mod.isMaskedSecretValue(undefined)).toBe(false)
    mod.configManager.destroy()
  })
})

describe('ConfigManager.updateConfig 对 qqbot.clientSecret 的保留与更新', () => {
  it('仅更新 appId 时保留原 clientSecret；提交新明文时更新；空字符串时清空', async () => {
    const mod = await loadConfigModule({
      channel: { active: 'qqbot', switcherEnabled: false },
      qqbot: { appId: 'fake-app-id', clientSecret: 'fake-client-secret' },
    })

    mod.configManager.updateConfig({
      qqbot: { appId: 'fake-app-id-updated' },
    } as Partial<PlatformConfig>)
    expect(mod.configManager.getConfig().qqbot).toEqual({
      appId: 'fake-app-id-updated',
      clientSecret: 'fake-client-secret',
    })

    mod.configManager.updateConfig({
      qqbot: { clientSecret: 'new-fake-client-secret' },
    } as Partial<PlatformConfig>)
    expect(mod.configManager.getConfig().qqbot.clientSecret).toBe('new-fake-client-secret')

    mod.configManager.updateConfig({
      qqbot: { clientSecret: '' },
    } as Partial<PlatformConfig>)
    expect(mod.configManager.getConfig().qqbot.clientSecret).toBe('')

    expect(fsState.writes.length).toBe(3)
    expect(fsState.writes.every((w) => w.path.endsWith('data/config.json'))).toBe(true)
    expect(fsState.writes[2].data).toContain('"clientSecret": ""')
    mod.configManager.destroy()
  })
})

describe('ConfigManager.updateConfig 对 ai/tts 的保留、更新与清空', () => {
  it('修改其他字段保留原 apiKey；提交新明文时更新；空字符串时清空并落盘', async () => {
    const mod = await loadConfigModule({
      ai: {
        enabled: true,
        baseUrl: 'https://ai.example.test/v1',
        apiKey: 'fake-ai-api-key',
        model: 'fake-ai-model',
        maxTokens: 4096,
        temperature: 0,
        maxContextRounds: 12,
        defaultReplyType: 'text',
        debugContext: false,
        fileReplyEnabled: false,
        systemPrompt: 'fake system prompt',
      },
      tts: {
        enabled: true,
        apiUrl: 'https://tts.example.test/v1',
        apiKey: 'fake-tts-api-key',
        model: 'fake-tts-model',
        voice: 'fake-voice',
        style: 'fake-style',
        format: 'wav',
      },
    })

    mod.configManager.updateConfig({
      ai: { model: 'fake-ai-model-updated', temperature: 0 },
      tts: { voice: 'fake-voice-updated' },
    } as Partial<PlatformConfig>)
    expect(mod.configManager.getConfig().ai.apiKey).toBe('fake-ai-api-key')
    expect(mod.configManager.getConfig().tts.apiKey).toBe('fake-tts-api-key')
    expect(mod.configManager.getConfig().ai.model).toBe('fake-ai-model-updated')
    expect(mod.configManager.getConfig().ai.temperature).toBe(0)
    expect(mod.configManager.getConfig().tts.voice).toBe('fake-voice-updated')

    mod.configManager.updateConfig({
      ai: { apiKey: 'new-fake-ai-key' },
      tts: { apiKey: 'new-fake-tts-key' },
    } as Partial<PlatformConfig>)
    expect(mod.configManager.getConfig().ai.apiKey).toBe('new-fake-ai-key')
    expect(mod.configManager.getConfig().tts.apiKey).toBe('new-fake-tts-key')

    mod.configManager.updateConfig({
      ai: { apiKey: '' },
      tts: { apiKey: '' },
    } as Partial<PlatformConfig>)
    expect(mod.configManager.getConfig().ai.apiKey).toBe('')
    expect(mod.configManager.getConfig().tts.apiKey).toBe('')

    expect(fsState.writes.length).toBe(3)
    const persisted = JSON.parse(fsState.writes[2].data)
    expect(persisted.ai.apiKey).toBe('')
    expect(persisted.tts.apiKey).toBe('')
    expect(persisted.ai.model).toBe('fake-ai-model-updated')
    expect(persisted.tts.voice).toBe('fake-voice-updated')
    mod.configManager.destroy()
  })
})
