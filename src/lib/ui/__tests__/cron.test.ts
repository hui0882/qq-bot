import { describe, expect, it } from 'vitest'
import {
  buildCronCreatePayload,
  buildCronEditUpdates,
  cronToReadableLocal,
  filterCronTasks,
  formatCronSchedule,
  formatTaskDuration,
  formatTaskTime,
  getCronCardTimeLine,
  getCronTaskStatus,
  getCronTaskStatusMeta,
  getCronTaskType,
  getCronTaskTypeLabel,
  getExecutionScheduledAt,
  getExecutionStatusMeta,
  isOneTimeCronTask,
  isTerminalCronTask,
  summarizeCronTasks,
  validateCronCreateForm,
  type CronTaskLike,
} from '@/lib/ui/cron'

describe('cronToReadableLocal', () => {
  it('每 N 分钟', () => {
    expect(cronToReadableLocal('*/15 * * * *')).toBe('每 15 分钟')
  })

  it('每 N 小时', () => {
    expect(cronToReadableLocal('0 */3 * * *')).toBe('每 3 小时')
  })

  it('每天固定时间并补零', () => {
    expect(cronToReadableLocal('5 9 * * *')).toBe('每天 09:05')
  })

  it('每周固定时间（单个与逗号列表）', () => {
    expect(cronToReadableLocal('30 8 * * 1')).toBe('每周一 08:30')
    expect(cronToReadableLocal('0 20 * * 1,3,5')).toBe('每周一/周三/周五 20:00')
    expect(cronToReadableLocal('0 20 * * 7')).toBe('每周日 20:00')
  })

  it('每月 / 每年固定时间', () => {
    expect(cronToReadableLocal('30 9 15 * *')).toBe('每月 15 日 09:30')
    expect(cronToReadableLocal('0 0 1 6 *')).toBe('每年 6 月 1 日 00:00')
  })

  it('非 5 位表达式或无法识别时兜底返回原表达式', () => {
    expect(cronToReadableLocal('every 5m')).toBe('every 5m')
    expect(cronToReadableLocal('  ')).toBe('')
    expect(cronToReadableLocal('1 2 3 4 5')).toBe('1 2 3 4 5')
  })
})

describe('任务类型与状态映射', () => {
  const base = { scheduleRaw: 'x', enabled: true }

  it('getCronTaskType 将旧 scheduleType 映射为类型', () => {
    expect(getCronTaskType({ scheduleType: 'at' })).toBe('oneTime')
    expect(getCronTaskType({ scheduleType: 'every' })).toBe('interval')
    expect(getCronTaskType({ scheduleType: 'cron' })).toBe('cron')
    expect(getCronTaskType({})).toBe('cron')
    expect(getCronTaskTypeLabel('oneTime')).toBe('单次执行')
    expect(getCronTaskTypeLabel('interval')).toBe('间隔执行')
    expect(getCronTaskTypeLabel('cron')).toBe('循环执行')
    expect(isOneTimeCronTask({ scheduleType: 'at' })).toBe(true)
    expect(isOneTimeCronTask({ scheduleType: 'cron' })).toBe(false)
  })

  it('终态 status 优先于 enabled 与类型', () => {
    expect(getCronTaskStatus({ ...base, scheduleType: 'at', enabled: false, status: 'completed' })).toBe('completed')
    expect(getCronTaskStatus({ ...base, scheduleType: 'cron', status: 'expired' })).toBe('expired')
  })

  it('未启用为 paused；启用单次为 pending；启用循环为 active', () => {
    expect(getCronTaskStatus({ ...base, enabled: false, scheduleType: 'cron' })).toBe('paused')
    expect(getCronTaskStatus({ ...base, scheduleType: 'at' })).toBe('pending')
    expect(getCronTaskStatus({ ...base, scheduleType: 'cron' })).toBe('active')
  })

  it('getCronTaskStatusMeta 提供中文标签、色调与终态标记', () => {
    expect(getCronTaskStatusMeta({ enabled: true, scheduleType: 'cron' })).toEqual({ label: '活跃', tone: 'success', terminal: false })
    expect(getCronTaskStatusMeta({ enabled: false, scheduleType: 'cron' })).toEqual({ label: '已暂停', tone: 'warning', terminal: false })
    expect(getCronTaskStatusMeta({ enabled: true, scheduleType: 'at' })).toEqual({ label: '待执行', tone: 'accent', terminal: false })
    expect(getCronTaskStatusMeta({ enabled: true, scheduleType: 'at', status: 'completed' })).toEqual({ label: '已完成', tone: 'default', terminal: true })
    expect(isTerminalCronTask({ enabled: true, scheduleType: 'cron', status: 'expired' })).toBe(true)
    expect(isTerminalCronTask({ enabled: true, scheduleType: 'cron' })).toBe(false)
  })

  it('getExecutionStatusMeta 映射执行状态', () => {
    expect(getExecutionStatusMeta('success')).toEqual({ label: '成功', tone: 'success' })
    expect(getExecutionStatusMeta('failed')).toEqual({ label: '失败', tone: 'danger' })
    expect(getExecutionStatusMeta('running')).toEqual({ label: '执行中', tone: 'accent' })
    expect(getExecutionStatusMeta('cancelled')).toEqual({ label: '已取消', tone: 'default' })
    expect(getExecutionStatusMeta('weird')).toEqual({ label: 'weird', tone: 'default' })
    expect(getExecutionStatusMeta(undefined)).toEqual({ label: '未知', tone: 'default' })
  })
})

