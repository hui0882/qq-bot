/**
 * 定时任务 v2 - 严格 schedule_config 构建器（轻量无引擎依赖，供 tools 与 API 共用）
 */

import { DEFAULT_TIMEZONE } from './types'
import {
  parseSchedule,
  parseAtFormat,
  isValidCron,
  normalizeTimezone,
  CronValidationError,
} from './parser'

export interface BuildScheduleResult {
  schedule: string
  endTime?: number
  trigger: 'once' | 'recurring'
}

/**
 * 严格根据 AI 调度配置构建调度串（create / update / batch 共用）。
 * 缺少必填字段直接抛 CronValidationError，绝不静默退化 to `at 08:00`。
 */
export function buildScheduleFromConfig(
  scheduleType: string,
  scheduleConfig: Record<string, any>,
  opts: { timezone?: string; now?: number } = {},
): BuildScheduleResult {
  const type = typeof scheduleType === 'string' ? scheduleType.trim() : ''
  if (!type) {
    throw new CronValidationError('MISSING_FIELD', '缺少任务类型 schedule_type', 'schedule_type')
  }
  if (!scheduleConfig || typeof scheduleConfig !== 'object' || Array.isArray(scheduleConfig)) {
    throw new CronValidationError('MISSING_FIELD', '缺少调度配置 schedule_config', 'schedule_config')
  }
  const timezone = normalizeTimezone(opts.timezone ?? scheduleConfig.timezone ?? DEFAULT_TIMEZONE)
  const now = opts.now ?? Date.now()

  if (type === 'oneTime' || type === 'once' || type === 'at') {
    const raw = scheduleConfig.at ?? scheduleConfig.in ?? scheduleConfig.relative
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new CronValidationError(
        'MISSING_FIELD',
        '单次任务缺少必填字段 schedule_config.at（支持明确日期时间或 "in 5m" 相对时间）',
        'schedule_config.at',
      )
    }
    const value = raw.trim()
    const schedule = /^in\s+/i.test(value) ? value : `at ${value}`
    // 立即验证契约，避免构建出非法字符串后才落库
    parseSchedule(schedule, { now, timezone })
    return { schedule, trigger: 'once' }
  }

  if (type === 'interval' || (type === 'recurring' && scheduleConfig.interval_value !== undefined)) {
    const rawValue = scheduleConfig.interval_value
    const unit = typeof scheduleConfig.interval_unit === 'string'
      ? scheduleConfig.interval_unit.trim().toLowerCase()
      : ''
    if (rawValue === undefined || rawValue === null || rawValue === '') {
      throw new CronValidationError(
        'MISSING_FIELD',
        '间隔任务缺少必填字段 schedule_config.interval_value',
        'schedule_config.interval_value',
      )
    }
    if (!['m', 'h', 'd'].includes(unit)) {
      throw new CronValidationError(
        'MISSING_FIELD',
        '间隔任务缺少有效 schedule_config.interval_unit（m/h/d）',
        'schedule_config.interval_unit',
      )
    }
    const intervalValue = Number(rawValue)
    if (!Number.isFinite(intervalValue) || !Number.isInteger(intervalValue) || intervalValue <= 0) {
      throw new CronValidationError(
        'INVALID_INTERVAL',
        'interval_value 必须为正整数',
        'schedule_config.interval_value',
      )
    }
    const schedule = `every ${intervalValue}${unit}`
    parseSchedule(schedule, { now, timezone })

    let endTime: number | undefined
    if (scheduleConfig.end_time !== undefined && scheduleConfig.end_time !== null && scheduleConfig.end_time !== '') {
      if (typeof scheduleConfig.end_time !== 'string') {
        throw new CronValidationError('INVALID_TIME', 'end_time 必须是时间字符串', 'schedule_config.end_time')
      }
      const parsedEnd = parseAtFormat(scheduleConfig.end_time.trim(), { now, timezone })
      endTime = parsedEnd.at
    }
    return { schedule, endTime, trigger: 'recurring' }
  }

  if (type === 'cron' || type === 'recurring') {
    const rawExpression = scheduleConfig.expression ?? scheduleConfig.cron
    if (rawExpression !== undefined) {
      if (typeof rawExpression !== 'string' || !isValidCron(rawExpression.trim())) {
        throw new CronValidationError(
          'INVALID_CRON',
          `无效的 cron 表达式: "${String(rawExpression)}"，必须是标准 5 位 cron`,
          'schedule_config.expression',
        )
      }
      return { schedule: rawExpression.trim(), trigger: 'recurring' }
    }

    if (typeof scheduleConfig.time !== 'string' || !scheduleConfig.time.trim()) {
      throw new CronValidationError(
        'MISSING_FIELD',
        'cron 任务必须提供 schedule_config.time（如 "09:30"）或 schedule_config.expression，禁止默认 08:00',
        'schedule_config.time',
      )
    }
    const timeMatch = scheduleConfig.time.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/)
    if (!timeMatch) {
      throw new CronValidationError(
        'INVALID_TIME',
        `无效的 cron 时间 "${scheduleConfig.time}"，格式应为 HH:mm`,
        'schedule_config.time',
      )
    }
    const hour = timeMatch[1].padStart(2, '0')
    const minute = timeMatch[2]
    const expression = buildCronExpression({
      hour,
      minute,
      weekdays: scheduleConfig.weekdays,
      months: scheduleConfig.months,
      days: scheduleConfig.days,
    })
    if (!isValidCron(expression)) {
      throw new CronValidationError('INVALID_CRON', `生成的 cron 表达式无效: "${expression}"`, 'schedule_config')
    }
    return { schedule: expression, trigger: 'recurring' }
  }

  throw new CronValidationError('INVALID_FORMAT', `不支持的任务类型 "${type}"`, 'schedule_type')
}

export function buildCronExpression(config: {
  hour?: string
  minute?: string
  weekdays?: number[]
  months?: number[]
  days?: number[]
}): string {
  const validateArray = (name: string, arr: unknown, min: number, max: number): number[] | undefined => {
    if (arr === undefined || arr === null) return undefined
    if (!Array.isArray(arr) || arr.some((v) => !Number.isInteger(Number(v)))) {
      throw new CronValidationError('INVALID_CRON', `${name} 必须是整数数组`, `schedule_config.${name}`)
    }
    const values = arr.map(Number)
    if (values.some((v) => v < min || v > max)) {
      throw new CronValidationError('INVALID_CRON', `${name} 取值范围必须在 ${min}-${max}`, `schedule_config.${name}`)
    }
    return values.length > 0 ? values : undefined
  }

  const weekdays = validateArray('weekdays', config.weekdays, 1, 7)
  const months = validateArray('months', config.months, 1, 12)
  const days = validateArray('days', config.days, 1, 31)

  const hour = config.hour ?? '8'
  const minute = config.minute ?? '0'
  const dow = weekdays ? weekdays.map((d) => d % 7).join(',') : '*'
  const month = months ? months.join(',') : '*'
  const dom = days ? days.join(',') : '*'
  return `${minute} ${hour} ${dom} ${month} ${dow}`
}
