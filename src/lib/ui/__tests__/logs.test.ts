import { describe, expect, it } from 'vitest'
import {
  countLogLevels,
  filterLogEntries,
  formatLogClock,
  formatLogData,
  formatLogDateTime,
  getLogLevelMeta,
  matchesLogSearch,
  type LogLike,
} from '@/lib/ui/logs'

const entries: LogLike[] = [
  { id: '1', timestamp: 1000, type: 'request', action: 'get_login_info', data: { status: 'ok' }, status: 'success' },
  { id: '2', timestamp: 2000, type: 'event', action: 'message.private', data: { text: '你好 HeroUI' } },
  { id: '3', timestamp: 3000, type: 'system', action: 'ChannelManager', data: { message: '已切换到 QQ 官方机器人' } },
  { id: '4', timestamp: 4000, type: 'ai', action: 'chat', data: { model: 'gpt-4o', error: 'TIMEOUT' } },
  { id: '5', timestamp: 5000, type: 'tool', action: 'weather', data: { city: '上海' } },
]

describe('filterLogEntries / matchesLogSearch', () => {
  it('不传条件时返回全部日志', () => {
    expect(filterLogEntries(entries)).toHaveLength(5)
  })

  it('按日志级别过滤', () => {
    expect(filterLogEntries(entries, { type: 'ai' }).map((e) => e.id)).toEqual(['4'])
    expect(filterLogEntries(entries, { type: 'tool' }).map((e) => e.id)).toEqual(['5'])
  })

  it('搜索不区分大小写，匹配 action / status / data JSON', () => {
    expect(filterLogEntries(entries, { search: 'GET_LOGIN' }).map((e) => e.id)).toEqual(['1'])
    expect(filterLogEntries(entries, { search: 'timeout' }).map((e) => e.id)).toEqual(['4'])
    expect(filterLogEntries(entries, { search: 'heROUI' }).map((e) => e.id)).toEqual(['2'])
    expect(filterLogEntries(entries, { search: '上海' }).map((e) => e.id)).toEqual(['5'])
  })

  it('级别与搜索同时生效', () => {
    expect(filterLogEntries(entries, { type: 'system', search: '官方' }).map((e) => e.id)).toEqual(['3'])
    expect(filterLogEntries(entries, { type: 'system', search: 'timeout' })).toEqual([])
  })

  it('空白搜索词视为不过滤', () => {
    expect(matchesLogSearch(entries[0], '   ')).toBe(true)
  })
})

describe('countLogLevels / getLogLevelMeta', () => {
  it('统计各类型数量', () => {
    expect(countLogLevels(entries)).toEqual({ request: 1, event: 1, system: 1, ai: 1, tool: 1 })
  })

  it('已知类型返回中文标签，未知类型回退原值', () => {
    expect(getLogLevelMeta('request').label).toBe('请求')
    expect(getLogLevelMeta('tool').label).toBe('工具')
    expect(getLogLevelMeta('custom').label).toBe('custom')
    expect(getLogLevelMeta(undefined).label).toBe('未知')
  })
})

describe('日志格式化', () => {
  it('formatLogData 美化 JSON，字符串原样返回，空值返回空串', () => {
    expect(formatLogData({ a: 1 })).toBe('{\n  "a": 1\n}')
    expect(formatLogData('plain text')).toBe('plain text')
    expect(formatLogData(null)).toBe('')
    expect(formatLogData(undefined)).toBe('')
  })

  it('formatLogClock 使用本地时区 HH:mm:ss', () => {
    const ts = new Date(2026, 0, 2, 3, 4, 5).getTime()
    expect(formatLogClock(ts)).toBe('03:04:05')
    expect(formatLogClock(0)).toBe('--:--:--')
    expect(formatLogClock(Number.NaN)).toBe('--:--:--')
  })

  it('formatLogDateTime 输出完整本地时间', () => {
    const ts = new Date(2026, 11, 26, 16, 7, 8).getTime()
    expect(formatLogDateTime(ts)).toBe('2026-12-26 16:07:08')
    expect(formatLogDateTime(0)).toBe('-')
  })
})
