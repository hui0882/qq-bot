/**
 * 定时任务系统 - 调度规则解析器（强契约 v2）
 *
 * 契约：
 * - once：`at YYYY-MM-DD HH:mm(:ss)` / ISO 8601 / `at HH:mm` / `in 5m|2h|1d`
 * - recurring：标准 5 位 cron 表达式 / `every N(m|h|d)`（最小 1 分钟）
 * - 默认时区固定 Asia/Shanghai，可由调用方显式传入 IANA timezone
 * - 单次触发时间 <= now 时直接返回结构化校验错误，绝不落库
 * - cron 找不到合理下一次匹配时直接报错，绝不静默退化为 now + 7 天
 */

import { validate } from 'node-cron';
import { DEFAULT_TIMEZONE } from './types';
import type { CronTask, ParsedSchedule, ScheduleType } from './types';

// ---------------------------------------------------------------------------
// 公开常量与结构化错误
// ---------------------------------------------------------------------------

export { DEFAULT_TIMEZONE };

/** 时间单位到秒的映射 */
const INTERVAL_UNITS: Record<string, number> = {
  m: 60,
  h: 3600,
  d: 86400,
};

/** cron 最大搜索范围（覆盖闰年 2 月 29 日的 4 年周期并留余量） */
const MAX_CRON_SEARCH_DAYS = 5 * 366 + 1;

export type CronValidationCode =
  | 'EMPTY_SCHEDULE'
  | 'INVALID_FORMAT'
  | 'INVALID_TIMEZONE'
  | 'INVALID_TIME'
  | 'PAST_TIME'
  | 'MISSING_FIELD'
  | 'INVALID_INTERVAL'
  | 'INVALID_CRON'
  | 'NO_NEXT_MATCH';

export class CronValidationError extends Error {
  readonly code: CronValidationCode;
  readonly field?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: CronValidationCode,
    message: string,
    field?: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'CronValidationError';
    this.code = code;
    this.field = field;
    this.details = details;
  }

  toJSON(): { code: CronValidationCode; message: string; field?: string; details?: Record<string, unknown> } {
    return {
      code: this.code,
      message: this.message,
      ...(this.field ? { field: this.field } : {}),
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export interface ScheduleParseOptions {
  /** 计算基准（毫秒），默认 Date.now() */
  now?: number;
  /** IANA 时区，默认 Asia/Shanghai */
  timezone?: string;
}

export type ScheduleValidationResult =
  | { ok: true; schedule: ParsedSchedule }
  | {
      ok: false;
      error: {
        code: CronValidationCode;
        message: string;
        field?: string;
        details?: Record<string, unknown>;
      };
    };

// ---------------------------------------------------------------------------
// 时区工具（不依赖宿主机本地时区）
// ---------------------------------------------------------------------------

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timezone, formatter);
  }
  return formatter;
}

/** 校验并规范化 IANA 时区名 */
export function normalizeTimezone(timezone?: string): string {
  const tz = (timezone ?? DEFAULT_TIMEZONE).trim();
  if (!tz) {
    throw new CronValidationError('INVALID_TIMEZONE', '时区不能为空，请使用 IANA 时区名，如 Asia/Shanghai', 'timezone');
  }
  try {
    getFormatter(tz).format(new Date(0));
    return tz;
  } catch {
    throw new CronValidationError('INVALID_TIMEZONE', `无效的时区: "${tz}"，请使用 IANA 时区名，如 Asia/Shanghai`, 'timezone');
  }
}

export interface ZonedDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

/** 将绝对时间戳按指定时区拆成日历字段 */
export function getZonedDateParts(date: Date | number, timezone: string = DEFAULT_TIMEZONE): ZonedDateParts {
  const tz = normalizeTimezone(timezone);
  const d = typeof date === 'number' ? new Date(date) : date;
  const parts = getFormatter(tz).formatToParts(d);
  const get = (type: Intl.DateTimeFormatPartTypes): number => {
    const found = parts.find((p) => p.type === type)?.value;
    return found ? parseInt(found, 10) : 0;
  };
  const year = get('year');
  const month = get('month');
  const day = get('day');
  return {
    year,
    month,
    day,
    hour: get('hour') % 24,
    minute: get('minute'),
    second: get('second'),
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  };
}

