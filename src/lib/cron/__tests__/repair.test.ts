/**
 * 启动数据修复（repairCronTasks）单元测试
 *
 * 覆盖（Spec 第 8 章 TC-REPAIR-001 ~ 006）：
 * - schedule_type 错标：从专属字段反推修正（at > every > cron）
 * - 单次任务已过时间且有成功执行 → 补标 completed
 * - 单次任务已过时间但从未执行 → 补标 expired
 * - 幂等：跑两遍第二遍零改动
 * - 专属字段全缺 → 保持原样 + 告警日志
 *
 * 隔离方案：内存 SQLite 真实执行；mock logger。
 */

import Database from 'better-sqlite3'
import { describe, it, expect, beforeEach, vi } from 'vitest'

// 必须在任何 db 访问前设置内存数据库单例
;(globalThis as unknown as { __db?: Database.Database }).__db = new Database(':memory:')

const { mockLogSystem } = vi.hoisted(() => ({
  mockLogSystem: vi.fn(),
}))

vi.mock('../../logger', () => ({
  logger: {
    logSystem: mockLogSystem,
  },
}))

import { db } from '../../db'
import { initCronTables, initTaskExecutionsTable, createTask, updateTask, getTask } from '../store'
import { createExecution, markSuccess } from '../engine/processor'
import { repairCronTasks } from '../repair'

// 建表
initCronTables()
initTaskExecutionsTable()

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** 创建基础任务（默认 cron 类型、无专属字段） */
function createBaseTask(name = '测试任务'): string {
  return createTask({
    userId: '10001',
    name,
    schedule: '0 8 * * *',
    prompt: '提示词',
  }).id
}

/** 为任务插入一条成功执行记录 */
function insertSuccessExecution(taskId: string): void {
  const row = db.prepare('SELECT user_id, name, prompt, schedule_type FROM cron_tasks WHERE id = ?').get(taskId) as {
    user_id: string
    name: string
    prompt: string
    schedule_type: string
  }
  const execId = createExecution({
    taskId,
    userId: row.user_id,
    scheduledAt: Date.now() - 60_000,
    // markSuccess 仅允许 running → success（终态保护，TC-ENGINE-011），
    // 故以 running 状态创建模拟一条真实执行中的记录
    status: 'running',
    scheduleType: 'oneTime',
    taskName: row.name,
    prompt: row.prompt,
    outputFormat: 'text',
    attempts: 1,
    maxRetries: 2,
  })
  markSuccess(execId, '执行成功', 100)
}

/** 统计 repair 修正日志（排除 warn） */
function repairFixLogs(): Array<Record<string, unknown>> {
  return mockLogSystem.mock.calls
    .filter((call) => call[0] === 'cron.repair')
    .map((call) => call[1] as Record<string, unknown>)
    .filter((data) => data.level !== 'warn')
}

function repairWarnLogs(): Array<Record<string, unknown>> {
  return mockLogSystem.mock.calls
    .filter((call) => call[0] === 'cron.repair')
    .map((call) => call[1] as Record<string, unknown>)
    .filter((data) => data.level === 'warn')
}

beforeEach(() => {
  mockLogSystem.mockClear()
})

// ---------------------------------------------------------------------------
// TC-REPAIR-001 / 002：类型反推修正
// ---------------------------------------------------------------------------

