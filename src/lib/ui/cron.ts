// src/lib/ui/cron.ts
// 定时任务页面纯逻辑：Cron 可读化、任务状态映射、时间/耗时格式化与表单负载构建

export type CronTaskType = 'oneTime' | 'cron' | 'interval'
export type CronTab = 'all' | CronTaskType
export type TaskStatus = 'completed' | 'expired' | 'paused' | 'pending' | 'active'
export type ChipTone = 'accent' | 'success' | 'warning' | 'danger' | 'default'

export interface CronTaskLike {
  id?: string
  name?: string
  description?: string
  userId?: string
  scheduleRaw: string
  scheduleType?: string
  scheduleCron?: string
  scheduleInterval?: number
  scheduleAt?: number
  endTime?: number
  prompt?: string
  tools?: string[]
  outputFormat?: string
  enabled: boolean
  /** 系统终态：completed=单次执行完成 / expired=已过期；缺省=进行中（与 enabled 正交） */
  status?: string
  nextRunAt?: number
  lastRunAt?: number
  lastRunStatus?: string
  lastRunError?: string
  runCount?: number
  silent?: boolean
  createdAt?: number
  updatedAt?: number
}

export interface CronExecutionLike {
  id: string
  status: string
  result?: string
  error?: string
  duration?: number
  attempts?: number
  /** 新引擎 API 返回 camelCase；兼容旧 snake_case 字段 */
  scheduledAt?: number
  scheduled_at?: number
  startedAt?: number
  started_at?: number
  completedAt?: number
  completed_at?: number
}

export interface CronTaskStatusMeta {
  label: string
  tone: ChipTone
  terminal: boolean
}

export interface CronExecutionStatusMeta {
  label: string
  tone: ChipTone
}

export interface CronStats {
  total: number
  active: number
  paused: number
  pending: number
  completed: number
  expired: number
}

export interface CronCreateForm {
  name: string
  schedule: string
  prompt: string
  silent: boolean
  outputFormat: string
  endTime: string
}

export interface CronEditableTask {
  name: string
  scheduleRaw: string
  prompt: string
  silent: boolean
  outputFormat: string
}

export interface CronEditForm {
  name: string
  schedule: string
  prompt: string
  silent: boolean
  outputFormat: string
}

// ============ Cron 可读化（与服务端 parser 规则一致，纯函数避免打包服务端模块） ============

const WEEKDAY_CN: Record<string, string> = {
  '0': '周日',
  '1': '周一',
  '2': '周二',
  '3': '周三',
  '4': '周四',
  '5': '周五',
  '6': '周六',
  '7': '周日',
}

function padCronNum(field: string): string {
  const num = parseInt(field, 10)
  if (Number.isNaN(num)) return field
  return num.toString().padStart(2, '0')
}

/**
 * 将标准 5 位 cron 表达式转为中文可读描述。
 *
 * 支持：每 N 分钟（*\/N * * * *）、每 N 小时（0 *\/N * * *）、
 * 每天/每周（dow 支持逗号列表）/每月/每年固定时间；其余兜底返回原表达式。
 */
export function cronToReadableLocal(expression: string): string {
  const trimmed = (expression || '').trim()
  const fields = trimmed.split(/\s+/)
  if (fields.length !== 5) return trimmed

  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields
  const time = `${padCronNum(hour)}:${padCronNum(minute)}`

  if (/^\*\/\d+$/.test(minute) && hour === '*' && dayOfMonth === '*' && month === '*') {
    return `每 ${minute.slice(2)} 分钟`
  }
  if (minute === '0' && /^\*\/\d+$/.test(hour) && dayOfMonth === '*' && month === '*') {
    return `每 ${hour.slice(2)} 小时`
  }
  if (dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    return `每天 ${time}`
  }
  if (dayOfMonth === '*' && month === '*' && dayOfWeek !== '*') {
    const dow = dayOfWeek.includes(',')
      ? dayOfWeek.split(',').map((v) => WEEKDAY_CN[v.trim()] ?? v).join('/')
      : WEEKDAY_CN[dayOfWeek] ?? `星期 ${dayOfWeek}`
    return `每${dow} ${time}`
  }
  if (dayOfMonth !== '*' && month === '*' && dayOfWeek === '*') {
    return `每月 ${dayOfMonth} 日 ${time}`
  }
  if (dayOfMonth !== '*' && month !== '*' && dayOfWeek === '*') {
    return `每年 ${month} 月 ${dayOfMonth} 日 ${time}`
  }
  return trimmed
}

/** 任务类型：at=单次 / every=间隔 / 其余按循环 cron */
export function getCronTaskType(task: Pick<CronTaskLike, 'scheduleType'>): CronTaskType {
  if (task.scheduleType === 'at') return 'oneTime'
  if (task.scheduleType === 'every') return 'interval'
  return 'cron'
}

export function isOneTimeCronTask(task: Pick<CronTaskLike, 'scheduleType'>): boolean {
  return getCronTaskType(task) === 'oneTime'
}

/** 任务展示状态：status 终态优先（系统事实），其次 enabled（用户意志），最后按类型推导 */
export function getCronTaskStatus(task: Pick<CronTaskLike, 'status' | 'enabled' | 'scheduleType'>): TaskStatus {
  if (task.status === 'completed') return 'completed'
  if (task.status === 'expired') return 'expired'
  if (!task.enabled) return 'paused'
  if (isOneTimeCronTask(task)) return 'pending'
  return 'active'
}