/**
 * 将指定时区的本地日历时间转换为 UTC 毫秒时间戳。
 * 对 DST 不存在时刻返回 NaN；对回拨重叠时刻选择第一个可验证候选。
 */
export function zonedDateTimeToEpochMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timezone: string = DEFAULT_TIMEZONE,
): number {
  const tz = normalizeTimezone(timezone);
  const naive = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  if (!Number.isFinite(naive)) return NaN;

  const matches = (epoch: number): boolean => {
    if (!Number.isFinite(epoch)) return false;
    const p = getZonedDateParts(new Date(epoch), tz);
    return p.year === year && p.month === month && p.day === day
      && p.hour === hour && p.minute === minute && p.second === second;
  };

  let epoch = naive;
  for (let i = 0; i < 5; i++) {
    const p = getZonedDateParts(new Date(epoch), tz);
    const observed = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    const offset = observed - epoch;
    const next = naive - offset;
    if (next === epoch) break;
    epoch = next;
  }

  if (matches(epoch)) return epoch;

  // DST 回拨：同一本地时间可能对应两个绝对时刻，优先较早者
  for (const delta of [-3_600_000, 3_600_000]) {
    const candidate = epoch + delta;
    if (matches(candidate)) return candidate;
  }
  return NaN;
}

function addCalendarDays(year: number, month: number, day: number, offset: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + offset));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** 按指定时区和格式展示时间（用于工具回显与执行上下文） */
export function formatZonedDateTime(
  input: Date | number,
  timezone: string = DEFAULT_TIMEZONE,
  options: Intl.DateTimeFormatOptions = {},
): string {
  const tz = normalizeTimezone(timezone);
  const date = typeof input === 'number' ? new Date(input) : input;
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    ...options,
  }).format(date);
}

// ---------------------------------------------------------------------------
// 主解析函数
// ---------------------------------------------------------------------------

/**
 * 严格的调度规则校验（不抛异常，返回结构化结果）。
 */
