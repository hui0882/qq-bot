/**
 * ConfigManager 密钥脱敏与更新语义单元测试（全离线）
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

describe('ConfigManager.getMaskedConfig', () => {
  it('qqbot.clientSecret 非空时返回脱敏占位符，getConfig 仍保留真实值', async () => {
    const mod = await loadConfigModule({
      channel: { active: 'qqbot', switcherEnabled: false },
      qqbot: { appId: 'fake-app-id', clientSecret: 'fake-client-secret' },
    })

    const masked = mod.configManager.getMaskedConfig()

    expect(mod.MASKED_SECRET).toBe('••••••••')
    expect(masked.qqbot.clientSecret).toBe('••••••••')
    expect(masked.qqbot.clientSecret).not.toBe('fake-client-secret')
    expect(masked.qqbot.appId).toBe('fake-app-id')
    expect(JSON.stringify(masked)).not.toContain('fake-client-secret')

    // 脱敏返回值不应污染内部真实配置
    expect(mod.configManager.getConfig().qqbot.clientSecret).toBe('fake-client-secret')
    masked.qqbot.clientSecret = 'tampered'
    expect(mod.configManager.getConfig().qqbot.clientSecret).toBe('fake-client-secret')
    mod.configManager.destroy()
  })

  it('clientSecret 为空或纯空白时保持空字符串，不显示掩码', async () => {
    const mod = await loadConfigModule({
      qqbot: { appId: 'fake-app-id', clientSecret: '   ' },
    })

    expect(mod.configManager.getMaskedConfig().qqbot.clientSecret).toBe('')
    mod.configManager.destroy()
  })

  it('isMaskedSecretValue 识别历史 *** 与当前圆点掩码，不误判明文/空值', async () => {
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
    expect(mod.configManager.getMaskedConfig().qqbot.clientSecret).toBe('')

    expect(fsState.writes.length).toBe(3)
    expect(fsState.writes.every((w) => w.path.endsWith('data/config.json'))).toBe(true)
    mod.configManager.destroy()
  })
})
