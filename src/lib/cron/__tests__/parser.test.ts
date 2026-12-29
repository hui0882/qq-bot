/**
 * 定时任务解析器单元测试
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  parseSchedule,
  parseAtFormat,
  parseEveryFormat,
  isValidCron,
  calculateNextRun,
  getZonedDateParts,
  cronToReadable,
  applyTimeShift,
  parseTimeShiftSeconds,
} from '../parser'
import type { CronTask } from '../types'

describe('parseSchedule', () => {
  it('应该解析 at 格式', () => {
    const result = parseSchedule('at 15:30')
    expect(result.type).toBe('at')
    expect(result.at).toBeDefined()
    expect(result.at!).toBeGreaterThan(0)
  })

  it('应该解析 every 格式', () => {
    const result = parseSchedule('every 5m')
    expect(result.type).toBe('every')
    expect(result.interval).toBe(300)
  })

  it('应该解析 cron 格式', () => {
    const result = parseSchedule('0 9 * * *')
    expect(result.type).toBe('cron')
    expect(result.cron).toBe('0 9 * * *')
  })

  it('应该抛出错误对于无效输入', () => {
    expect(() => parseSchedule('')).toThrow('调度规则不能为空')
    expect(() => parseSchedule('invalid')).toThrow('无法识别的调度规则')
  })
})

describe('parseAtFormat', () => {
  it('应该解析 HH:MM 格式', () => {
    const result = parseAtFormat('15:30')
    expect(result.type).toBe('at')
    expect(result.at).toBeDefined()
    expect(result.at!).toBeGreaterThan(0)
  })

  it('应该解析 ISO 格式', () => {
    const now = Date.parse('2026-07-03T10:00:00Z')
    const result = parseAtFormat('2026-07-04T09:00:00', { now, timezone: 'Asia/Shanghai' })
    expect(result.type).toBe('at')
    expect(result.at).toBe(Date.parse('2026-07-04T09:00:00+08:00') / 1000)
  })

  it('应该抛出错误对于无效格式', () => {
    expect(() => parseAtFormat('')).toThrow('once 格式需要指定时间')
    expect(() => parseAtFormat('25:00')).toThrow('无效的时间')
    expect(() => parseAtFormat('12:60')).toThrow('无效的时间')
  })

  it('对于已过时间应该自动调整到明天', () => {
    const now = new Date()
    const pastHour = now.getHours() - 1
    const timeStr = `${pastHour}:${String(now.getMinutes()).padStart(2, '0')}`

    const result = parseAtFormat(timeStr)
    const targetDate = new Date(result.at! * 1000)

    // 应该是明天
    expect(targetDate.getDate()).toBe(now.getDate() + 1)
  })
})

describe('parseEveryFormat', () => {
  it('应该解析分钟', () => {
    const result = parseEveryFormat('5m')
    expect(result.type).toBe('every')
    expect(result.interval).toBe(300)
  })

  it('应该解析小时', () => {
    const result = parseEveryFormat('2h')
    expect(result.type).toBe('every')
    expect(result.interval).toBe(7200)
  })

  it('应该解析天', () => {
    const result = parseEveryFormat('1d')
    expect(result.type).toBe('every')
    expect(result.interval).toBe(86400)
  })

  it('应该抛出错误对于无效格式', () => {
    expect(() => parseEveryFormat('')).toThrow('every 格式需要指定间隔')
    expect(() => parseEveryFormat('5x')).toThrow('无效的 every 间隔格式')
    expect(() => parseEveryFormat('0m')).toThrow('间隔值必须大于 0')
  })
})

describe('isValidCron', () => {
  it('应该验证有效的 cron 表达式', () => {
    expect(isValidCron('0 9 * * *')).toBe(true)
    expect(isValidCron('*/15 * * * *')).toBe(true)
    expect(isValidCron('0 9 * * 1-5')).toBe(true)
    expect(isValidCron('0 0 1 * *')).toBe(true)
  })

  it('应该拒绝无效的 cron 表达式', () => {
    expect(isValidCron('')).toBe(false)
    expect(isValidCron('invalid')).toBe(false)
    expect(isValidCron('0 9 * *')).toBe(false) // 只有 4 位
    expect(isValidCron('0 9 * * * *')).toBe(false) // 6 位
  })
})