export function validateSchedule(
  input: string,
  options: ScheduleParseOptions = {},
): ScheduleValidationResult {
  try {
    return { ok: true, schedule: parseSchedule(input, options) };
  } catch (error) {
    if (error instanceof CronValidationError) {
      return { ok: false, error: error.toJSON() };
    }
    return {
      ok: false,
      error: {
        code: 'INVALID_FORMAT',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * 解析调度规则字符串，自动识别 once / recurring 触发契约。
 *
 * 兼容旧格式：`at ...`、`every ...`、裸 5 位 cron。
 */
export function parseSchedule(
  input: string,
  options: ScheduleParseOptions = {},
): ParsedSchedule {
  const trimmed = typeof input === 'string' ? input.trim() : '';
  if (!trimmed) {
    throw new CronValidationError('EMPTY_SCHEDULE', '调度规则不能为空', 'schedule');
  }

  const nowMs = options.now ?? Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new CronValidationError('INVALID_TIME', '无效的当前时间基准', 'now');
  }
  const timezone = normalizeTimezone(options.timezone);

  // on e-time / once / legacy at
  const onceMatch = trimmed.match(/^(?:once|at)\s+([\s\S]+)$/i);
  if (onceMatch) {
    return parseAtFormat(onceMatch[1].trim(), { now: nowMs, timezone });
  }

  // 原生相对时间：in 5m / in 2h / in 1d
  if (/^in\s+/i.test(trimmed)) {
    return parseAtFormat(trimmed, { now: nowMs, timezone });
  }

  // recurring every N(m|h|d)
  const recurringEvery = trimmed.match(/^recurring\s+every\s+([\s\S]+)$/i);
  if (recurringEvery) {
    return parseEveryFormat(recurringEvery[1], { now: nowMs, timezone });
  }

  const everyMatch = trimmed.match(/^every\s+([\s\S]+)$/i);
  if (everyMatch) {
    return parseEveryFormat(everyMatch[1], { now: nowMs, timezone });
  }

  // recurring <cron>
  const recurringMatch = trimmed.match(/^recurring\s+(.+)$/i);
  if (recurringMatch) {
    const candidate = recurringMatch[1].trim();
    if (/^(?:at|in)\s+/i.test(candidate)) {
      throw new CronValidationError(
        'INVALID_FORMAT',
        `周期任务不能使用单次时间触发: "${candidate}"，请使用 5 位 cron 或 every N(m|h|d)`,
        'schedule',
      );
    }
    if (!isValidCron(candidate)) {
      throw new CronValidationError(
        'INVALID_CRON',
        `无效的 cron 表达式: "${candidate}"。必须是标准 5 位 cron`,
        'schedule',
      );
    }
    return { type: 'cron', trigger: 'recurring', timezone, cron: candidate };
  }

  // 裸 cron（兼容旧接口）
  if (isValidCron(trimmed)) {
    return { type: 'cron', trigger: 'recurring', timezone, cron: trimmed };
  }

  throw new CronValidationError(
    'INVALID_FORMAT',
    `无法识别的调度规则: "${trimmed}"。支持的格式：` +
      '`once <YYYY-MM-DD HH:mm 或 HH:mm 或 in 5m>` | `at <时间>` | `every <N(m|h|d)>` | <5 位 cron>',
    'schedule',
  );
}

// ---------------------------------------------------------------------------
// once 格式解析
// ---------------------------------------------------------------------------

/** 解析 once 表达式：绝对日期时间、HH:mm（自动取下一未来时刻）或相对时间 */
export function parseAtFormat(
  timeStr: string,
  options: ScheduleParseOptions = {},
): ParsedSchedule {
  const trimmed = typeof timeStr === 'string' ? timeStr.trim() : '';
  if (!trimmed) {
    throw new CronValidationError('MISSING_FIELD', 'once 格式需要指定时间，例如: in 5m 或 2026-12-28 08:00', 'at');
  }

  const nowMs = options.now ?? Date.now();
  const timezone = normalizeTimezone(options.timezone);
  const relative = parseRelativeOffsetMs(trimmed);
  if (relative !== null) {
    const atMs = nowMs + relative;
    return {
      type: 'at',
      trigger: 'once',
      timezone,
      at: Math.floor(atMs / 1000),
      source: 'relative',
    };
  }

  // 完整 ISO 8601 / YYYY-MM-DD HH:mm(:ss)(Z|±HH:mm)
  const fullMatch = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})?$/,
  );
  if (fullMatch) {
    const year = parseInt(fullMatch[1], 10);
    const month = parseInt(fullMatch[2], 10);
    const day = parseInt(fullMatch[3], 10);
    const hour = parseInt(fullMatch[4], 10);
    const minute = parseInt(fullMatch[5], 10);
    const second = fullMatch[6] ? parseInt(fullMatch[6], 10) : 0;
    const offset = fullMatch[7];

    if (
      !isValidCalendarDate(year, month, day)
      || hour < 0 || hour > 23
      || minute < 0 || minute > 59
      || second < 0 || second > 59
    ) {
      throw new CronValidationError('INVALID_TIME', `无效的日期时间: "${trimmed}"`, 'at');
    }

    let atMs: number;
    if (offset) {
      const normalizedOffset = offset === 'Z'
        ? 'Z'
        : `${offset.slice(0, 3)}:${offset.slice(3).replace(':', '').padEnd(2, '0')}`;
      const secText = String(second).padStart(2, '0');
      atMs = new Date(
        `${fullMatch[1]}-${fullMatch[2]}-${fullMatch[3]}T${fullMatch[4]}:${fullMatch[5]}:${secText}${normalizedOffset}`,
      ).getTime();
    } else {
      atMs = zonedDateTimeToEpochMs(year, month, day, hour, minute, second, timezone);
    }

    if (!Number.isFinite(atMs)) {
      throw new CronValidationError('INVALID_TIME', `无效的日期时间: "${trimmed}"（时区 ${timezone}）`, 'at');
    }
    assertFutureOnce(atMs, nowMs, timezone, trimmed);
    return {
      type: 'at',
      trigger: 'once',
      timezone,
      at: Math.floor(atMs / 1000),
      source: 'absolute',
    };
  }

  // 仅 HH:mm：按指定时区取下一个未来时刻（今天已过则明天）
  const timeMatch = trimmed.match(/^(\d{1,2}):(\d{2})$/);
  if (timeMatch) {
    const hour = parseInt(timeMatch[1], 10);
    const minute = parseInt(timeMatch[2], 10);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      throw new CronValidationError('INVALID_TIME', `无效的时间: "${trimmed}"`, 'at');
    }

    const nowParts = getZonedDateParts(new Date(nowMs), timezone);
    let targetDate = { year: nowParts.year, month: nowParts.month, day: nowParts.day };
    let atMs = zonedDateTimeToEpochMs(
      targetDate.year, targetDate.month, targetDate.day, hour, minute, 0, timezone,
    );
    if (!Number.isFinite(atMs) || atMs <= nowMs) {
      targetDate = addCalendarDays(targetDate.year, targetDate.month, targetDate.day, 1);
      atMs = zonedDateTimeToEpochMs(
        targetDate.year, targetDate.month, targetDate.day, hour, minute, 0, timezone,
      );
    }
    if (!Number.isFinite(atMs) || atMs <= nowMs) {
      throw new CronValidationError('INVALID_TIME', `无法解析时间 "${trimmed}"（时区 ${timezone}）`, 'at');
    }
    return {
      type: 'at',
      trigger: 'once',
      timezone,
      at: Math.floor(atMs / 1000),
      source: 'absolute',
    };
  }

  throw new CronValidationError(
    'INVALID_FORMAT',
    `无效的 once 时间格式: "${trimmed}"。支持 "HH:mm"、"YYYY-MM-DD HH:mm(:ss)"、ISO 8601 或 "in 5m"`,
    'at',
  );
}