describe('时间 / 调度 / 耗时格式化', () => {
  it('formatTaskTime 输出 YYYY-MM-DD HH:mm:ss，空值返回 -', () => {
    const ts = new Date(2026, 11, 26, 8, 5, 9).getTime()
    expect(formatTaskTime(ts)).toBe('2026-12-26 08:05:09')
    expect(formatTaskTime(undefined)).toBe('-')
    expect(formatTaskTime(NaN)).toBe('-')
  })

  it('formatTaskDuration 毫秒 / 秒', () => {
    expect(formatTaskDuration(425)).toBe('425ms')
    expect(formatTaskDuration(1500)).toBe('1.5s')
    expect(formatTaskDuration(0)).toBe('-')
    expect(formatTaskDuration(undefined)).toBe('-')
  })

  it('formatCronSchedule 覆盖单次 / cron / 间隔', () => {
    const at = new Date(2026, 0, 2, 15, 30, 0).getTime()
    expect(formatCronSchedule({ scheduleRaw: 'at 15:30', scheduleType: 'at', scheduleAt: at, enabled: true }))
      .toBe('单次执行: 2026-01-02 15:30:00')
    expect(formatCronSchedule({ scheduleRaw: 'at 15:30', scheduleType: 'at', enabled: true })).toBe('单次: at 15:30')
    expect(formatCronSchedule({ scheduleRaw: '0 9 * * *', scheduleType: 'cron', scheduleCron: '0 9 * * *', enabled: true })).toBe('每天 09:00')
    expect(formatCronSchedule({ scheduleRaw: 'every 5m', scheduleType: 'every', scheduleInterval: 300, enabled: true })).toBe('每 5 分钟')
    expect(formatCronSchedule({ scheduleRaw: 'every 2h', scheduleType: 'every', scheduleInterval: 7200, enabled: true })).toBe('每 2 小时')
    expect(formatCronSchedule({ scheduleRaw: 'every 1d', scheduleType: 'every', scheduleInterval: 86400, enabled: true })).toBe('每 1 天')
    expect(formatCronSchedule({ scheduleRaw: 'every ??', scheduleType: 'evening', enabled: true })).toBe('every ??')
  })

  it('getCronCardTimeLine 根据状态输出时间行', () => {
    const ts = new Date(2026, 0, 2, 3, 4, 5).getTime()
    expect(getCronCardTimeLine({ scheduleRaw: 'x', scheduleType: 'at', enabled: true, status: 'completed', lastRunAt: ts }))
      .toBe('完成时间: 2026-01-02 03:04:05')
    expect(getCronCardTimeLine({ scheduleRaw: 'x', scheduleType: 'cron', enabled: true, status: 'expired', lastRunAt: ts }))
      .toBe('过期时间: 2026-01-02 03:04:05')
    expect(getCronCardTimeLine({ scheduleRaw: 'x', scheduleType: 'cron', enabled: true, nextRunAt: ts }))
      .toBe('下次执行: 2026-01-02 03:04:05')
    expect(getCronCardTimeLine({ scheduleRaw: 'x', scheduleType: 'cron', enabled: false, nextRunAt: ts })).toBe('')
    expect(getCronCardTimeLine({ scheduleRaw: 'x', scheduleType: 'at', enabled: true, nextRunAt: ts })).toBe('')
  })
})