describe('repairCronTasks - schedule_type 反推修正', () => {
  it('TC-REPAIR-001: at 错标 cron → 反推修正为 at', () => {
    const taskId = createBaseTask('at错标')
    const atSec = Math.floor(Date.now() / 1000) + 3600
    updateTask(taskId, { scheduleAt: atSec })
    // 此时 schedule_type 仍为 'cron'、schedule_at 有值

    repairCronTasks()

    const task = getTask(taskId)!
    expect(task.scheduleType).toBe('at')
    expect(task.scheduleAt).toBe(atSec)
    expect(repairFixLogs().some((d) => d.taskId === taskId)).toBe(true)
  })

  it('TC-REPAIR-002: every 错标 cron → 反推修正为 every', () => {
    const taskId = createBaseTask('every错标')
    updateTask(taskId, { scheduleInterval: 300 })
    // 此时 schedule_type 仍为 'cron'、schedule_interval 有值

    repairCronTasks()

    expect(getTask(taskId)!.scheduleType).toBe('every')
    expect(repairFixLogs().some((d) => d.taskId === taskId)).toBe(true)
  })

  it('多字段混杂时按优先级 at > every > cron 反推', () => {
    const taskId = createBaseTask('混杂')
    updateTask(taskId, { scheduleAt: Math.floor(Date.now() / 1000) + 60, scheduleInterval: 60 })

    repairCronTasks()

    expect(getTask(taskId)!.scheduleType).toBe('at')
  })

  it('类型正确的任务不被改动', () => {
    const taskId = createBaseTask('正常cron')
    updateTask(taskId, { scheduleCron: '0 8 * * *' })

    repairCronTasks()

    expect(getTask(taskId)!.scheduleType).toBe('cron')
    expect(repairFixLogs().filter((d) => d.taskId === taskId).length).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// TC-REPAIR-003 / 004：单次任务终态补标
// ---------------------------------------------------------------------------

describe('repairCronTasks - 单次任务终态补标', () => {
  it('TC-REPAIR-003: 单次任务已过时间且有成功执行记录 → 补标 completed', () => {
    const taskId = createBaseTask('过期已完成')
    const atSec = Math.floor(Date.now() / 1000) - 3600
    updateTask(taskId, { scheduleType: 'at', scheduleAt: atSec })
    insertSuccessExecution(taskId)

    repairCronTasks()

    expect(getTask(taskId)!.status).toBe('completed')
  })

  it('TC-REPAIR-004: 单次任务已过时间但从未执行 → 补标 expired', () => {
    const taskId = createBaseTask('过期未执行')
    const atSec = Math.floor(Date.now() / 1000) - 3600
    updateTask(taskId, { scheduleType: 'at', scheduleAt: atSec })

    repairCronTasks()

    expect(getTask(taskId)!.status).toBe('expired')
  })

  it('单次任务未到期 → 不补标', () => {
    const taskId = createBaseTask('未到期')
    updateTask(taskId, { scheduleType: 'at', scheduleAt: Math.floor(Date.now() / 1000) + 3600 })

    repairCronTasks()

    expect(getTask(taskId)!.status).toBeUndefined()
  })

  it('毫秒级毒化 schedule_at（旧数据）归一化后仍可正确补标', () => {
    const taskId = createBaseTask('毫秒毒化')
    const atMs = (Math.floor(Date.now() / 1000) - 3600) * 1000
    updateTask(taskId, { scheduleType: 'at', scheduleAt: atMs })

    repairCronTasks()

    // 归一化为秒后已过期且从未执行 → expired
    expect(getTask(taskId)!.status).toBe('expired')
  })
})

// ---------------------------------------------------------------------------
// 间隔任务 endTime 补标
// ---------------------------------------------------------------------------

describe('repairCronTasks - interval endTime 补标', () => {
  it('间隔任务已过 end_time → 补标 expired', () => {
    const taskId = createBaseTask('间隔已截止')
    updateTask(taskId, { scheduleType: 'every', scheduleInterval: 60, endTime: Date.now() - 1000 })

    repairCronTasks()

    expect(getTask(taskId)!.status).toBe('expired')
  })

  it('间隔任务未到 end_time → 不补标', () => {
    const taskId = createBaseTask('间隔进行中')
    updateTask(taskId, { scheduleType: 'every', scheduleInterval: 60, endTime: Date.now() + 3_600_000 })

    repairCronTasks()

    expect(getTask(taskId)!.status).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// TC-REPAIR-005 / 006：幂等与异常输入
// ---------------------------------------------------------------------------

describe('repairCronTasks - 幂等与异常输入', () => {
  it('TC-REPAIR-005: 修复跑两遍，第二遍零改动', () => {
    const atSec = Math.floor(Date.now() / 1000) - 3600

    const t1 = createBaseTask('错标1')
    updateTask(t1, { scheduleAt: atSec + 100 }) // cron 错标 → at

    const t2 = createBaseTask('过期已完成')
    updateTask(t2, { scheduleType: 'at', scheduleAt: atSec })
    insertSuccessExecution(t2)

    const t3 = createBaseTask('过期未执行')
    updateTask(t3, { scheduleType: 'at', scheduleAt: atSec })

    const t4 = createBaseTask('间隔截止')
    updateTask(t4, { scheduleType: 'every', scheduleInterval: 60, endTime: Date.now() - 1000 })

    // 第一遍：修正
    repairCronTasks()
    expect(getTask(t1)!.scheduleType).toBe('at')
    expect(getTask(t2)!.status).toBe('completed')
    expect(getTask(t3)!.status).toBe('expired')
    expect(getTask(t4)!.status).toBe('expired')

    // 第二遍：零改动
    mockLogSystem.mockClear()
    const snapshot = db.prepare('SELECT * FROM cron_tasks ORDER BY id').all()
    repairCronTasks()
    const after = db.prepare('SELECT * FROM cron_tasks ORDER BY id').all()

    expect(after).toEqual(snapshot)
    // 无修正日志（也无 warn）
    expect(mockLogSystem.mock.calls.filter((call) => call[0] === 'cron.repair').length).toBe(0)
  })

  it('TC-REPAIR-006: 专属字段全缺 → 保持原样并输出告警日志', () => {
    const taskId = createBaseTask('全缺')
    // createTask 默认 schedule_type='cron'，但 schedule_cron 为 NULL、其他专属字段全空

    repairCronTasks()

    const task = getTask(taskId)!
    expect(task.scheduleType).toBe('cron') // 保持原样
    expect(task.status).toBeUndefined()

    const warns = repairWarnLogs().filter((d) => d.taskId === taskId)
    expect(warns.length).toBe(1)
    expect(warns[0].reason).toBe('no_schedule_fields')
    expect(warns[0].level).toBe('warn')
  })

  it('已终态（completed/expired）任务不再被补标改动', () => {
    const taskId = createBaseTask('已终态')
    updateTask(taskId, { scheduleType: 'at', scheduleAt: Math.floor(Date.now() / 1000) - 3600, status: 'expired' })

    repairCronTasks()

    expect(getTask(taskId)!.status).toBe('expired')
    expect(repairFixLogs().filter((d) => d.taskId === taskId).length).toBe(0)
  })
})