function parseRelativeOffsetMs(input: string): number | null {
  const match = input.match(/^in\s+(\d+)\s*([mhd])$/i);
  if (!match) return null;
  const value = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(value) || value <= 0) {
    throw new CronValidationError('INVALID_INTERVAL', '相对时间必须大于 0，例如 in 5m', 'at');
  }
  const seconds = value * INTERVAL_UNITS[unit];
  if (seconds < 60) {
    throw new CronValidationError('INVALID_INTERVAL', '相对时间最小单位为 1 分钟', 'at');
  }
  return seconds * 1000;
}

function assertFutureOnce(atMs: number, nowMs: number, timezone: string, original: string): void {
  if (atMs <= nowMs) {
    throw new CronValidationError(
      'PAST_TIME',
      `执行时间 "${original}"（${formatZonedDateTime(atMs, timezone)}）已过去，不能创建单次任务`,
      'at',
      { at: Math.floor(atMs / 1000), now: Math.floor(nowMs / 1000), timezone },
    );
  }
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year
    && d.getUTCMonth() === month - 1
    && d.getUTCDate() === day;
}

// ---------------------------------------------------------------------------
// recurring every N(m|h|d)
// ---------------------------------------------------------------------------

export function parseEveryFormat(
  intervalStr: string,
  options: ScheduleParseOptions = {},
): ParsedSchedule {
  const input = typeof intervalStr === 'string' ? intervalStr.trim() : '';
  if (!input) {
    throw new CronValidationError('MISSING_FIELD', 'every 格式需要指定间隔，例如: every 5m', 'interval');
  }

  const match = input.match(/^(\d+)\s*([mhd])$/i);
  if (!match) {
    throw new CronValidationError(
      'INVALID_FORMAT',
      `无效的 every 间隔格式: "${input}"。支持: "5m"、"2h"、"1d"`,
      'interval',
    );
  }

  const value = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(value) || value <= 0) {
    throw new CronValidationError('INVALID_INTERVAL', '间隔值必须大于 0', 'interval');
  }
  const interval = value * INTERVAL_UNITS[unit];
  if (interval < 60) {
    throw new CronValidationError('INVALID_INTERVAL', 'every 格式最小间隔为 1m', 'interval');
  }

  return {
    type: 'every',
    trigger: 'recurring',
    timezone: normalizeTimezone(options.timezone),
    interval,
  };
}

// ---------------------------------------------------------------------------
// Cron 表达式校验与下一次执行时间
// ---------------------------------------------------------------------------

export function isValidCron(expression: string): boolean {
  if (!expression || typeof expression !== 'string') return false;
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  try {
    if (!validate(expression.trim())) return false;
    parseCronExpression(expression.trim());
    return true;
  } catch {
    return false;
  }
}