describe('calculateNextRun', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-03T10:00:00'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('应该计算 at 类型的下次执行时间', () => {
    const task: CronTask = {
      id: 'test',
      userId: 'user',
      name: 'Test',
      scheduleRaw: 'at 15:30',
      scheduleType: 'at',
      scheduleAt: Math.floor(new Date('2026-07-03T15:30:00').getTime() / 1000),
      prompt: 'test',
      outputFormat: 'text',
      enabled: true,
      runCount: 0,
      silent: false,
      retryCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }

    const nextRun = calculateNextRun(task)
    const nextRunDate = new Date(nextRun * 1000)

    expect(nextRunDate.getHours()).toBe(15)
    expect(nextRunDate.getMinutes()).toBe(30)
  })

  it('应该计算 every 类型的下次执行时间', () => {
    const task: CronTask = {
      id: 'test',
      userId: 'user',
      name: 'Test',
      scheduleRaw: 'every 5m',
      scheduleType: 'every',
      scheduleInterval: 300,
      prompt: 'test',
      outputFormat: 'text',
      enabled: true,
      runCount: 0,
      silent: false,
      retryCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }

    const nextRun = calculateNextRun(task)
    const now = Math.floor(Date.now() / 1000)

    // 应该在 5 分钟内
    expect(nextRun).toBeGreaterThan(now)
    expect(nextRun).toBeLessThanOrEqual(now + 300)
  })

  it('应该计算 cron 类型的下次执行时间', () => {
    const task: CronTask = {
      id: 'test',
      userId: 'user',
      name: 'Test',
      scheduleRaw: '0 9 * * *',
      scheduleType: 'cron',
      scheduleCron: '0 9 * * *',
      prompt: 'test',
      outputFormat: 'text',
      enabled: true,
      runCount: 0,
      silent: false,
      retryCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }

    const nextRun = calculateNextRun(task)
    const nextRunDate = new Date(nextRun * 1000)
    const nextRunParts = getZonedDateParts(nextRunDate, 'Asia/Shanghai')

    // 应该是 Asia/Shanghai 时区今天或明天的 9:00
    expect(nextRunParts.hour).toBe(9)
    expect(nextRunParts.minute).toBe(0)
  })
})

describe('cronToReadable', () => {
  it('应该转换每天定时任务', () => {
    expect(cronToReadable('0 9 * * *')).toBe('每天 09:00')
    expect(cronToReadable('0 18 * * *')).toBe('每天 18:00')
  })

  it('应该转换每周定时任务', () => {
    expect(cronToReadable('0 9 * * 1')).toBe('每周一 09:00')
    expect(cronToReadable('0 9 * * 5')).toBe('每周五 09:00')
  })

  it('应该转换每小时任务', () => {
    expect(cronToReadable('0 */1 * * *')).toBe('每 1 小时')
  })

  it('应该转换每 N 分钟任务', () => {
    expect(cronToReadable('*/15 * * * *')).toBe('每 15 分钟')
  })
})

// ---------------------------------------------------------------------------
// applyTimeShift —— 批量时间平移支撑（Spec 第 8 章 TC-SHIFT-001 ~ 007）
// ---------------------------------------------------------------------------

describe('parseTimeShiftSeconds', () => {
  it('TC-SHIFT-007: 非法格式 "+abc" 解析为 null', () => {
    expect(parseTimeShiftSeconds('+abc')).toBeNull()
  })

  it('TC-SHIFT-007: 非法格式 "30m"（缺少符号）解析为 null', () => {
    expect(parseTimeShiftSeconds('30m')).toBeNull()
  })

  it('TC-SHIFT-007: 非法格式 "+1x"（非法单位）解析为 null', () => {
    expect(parseTimeShiftSeconds('+1x')).toBeNull()
  })

  it('合法格式换算为秒（m=60 / h=3600 / d=86400，负号取反）', () => {
    expect(parseTimeShiftSeconds('+30m')).toBe(1800)
    expect(parseTimeShiftSeconds('-1h')).toBe(-3600)
    expect(parseTimeShiftSeconds('+1d')).toBe(86400)
  })
})