describe('列表筛选与统计', () => {
  const tasks: Pick<CronTaskLike, 'status' | 'enabled' | 'scheduleType' | 'scheduleRaw'>[] = [
    { scheduleRaw: 'a', scheduleType: 'at', enabled: true },
    { scheduleRaw: 'b', scheduleType: 'cron', enabled: true },
    { scheduleRaw: 'c', scheduleType: 'every', enabled: false },
    { scheduleRaw: 'd', scheduleType: 'at', enabled: true, status: 'completed' },
    { scheduleRaw: 'e', scheduleType: 'cron', enabled: true, status: 'expired' },
  ]

  it('filterCronTasks 按标签页筛选', () => {
    expect(filterCronTasks(tasks, 'all')).toHaveLength(5)
    expect(filterCronTasks(tasks, 'oneTime')).toHaveLength(2)
    expect(filterCronTasks(tasks, 'cron')).toHaveLength(2)
    expect(filterCronTasks(tasks, 'interval')).toHaveLength(1)
  })

  it('summarizeCronTasks 汇总各状态数量', () => {
    expect(summarizeCronTasks(tasks)).toEqual({
      total: 5,
      active: 1,
      paused: 1,
      pending: 1,
      completed: 1,
      expired: 1,
    })
  })
})

describe('表单校验与负载构建', () => {
  it('validateCronCreateForm 校验必填字段', () => {
    expect(validateCronCreateForm({ name: '', schedule: '0 9 * * *', prompt: 'hi' })).toContain('请填写必要字段')
    expect(validateCronCreateForm({ name: 'n', schedule: '  ', prompt: 'hi' })).not.toBeNull()
    expect(validateCronCreateForm({ name: 'n', schedule: '0 9 * * *', prompt: 'hi' })).toBeNull()
  })

  it('buildCronCreatePayload 保留 userId=admin、字段与秒级 endTime', () => {
    const payload = buildCronCreatePayload({
      name: '每日提醒',
      schedule: '0 9 * * *',
      prompt: '早上好',
      silent: true,
      outputFormat: 'text',
      endTime: '2026-12-26T10:30',
    })
    expect(payload).toMatchObject({
      userId: 'admin',
      name: '每日提醒',
      schedule: '0 9 * * *',
      prompt: '早上好',
      silent: true,
      outputFormat: 'text',
      endTime: Math.floor(new Date('2026-12-26T10:30').getTime() / 1000),
    })
  })

  it('buildCronCreatePayload 在 endTime 为空或非法时省略该字段', () => {
    const withoutEnd = buildCronCreatePayload({ name: 'n', schedule: 's', prompt: 'p', silent: false, outputFormat: 'text', endTime: '' })
    expect(withoutEnd).not.toHaveProperty('endTime')
    const invalidEnd = buildCronCreatePayload({ name: 'n', schedule: 's', prompt: 'p', silent: false, outputFormat: 'text', endTime: 'not-a-date' })
    expect(invalidEnd).not.toHaveProperty('endTime')
  })

  it('buildCronEditUpdates 仅提交变化字段', () => {
    const task = { name: 'A', scheduleRaw: '0 9 * * *', prompt: 'p', silent: false, outputFormat: 'text' }
    expect(buildCronEditUpdates(task, { name: 'A', schedule: '0 9 * * *', prompt: 'p', silent: false, outputFormat: 'text' })).toEqual({})
    expect(buildCronEditUpdates(task, { name: 'B', schedule: '0 10 * * *', prompt: 'p2', silent: true, outputFormat: 'voice' })).toEqual({
      name: 'B',
      schedule: '0 10 * * *',
      prompt: 'p2',
      silent: true,
      outputFormat: 'voice',
    })
    expect(buildCronEditUpdates(task, { ...task, name: 'C', schedule: task.scheduleRaw, prompt: task.prompt, silent: false, outputFormat: 'text' })).toEqual({ name: 'C' })
  })

  it('getExecutionScheduledAt 同时兼容 camelCase 与 snake_case', () => {
    expect(getExecutionScheduledAt({ scheduledAt: 123 })).toBe(123)
    expect(getExecutionScheduledAt({ scheduled_at: 456 })).toBe(456)
    expect(getExecutionScheduledAt({ scheduledAt: 789, scheduled_at: 456 })).toBe(789)
    expect(getExecutionScheduledAt({})).toBeUndefined()
  })
})