interface ParsedCron {
  minutes: number[];
  hours: number[];
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

function parseCronExpression(expression: string): ParsedCron {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new CronValidationError('INVALID_CRON', `无效的 cron 表达式: "${expression}"`, 'schedule');
  }
  const minutes = [...parseCronField(fields[0], 0, 59)].sort((a, b) => a - b);
  const hours = [...parseCronField(fields[1], 0, 23)].sort((a, b) => a - b);
  return {
    minutes,
    hours,
    daysOfMonth: parseCronField(fields[2], 1, 31),
    months: parseCronField(fields[3], 1, 12),
    daysOfWeek: parseCronField(fields[4], 0, 7, true),
    domWildcard: fields[2] === '*',
    dowWildcard: fields[4] === '*',
  };
}

function parseCronField(field: string, min: number, max: number, normalizeSunday = false): Set<number> {
  const result = new Set<number>();
  const parts = field.split(',');
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) throw new CronValidationError('INVALID_CRON', `无效的 cron 字段: "${field}"`, 'schedule');

    if (part === '*') {
      for (let i = min; i <= max; i++) result.add(normalizeCronValue(i, normalizeSunday));
      continue;
    }

    const stepMatch = part.match(/^\*\/(\d+)$/);
    if (stepMatch) {
      const step = parseInt(stepMatch[1], 10);
      if (step <= 0 || step > max - min + 1) {
        throw new CronValidationError('INVALID_CRON', `无效的 cron 步进: "${part}"`, 'schedule');
      }
      for (let i = min; i <= max; i += step) result.add(normalizeCronValue(i, normalizeSunday));
      continue;
    }

    const rangeMatch = part.match(/^(\d+)-(\d+)(?:\/(\d+))?$/);
    if (rangeMatch) {
      const start = parseInt(rangeMatch[1], 10);
      const end = parseInt(rangeMatch[2], 10);
      const step = rangeMatch[3] ? parseInt(rangeMatch[3], 10) : 1;
      if (start < min || end > max || start > end || step <= 0) {
        throw new CronValidationError('INVALID_CRON', `无效的 cron 范围: "${part}"`, 'schedule');
      }
      for (let i = start; i <= end; i += step) result.add(normalizeCronValue(i, normalizeSunday));
      continue;
    }

    if (/^\d+$/.test(part)) {
      const num = parseInt(part, 10);
      if (num < min || num > max) {
        throw new CronValidationError('INVALID_CRON', `cron 值越界: "${part}"`, 'schedule');
      }
      result.add(normalizeCronValue(num, normalizeSunday));
      continue;
    }

    throw new CronValidationError('INVALID_CRON', `无效的 cron 字段: "${part}"`, 'schedule');
  }
  return result;
}

function normalizeCronValue(value: number, normalizeSunday: boolean): number {
  return normalizeSunday && value === 7 ? 0 : value;
}

/**
 * 计算 cron 在指定时区中严格晚于 afterSec 的下一次执行时间（秒）。
 * 找不到合理匹配时抛出 CronValidationError，不返回兜底时间。
 */
export function calculateNextCron(
  expression: string,
  afterSec: number,
  timezone: string = DEFAULT_TIMEZONE,
): number {
  if (!isValidCron(expression)) {
    throw new CronValidationError('INVALID_CRON', `无效的 cron 表达式: "${expression}"`, 'schedule');
  }
  if (!Number.isFinite(afterSec)) {
    throw new CronValidationError('INVALID_TIME', '无效的 cron 计算基准时间', 'schedule');
  }
  const tz = normalizeTimezone(timezone);
  const cron = parseCronExpression(expression.trim());
  const afterMs = afterSec * 1000;
  const start = getZonedDateParts(new Date(afterMs), tz);

  for (let offset = 0; offset <= MAX_CRON_SEARCH_DAYS; offset++) {
    const date = addCalendarDays(start.year, start.month, start.day, offset);
    const weekday = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
    if (!cron.months.has(date.month)) continue;

    const domMatch = cron.daysOfMonth.has(date.day);
    const dowMatch = cron.daysOfWeek.has(weekday);
    const dayMatch = cron.domWildcard && cron.dowWildcard
      ? true
      : cron.domWildcard
        ? dowMatch
        : cron.dowWildcard
          ? domMatch
          : domMatch || dowMatch;
    if (!dayMatch) continue;

    for (const hour of cron.hours) {
      for (const minute of cron.minutes) {
        const candidateMs = zonedDateTimeToEpochMs(
          date.year, date.month, date.day, hour, minute, 0, tz,
        );
        if (!Number.isFinite(candidateMs)) continue;
        if (candidateMs <= afterMs) continue;
        return Math.floor(candidateMs / 1000);
      }
    }
  }

  throw new CronValidationError(
    'NO_NEXT_MATCH',
    `Cron 表达式 "${expression}" 在合理时间范围内没有下一次可执行匹配`,
    'schedule',
    { expression, timezone: tz, searchDays: MAX_CRON_SEARCH_DAYS },
  );
}

