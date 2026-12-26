import { describe, expect, it } from 'vitest'
import {
  getThemeOptionLabel,
  normalizeThemeChoice,
  resolveActiveTheme,
  THEME_OPTIONS,
} from '@/lib/ui/theme'

describe('主题选择纯逻辑', () => {
  it('提供浅色 / 暗色 / 跟随系统三种选项', () => {
    expect(THEME_OPTIONS.map((o) => o.value)).toEqual(['light', 'dark', 'system'])
    expect(THEME_OPTIONS.map((o) => o.label)).toEqual(['浅色', '暗色', '跟随系统'])
  })

  it('normalizeThemeChoice 仅接受合法值，其余回退 system', () => {
    expect(normalizeThemeChoice('light')).toBe('light')
    expect(normalizeThemeChoice('dark')).toBe('dark')
    expect(normalizeThemeChoice('system')).toBe('system')
    expect(normalizeThemeChoice(undefined)).toBe('system')
    expect(normalizeThemeChoice(null)).toBe('system')
    expect(normalizeThemeChoice('midnight')).toBe('system')
  })

  it('getThemeOptionLabel 返回中文标签', () => {
    expect(getThemeOptionLabel('light')).toBe('浅色')
    expect(getThemeOptionLabel('dark')).toBe('暗色')
    expect(getThemeOptionLabel('system')).toBe('跟随系统')
    expect(getThemeOptionLabel(undefined)).toBe('跟随系统')
  })

  it('resolveActiveTheme：显式主题优先，system 跟随 resolvedTheme', () => {
    expect(resolveActiveTheme('light', 'dark')).toBe('light')
    expect(resolveActiveTheme('dark', 'light')).toBe('dark')
    expect(resolveActiveTheme('system', 'dark')).toBe('dark')
    expect(resolveActiveTheme('system', 'light')).toBe('light')
    expect(resolveActiveTheme(undefined, undefined)).toBe('light')
    expect(resolveActiveTheme('system', null)).toBe('light')
  })
})
