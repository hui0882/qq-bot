import { describe, expect, it } from 'vitest'
import { DEFAULT_POST_LOGIN_PATH, normalizePostLoginPath } from '../redirect'

describe('normalizePostLoginPath', () => {
  it('空值与根路径回退到 /dashboard', () => {
    expect(normalizePostLoginPath(null)).toBe(DEFAULT_POST_LOGIN_PATH)
    expect(normalizePostLoginPath(undefined)).toBe(DEFAULT_POST_LOGIN_PATH)
    expect(normalizePostLoginPath('')).toBe(DEFAULT_POST_LOGIN_PATH)
    expect(normalizePostLoginPath('   ')).toBe(DEFAULT_POST_LOGIN_PATH)
    expect(normalizePostLoginPath('/')).toBe(DEFAULT_POST_LOGIN_PATH)
    expect(normalizePostLoginPath('/?from=legacy')).toBe(DEFAULT_POST_LOGIN_PATH)
  })

  it('保留合法的站内相对路径、查询参数与 hash', () => {
    expect(normalizePostLoginPath('/cron')).toBe('/cron')
    expect(normalizePostLoginPath('/logs?type=ai&page=2#latest')).toBe('/logs?type=ai&page=2#latest')
    expect(normalizePostLoginPath('  /settings  ')).toBe('/settings')
  })

  it.each([
    'https://evil.example/phish',
    'http://evil.example',
    '//evil.example/phish',
    '///evil.example/phish',
    '\\\\evil.example\\phish',
    '/\\evil.example/phish',
    '/..//evil.example',
    '/%2e%2e//evil.example',
    '/.//evil.example',
    'javascript:alert(1)',
    'data:text/html,hello',
    'cron',
    '/cron\nLocation: https://evil.example',
  ])('拒绝外部或歧义跳转目标: %s', (target) => {
    expect(normalizePostLoginPath(target)).toBe(DEFAULT_POST_LOGIN_PATH)
  })
})