describe('applyTimeShift', () => {
  describe('oneTime（at）平移', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-09-05T12:00:00'))
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('TC-SHIFT-001: oneTime +30m 目标时刻后移 30 分钟', () => {
      const at = Math.floor(new Date('2026-09-05T14:00:00').getTime() / 1000)
      const result = applyTimeShift({ scheduleType: 'at', scheduleAt: at }, 1800)

      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.scheduleAt).toBe(at + 1800)
        expect(result.scheduleCron).toBeUndefined()
      }
    })

    it('TC-SHIFT-005: oneTime 平移后仍未来 → 正常生效', () => {
      const at = Math.floor(new Date('2026-09-05T12:10:00').getTime() / 1000)
      const result = applyTimeShift({ scheduleType: 'at', scheduleAt: at }, -300)

      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.scheduleAt).toBe(at - 300)
      }
    })

    it('TC-SHIFT-006: oneTime 平移到过去 → 该条失败并说明', () => {
      const at = Math.floor(new Date('2026-09-05T12:05:00').getTime() / 1000)
      const result = applyTimeShift({ scheduleType: 'at', scheduleAt: at }, -3600)

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.reason).toContain('平移后时间已过')
      }
    })
  })

  describe('cron 平移', () => {
    it('TC-SHIFT-002: cron -30m 日内时分前移', () => {
      const result = applyTimeShift(
        { scheduleType: 'cron', scheduleCron: '0 10 * * *' },
        -1800,
      )

      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.scheduleCron).toBe('30 9 * * *')
        expect(result.scheduleAt).toBeUndefined()
      }
    })

    it('TC-SHIFT-003: cron 00:10 前移 -30m → 回绕至前一日 23:40（日内回绕）', () => {
      const result = applyTimeShift(
        { scheduleType: 'cron', scheduleCron: '10 0 * * *' },
        -1800,
      )

      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.scheduleCron).toBe('40 23 * * *')
      }
    })

    it('TC-SHIFT-003: cron `0 10 * * *` -30m → `30 9 * * *`（计划文档用例）', () => {
      const result = applyTimeShift(
        { scheduleType: 'cron', scheduleCron: '0 10 * * *' },
        -1800,
      )

      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.scheduleCron).toBe('30 9 * * *')
      }
    })

    it('TC-SHIFT-004: cron 23:45 +30m → 回绕至 00:15（mod 1440 跨日回绕）', () => {
      const result = applyTimeShift(
        { scheduleType: 'cron', scheduleCron: '45 23 * * *' },
        1800,
      )

      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.scheduleCron).toBe('15 0 * * *')
      }
    })

    it('TC-SHIFT-004: cron 平移后 dom/month/dow 字段保持不变', () => {
      const result = applyTimeShift(
        { scheduleType: 'cron', scheduleCron: '0 9 * * 1-5' },
        -3600,
      )

      expect(result.ok).toBe(true)
      if (result.ok) {
        // 9:00 - 1h → 8:00，dom/month/dow 不动
        expect(result.scheduleCron).toBe('0 8 * * 1-5')
      }
    })

    it('TC-SHIFT-007: cron 时/分含 */N → cron 表达式过复杂，无法平移', () => {
      const result = applyTimeShift(
        { scheduleType: 'cron', scheduleCron: '*/5 * * * *' },
        1800,
      )

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.reason).toContain('过复杂')
      }
    })

    it('TC-SHIFT-007: cron 时/分含 * 或范围 → 无法平移', () => {
      const star = applyTimeShift({ scheduleType: 'cron', scheduleCron: '30 * * * *' }, 1800)
      expect(star.ok).toBe(false)

      const range = applyTimeShift({ scheduleType: 'cron', scheduleCron: '0 9-18 * * *' }, 1800)
      expect(range.ok).toBe(false)
      if (!range.ok) {
        expect(range.reason).toContain('过复杂')
      }
    })
  })

  describe('输入异常', () => {
    it('TC-SHIFT-007: interval（every）任务平移 → 失败并说明不适用', () => {
      const result = applyTimeShift({ scheduleType: 'every' }, 1800)

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.reason).toContain('间隔任务不支持时间平移')
      }
    })

    it('TC-SHIFT-007: 非法平移量（NaN，对应 "+abc" 解析失败）→ 失败', () => {
      const result = applyTimeShift({ scheduleType: 'cron', scheduleCron: '0 10 * * *' }, NaN)

      expect(result.ok).toBe(false)
    })
  })
})

// ---------------------------------------------------------------------------
// Spec 第 8 章矩阵核对（TC-PARSER-001 ~ 010）
// ---------------------------------------------------------------------------