/**
 * 根据任务的调度配置计算下次执行时间戳（秒）。
 */
export function calculateNextRun(task: CronTask, nowMs: number = Date.now()): number {
  if (!Number.isFinite(nowMs)) {
    throw new CronValidationError('INVALID_TIME', '无效的当前时间基准', 'now');
  }
  const nowSec = Math.floor(nowMs / 1000);
  const timezone = normalizeTimezone(task.timezone);

  switch (task.scheduleType) {
    case 'at': {
      if (task.scheduleAt == null) {
        throw new CronValidationError('MISSING_FIELD', 'at 类型任务缺少 scheduleAt 字段', 'at');
      }
      const at = normalizeScheduleAtSeconds(task.scheduleAt);
      if (!at || at * 1000 <= nowMs) {
        throw new CronValidationError('PAST_TIME', '单次任务执行时间已过去，无法计算下次执行', 'at');
      }
      return at;
    }

    case 'every': {
      if (task.scheduleInterval == null || task.scheduleInterval < 60) {
        throw new CronValidationError('MISSING_FIELD', 'every 类型任务缺少有效 scheduleInterval（至少 60 秒）', 'interval');
      }
      const baseSec = Math.floor(Math.max(task.lastRunAt ?? task.createdAt ?? nowMs, nowMs) / 1000);
      const next = baseSec + task.scheduleInterval;
      return next <= nowSec ? nowSec + task.scheduleInterval : next;
    }

    case 'cron': {
      if (!task.scheduleCron) {
        throw new CronValidationError('MISSING_FIELD', 'cron 类型任务缺少 scheduleCron 字段', 'cron');
      }
      return calculateNextCron(task.scheduleCron, nowSec, timezone);
    }

    default:
      throw new CronValidationError('INVALID_FORMAT', `未知的调度类型: ${(task as CronTask).scheduleType}`, 'scheduleType');
  }
}

// 兼容旧代码中的秒/毫秒归一化需求（避免重复引入 engine/units 造成循环）
function normalizeScheduleAtSeconds(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value) || value <= 0) return null;
  return Math.floor(value > 1e11 ? value / 1000 : value);
}

// ---------------------------------------------------------------------------
// 时间平移（批量 time_shift 支撑）
// ---------------------------------------------------------------------------

export type TimeShiftResult =
  | { ok: true; scheduleAt?: number; scheduleCron?: string }
  | { ok: false; reason: string };

const TIME_SHIFT_UNITS: Record<string, number> = {
  m: 60,
  h: 3600,
  d: 86400,
};

export function parseTimeShiftSeconds(shift: string): number | null {
  const match = shift.trim().match(/^([+-])(\d+)([mhd])$/);
  if (!match) return null;
  const value = parseInt(match[2], 10) * TIME_SHIFT_UNITS[match[3]];
  return match[1] === '-' ? -value : value;
}

