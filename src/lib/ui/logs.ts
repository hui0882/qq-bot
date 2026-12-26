// src/lib/ui/logs.ts
// 实时日志的级别元数据、过滤、搜索与格式化纯逻辑

export type LogType = 'request' | 'event' | 'system' | 'ai' | 'tool'
export type LogFilterValue = LogType | undefined

export interface LogLike {
  id: string
  timestamp: number
  type: string
  direction?: string
  action?: string
  echo?: string
  data?: unknown
  status?: string
}

export interface LogLevelMeta {
  label: string
  /** 胶囊徽章样式（浅/暗双主题高对比） */
  badgeClass: string
  /** 胶囊选中态样式 */
  activeClass: string
}

export const LOG_LEVEL_ORDER: LogType[] = ['request', 'event', 'system', 'ai', 'tool']

export const LOG_LEVEL_META: Record<LogType, LogLevelMeta> = {
  request: {
    label: '请求',
    badgeClass: 'bg-sky-500/12 text-sky-700 dark:bg-sky-400/15 dark:text-sky-300',
    activeClass: 'bg-sky-600 text-white dark:bg-sky-500 dark:text-slate-950',
  },
  event: {
    label: '事件',
    badgeClass: 'bg-emerald-500/12 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300',
    activeClass: 'bg-emerald-600 text-white dark:bg-emerald-400 dark:text-slate-950',
  },
  system: {
    label: '系统',
    badgeClass: 'bg-amber-500/15 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300',
    activeClass: 'bg-amber-500 text-white dark:bg-amber-400 dark:text-slate-950',
  },
  ai: {
    label: 'AI',
    badgeClass: 'bg-violet-500/12 text-violet-700 dark:bg-violet-400/15 dark:text-violet-300',
    activeClass: 'bg-violet-600 text-white dark:bg-violet-400 dark:text-slate-950',
  },
  tool: {
    label: '工具',
    badgeClass: 'bg-orange-500/12 text-orange-700 dark:bg-orange-400/15 dark:text-orange-300',
    activeClass: 'bg-orange-500 text-white dark:bg-orange-400 dark:text-slate-950',
  },
}

const FALLBACK_LEVEL_META: LogLevelMeta = {
  label: '未知',
  badgeClass: 'bg-default/60 text-foreground',
  activeClass: 'bg-default text-default-foreground',
}

export function getLogLevelMeta(type: string | null | undefined): LogLevelMeta {
  if (!type) return FALLBACK_LEVEL_META
  return LOG_LEVEL_META[type as LogType] ?? { ...FALLBACK_LEVEL_META, label: type }
}

function safeStringify(data: unknown): string {
  if (data === null || data === undefined) return ''
  if (typeof data === 'string') return data
  try {
    return JSON.stringify(data)
  } catch {
    return String(data)
  }
}

export function matchesLogSearch(entry: LogLike, rawQuery: string): boolean {
  const query = rawQuery.trim().toLowerCase()
  if (!query) return true
  const haystack = [
    entry.type,
    entry.action,
    entry.direction,
    entry.status,
    entry.echo,
    safeStringify(entry.data),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  return haystack.includes(query)
}

/** 按级别 + 关键字过滤日志（search 匹配 action / data / status 等字段） */
export function filterLogEntries<T extends LogLike>(
  entries: T[],
  options: { type?: LogType; search?: string } = {},
): T[] {
  const { type, search = '' } = options
  return entries.filter((entry) => {
    if (type && entry.type !== type) return false
    return matchesLogSearch(entry, search)
  })
}

/** 统计当前可见日志中各类型数量（用于级别胶囊角标） */
export function countLogLevels(entries: LogLike[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const entry of entries) {
    counts[entry.type] = (counts[entry.type] || 0) + 1
  }
  return counts
}

/** 详情区格式化 JSON（深色模式下保持等宽高对比） */
export function formatLogData(data: unknown): string {
  if (data === null || data === undefined) return ''
  if (typeof data === 'string') return data
  try {
    return JSON.stringify(data, null, 2)
  } catch {
    return String(data)
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** 日志时间 HH:mm:ss（本地时区） */
export function formatLogClock(timestamp: number): string {
  if (!timestamp || Number.isNaN(timestamp)) return '--:--:--'
  const date = new Date(timestamp)
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

/** 日志完整日期时间 YYYY-MM-DD HH:mm:ss（本地时区） */
export function formatLogDateTime(timestamp: number): string {
  if (!timestamp || Number.isNaN(timestamp)) return '-'
  const date = new Date(timestamp)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}
