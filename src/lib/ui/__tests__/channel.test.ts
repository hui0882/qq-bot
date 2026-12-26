import { describe, expect, it } from 'vitest'
import {
  getChannelLabel,
  getChannelTone,
  getQqbotStatusView,
  isContactsNavVisible,
  isLegacyNapcatState,
} from '@/lib/ui/channel'

describe('isContactsNavVisible', () => {
  it('通道状态未加载时默认显示（兼容旧行为，避免首屏闪烁）', () => {
    expect(isContactsNavVisible(null)).toBe(true)
    expect(isContactsNavVisible(undefined)).toBe(true)
  })

  it('switcherEnabled=false 时隐藏联系人导航', () => {
    expect(isContactsNavVisible({ switcherEnabled: false })).toBe(false)
  })

  it('switcherEnabled=true 时显示联系人导航', () => {
    expect(isContactsNavVisible({ switcherEnabled: true })).toBe(true)
  })
})

describe('getQqbotStatusView', () => {
  it.each([
    ['connected', '已连接', 'success'],
    ['connecting', '连接中', 'warning'],
    ['disconnected', '未连接', 'default'],
    ['error', '连接异常', 'danger'],
  ] as const)('将 %s 映射为 %s / %s', (status, label, tone) => {
    const view = getQqbotStatusView(status)
    expect(view.label).toBe(label)
    expect(view.tone).toBe(tone)
    expect(view.description.length).toBeGreaterThan(0)
  })

  it('未知状态保留原值并回退 default 色调', () => {
    expect(getQqbotStatusView('handshaking')).toMatchObject({ label: 'handshaking', tone: 'default' })
  })

  it('空状态返回未知占位', () => {
    expect(getQqbotStatusView('')).toMatchObject({ label: '未知', tone: 'default' })
    expect(getQqbotStatusView(undefined)).toMatchObject({ label: '未知', tone: 'default' })
  })
})

describe('通道展示辅助', () => {
  it('通道名称映射', () => {
    expect(getChannelLabel('qqbot')).toBe('QQ 官方机器人')
    expect(getChannelLabel('napcat')).toBe('NapCat')
    expect(getChannelLabel('other')).toBe('未知通道')
    expect(getChannelLabel(undefined)).toBe('未知通道')
  })

  it('通道色调映射', () => {
    expect(getChannelTone('qqbot')).toBe('success')
    expect(getChannelTone('napcat')).toBe('warning')
    expect(getChannelTone(null)).toBe('default')
  })

  it('仅 active=napcat 时判定为旧 NapCat 面板', () => {
    expect(isLegacyNapcatState({ active: 'napcat' })).toBe(true)
    expect(isLegacyNapcatState({ active: 'qqbot' })).toBe(false)
    expect(isLegacyNapcatState(null)).toBe(false)
  })
})