export function applyTimeShift(
  input: { scheduleType: 'at' | 'every' | 'cron'; scheduleAt?: number; scheduleCron?: string },
  shiftSec: number,
  nowMs: number = Date.now(),
): TimeShiftResult {
  if (!Number.isFinite(shiftSec)) return { ok: false, reason: '无效的时间平移量' };

  switch (input.scheduleType) {
    case 'every':
      return { ok: false, reason: '间隔任务不支持时间平移' };

    case 'at': {
      if (input.scheduleAt == null) return { ok: false, reason: '任务缺少执行时间，无法平移' };
      const shifted = input.scheduleAt + Math.round(shiftSec);
      if (shifted <= Math.floor(nowMs / 1000)) return { ok: false, reason: '平移后时间已过' };
      return { ok: true, scheduleAt: shifted };
    }

    case 'cron': {
      if (!input.scheduleCron) return { ok: false, reason: '任务缺少 cron 表达式，无法平移' };
      return shiftCronExpression(input.scheduleCron, Math.round(shiftSec / 60));
    }

    default:
      return { ok: false, reason: `未知的调度类型: ${(input as { scheduleType: string }).scheduleType}` };
  }
}

function shiftCronExpression(expression: string, shiftMin: number): TimeShiftResult {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return { ok: false, reason: 'cron 表达式过复杂，无法平移' };

  const [minuteField, hourField, dom, month, dow] = fields;
  const isNumericList = (field: string) => /^\d+(,\d+)*$/.test(field);
  if (!isNumericList(minuteField) || !isNumericList(hourField)) {
    return { ok: false, reason: 'cron 表达式过复杂，无法平移' };
  }

  const minutes = minuteField.split(',').map(Number);
  const hours = hourField.split(',').map(Number);
  if (minutes.some((m) => m < 0 || m > 59) || hours.some((h) => h < 0 || h > 23)) {
    return { ok: false, reason: 'cron 表达式过复杂，无法平移' };
  }

  const shifted = new Set<number>();
  for (const h of hours) {
    for (const m of minutes) {
      shifted.add(((h * 60 + m + shiftMin) % 1440 + 1440) % 1440);
    }
  }

  const newMinutes = new Set<number>();
  const newHours = new Set<number>();
  for (const d of shifted) {
    newMinutes.add(d % 60);
    newHours.add(Math.floor(d / 60));
  }
  if (newMinutes.size * newHours.size !== shifted.size) {
    return { ok: false, reason: 'cron 表达式过复杂，无法平移' };
  }

  return {
    ok: true,
    scheduleCron: `${[...newMinutes].sort((a, b) => a - b).join(',')} ${[...newHours].sort((a, b) => a - b).join(',')} ${dom} ${month} ${dow}`,
  };
}

// ---------------------------------------------------------------------------
// Cron 可读文本
// ---------------------------------------------------------------------------

export function cronToReadable(expression: string): string {
  if (!isValidCron(expression)) return `无效的 cron 表达式: ${expression}`;
  const fields = expression.trim().split(/\s+/);
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;

  if (minute.startsWith('*/') && hour === '*' && dayOfMonth === '*' && month === '*') {
    return `每 ${minute.slice(2)} 分钟`;
  }
  if (minute === '0' && hour.startsWith('*/') && dayOfMonth === '*' && month === '*') {
    return `每 ${hour.slice(2)} 小时`;
  }
  if (dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    return `每天 ${padTime(hour)}:${padTime(minute)}`;
  }
  if (dayOfMonth === '*' && month === '*' && dayOfWeek !== '*') {
    return `每${dayOfWeekToChinese(dayOfWeek)} ${padTime(hour)}:${padTime(minute)}`;
  }
  if (dayOfMonth !== '*' && month === '*' && dayOfWeek === '*') {
    return `每月 ${dayOfMonth} 日 ${padTime(hour)}:${padTime(minute)}`;
  }
  if (dayOfMonth !== '*' && month !== '*' && dayOfWeek === '*') {
    return `每年 ${month} 月 ${dayOfMonth} 日 ${padTime(hour)}:${padTime(minute)}`;
  }
  return expression;
}

function padTime(field: string): string {
  const num = parseInt(field, 10);
  return isNaN(num) ? field : num.toString().padStart(2, '0');
}

function dayOfWeekToChinese(field: string): string {
  const map: Record<string, string> = {
    '0': '周日',
    '1': '周一',
    '2': '周二',
    '3': '周三',
    '4': '周四',
    '5': '周五',
    '6': '周六',
    '7': '周日',
  };
  if (map[field]) return map[field];
  if (field.includes(',')) {
    return field.split(',').map((v) => map[v.trim()] ?? v).join('/');
  }
  return `星期 ${field}`;
}

// 导出兼容旧代码可能引用的调度类型
export type { ScheduleType };