describe('parseSchedule - 矩阵核对（TC-PARSER）', () => {
  it('TC-PARSER-001: "at 2026-09-06T08:00" 按 Asia/Shanghai 解析为 at 且时间戳正确', () => {
    const now = Date.parse('2026-09-05T00:00:00Z')
    const result = parseSchedule('at 2026-09-06T08:00', { now, timezone: 'Asia/Shanghai' })

    expect(result.type).toBe('at')
    expect(result.timezone).toBe('Asia/Shanghai')
    expect(result.at).toBe(Date.parse('2026-09-06T08:00:00+08:00') / 1000)
  })

  it('TC-PARSER-002: "at 08:00"（未来）解析为 at，落在今日该时刻', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-05T00:00:00+08:00'))
    try {
      const result = parseSchedule('at 08:00')

      expect(result.type).toBe('at')
      expect(result.at).toBe(Date.parse('2026-09-05T08:00:00+08:00') / 1000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('TC-PARSER-003: every 5m / 2h / 1d 秒数换算正确（300/7200/86400）', () => {
    expect(parseSchedule('every 5m')).toMatchObject({ type: 'every', interval: 300 })
    expect(parseSchedule('every 2h')).toMatchObject({ type: 'every', interval: 7200 })
    expect(parseSchedule('every 1d')).toMatchObject({ type: 'every', interval: 86400 })
  })

  it('TC-PARSER-004: 合法 cron "0 8 * * 1-5" 解析为 cron 且表达式原样保留', () => {
    const result = parseSchedule('0 8 * * 1-5')

    expect(result.type).toBe('cron')
    expect(result.cron).toBe('0 8 * * 1-5')
  })

  it('TC-PARSER-005: "at 08:00" 当前已 09:00 → 自动调整为明天 08:00', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-05T09:00:00+08:00'))
    try {
      const result = parseSchedule('at 08:00')

      expect(result.type).toBe('at')
      expect(result.at).toBe(Date.parse('2026-09-06T08:00:00+08:00') / 1000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('TC-PARSER-006: "every 1m" 最小间隔通过解析（60 秒）', () => {
    const result = parseSchedule('every 1m')

    expect(result.type).toBe('every')
    expect(result.interval).toBe(60)
  })

  it('TC-PARSER-007: cron dow=7 视为周日（下次触发落在周日 08:00）', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-02T12:00:00+08:00'))
    try {
      const task: CronTask = {
        id: 'dow7',
        userId: 'user',
        name: '周日任务',
        scheduleRaw: '0 8 * * 7',
        scheduleType: 'cron',
        scheduleCron: '0 8 * * 7',
        prompt: 'test',
        outputFormat: 'text',
        enabled: true,
        runCount: 0,
        silent: false,
        retryCount: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }

      const nextRunMs = calculateNextRun(task) * 1000

      expect(nextRunMs).toBe(Date.parse('2026-09-06T08:00:00+08:00'))
      expect(getZonedDateParts(nextRunMs, 'Asia/Shanghai')).toMatchObject({ weekday: 0, hour: 8, minute: 0 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('TC-PARSER-008: 空字符串报错且信息明确（调度规则不能为空）', () => {
    expect(() => parseSchedule('   ')).toThrow('调度规则不能为空')
  })

  it('TC-PARSER-009: "every 0m" 报错（间隔值必须大于 0）', () => {
    expect(() => parseSchedule('every 0m')).toThrow('间隔值必须大于 0')
  })

  it('TC-PARSER-010: cron 6 字段 / 非法字段报错且信息明确', () => {
    // 6 字段：不是合法 5 位 cron，也不是 at/every → 明确报错
    expect(() => parseSchedule('0 9 * * * *')).toThrow('无法识别的调度规则')
    // 4 字段同样报错
    expect(() => parseSchedule('0 9 * *')).toThrow('无法识别的调度规则')
    // 非法字段值（月份 13）被 node-cron 拒绝 → 明确报错
    expect(() => parseSchedule('0 9 * 13 *')).toThrow('无法识别的调度规则')
    // 错误信息包含支持的格式提示
    expect(() => parseSchedule('0 9 * * * *')).toThrow(/at <时间>.*every <N\(m\|h\|d\)>.*5 位 cron/)
  })
})