export function getCronTaskStatusMeta(
  task: Pick<CronTaskLike, 'status' | 'enabled' | 'scheduleType'>,
): CronTaskStatusMeta {
  const status = getCronTaskStatus(task)
  const map: Record<TaskStatus, CronTaskStatusMeta> = {
    completed: { label: '已完成', tone: 'default', terminal: true },
    expired: { label: '已过期', tone: 'default', terminal: true },
    paused: { label: '已暂停', tone: 'warning', terminal: false },
    pending: { label: '待执行', tone: 'accent', terminal: false },
    active: { label: '活跃', tone: 'success', terminal: false },
  }
  return map[status]
}

export function isTerminalCronTask(task: Pick<CronTaskLike, 'status' | 'enabled' | 'scheduleType'>): boolean {
  return getCronTaskStatusMeta(task).terminal
}

export function getExecutionStatusMeta(status: string | null | undefined): CronExecutionStatusMeta {
  switch (status) {
    case 'success':
      return { label: '成功', tone: 'success' }
    case 'failed':
      return { label: '失败', tone: 'danger' }
    case 'running':
      return { label: '执行中', tone: 'accent' }
    case 'pending':
      return { label: '排队中', tone: 'default' }
    case 'cancelled':
      return { label: '已取消', tone: 'default' }
    case 'skipped':
      return { label: '已跳过', tone: 'warning' }
    default:
      return { label: status || '未知', tone: 'default' }
  }
}

function pad2(value: number): string {
  return value.toString().padStart(2, '0')
}

/** 格式化时间（YYYY-MM-DD HH:mm:ss，本地时区） */
export function formatTaskTime(timestamp?: number | null): string {
  if (!timestamp) return '-'
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return '-'
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

/** 格式化执行耗时 */
export function formatTaskDuration(ms?: number | null): string {
  if (!ms) return '-'
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

/** 格式化调度规则 */
export function formatCronSchedule(task: CronTaskLike): string {
  if (isOneTimeCronTask(task)) {
    if (task.scheduleAt) return `单次执行: ${formatTaskTime(task.scheduleAt)}`
    return `单次: ${task.scheduleRaw}`
  }
  switch (task.scheduleType) {
    case 'cron':
      return cronToReadableLocal(task.scheduleCron || task.scheduleRaw)
    case 'every':
      if (task.scheduleInterval) {
        const interval = task.scheduleInterval
        if (interval >= 86400) return `每 ${interval / 86400} 天`
        if (interval >= 3600) return `每 ${interval / 3600} 小时`
        return `每 ${interval / 60} 分钟`
      }
      return task.scheduleRaw
    default:
      return task.scheduleRaw
  }
}

/** 卡片时间行：终态任务显示完成/过期时间，活跃循环/间隔任务显示下次执行 */
export function getCronCardTimeLine(task: CronTaskLike): string {
  const status = getCronTaskStatus(task)
  if (status === 'completed') return `完成时间: ${formatTaskTime(task.lastRunAt)}`
  if (status === 'expired') return `过期时间: ${formatTaskTime(task.lastRunAt)}`
  if (!isOneTimeCronTask(task) && task.enabled) return `下次执行: ${formatTaskTime(task.nextRunAt)}`
  return ''
}

export function filterCronTasks<T extends Pick<CronTaskLike, 'scheduleType'>>(tasks: T[], tab: CronTab): T[] {
  if (tab === 'all') return tasks
  return tasks.filter((task) => getCronTaskType(task) === tab)
}

export function summarizeCronTasks(tasks: Pick<CronTaskLike, 'status' | 'enabled' | 'scheduleType'>[]): CronStats {
  const stats: CronStats = { total: tasks.length, active: 0, paused: 0, pending: 0, completed: 0, expired: 0 }
  for (const task of tasks) {
    stats[getCronTaskStatus(task)] += 1
  }
  return stats
}

/** 读取执行记录计划时间（兼容新 API camelCase 与旧 snake_case） */
export function getExecutionScheduledAt(execution: Pick<CronExecutionLike, 'scheduledAt' | 'scheduled_at'>): number | undefined {
  return execution.scheduledAt ?? execution.scheduled_at
}

export function validateCronCreateForm(form: Pick<CronCreateForm, 'name' | 'schedule' | 'prompt'>): string | null {
  if (!form.name.trim() || !form.schedule.trim() || !form.prompt.trim()) {
    return '请填写必要字段: 名称、调度规则、提示词'
  }
  return null
}

/** 构造 POST /api/cron-engine/tasks 请求体（保留原有字段与秒级 endTime 约定） */
export function buildCronCreatePayload(form: CronCreateForm): Record<string, unknown> {
  const body: Record<string, unknown> = {
    userId: 'admin',
    name: form.name,
    schedule: form.schedule,
    prompt: form.prompt,
    silent: form.silent,
    outputFormat: form.outputFormat,
  }
  if (form.endTime) {
    const ms = new Date(form.endTime).getTime()
    if (!Number.isNaN(ms)) body.endTime = Math.floor(ms / 1000)
  }
  return body
}

/** 构造 PUT /api/cron-engine/tasks/:id 请求体：仅提交发生变化的字段 */
export function buildCronEditUpdates(task: CronEditableTask, form: CronEditForm): Record<string, unknown> {
  const updates: Record<string, unknown> = {}
  if (form.name !== task.name) updates.name = form.name
  if (form.schedule !== task.scheduleRaw) updates.schedule = form.schedule
  if (form.prompt !== task.prompt) updates.prompt = form.prompt
  if (form.silent !== task.silent) updates.silent = form.silent
  if (form.outputFormat !== task.outputFormat) updates.outputFormat = form.outputFormat
  return updates
}

export function getCronTaskTypeLabel(type: CronTaskType): string {
  switch (type) {
    case 'oneTime':
      return '单次执行'
    case 'interval':
      return '间隔执行'
    case 'cron':
      return '循环执行'
  }
}
