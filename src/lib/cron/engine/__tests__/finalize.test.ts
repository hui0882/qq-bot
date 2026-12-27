/**
 * 引擎执行后收尾流程（finalize）单元测试
 *
 * 覆盖（Spec 第 8 章 TC-STATE-001 ~ 006 + 手动执行/任务删除边界）：
 * - oneTime 成功 → status=completed + run_count=1 + next_run_at 空 + cron.task_completed
 * - cron/interval 成功 → next_run_at 更新 + run_count+1 + last_run_* 同步 + 新 pending execution
 * - oneTime 失败（429 耗尽）→ status=expired + 失败通知（友好文案）
 * - cron 失败 → status 保持 NULL + notified + 下一条照常调度
 * - interval 到达 endTime → status=expired（原因 endTime）
 * - 任务已删除 → 只写执行记录，不调度不通知（taskDeleted 日志）
 * - manualRun → 仅同步 last_run_* 与 run_count，不改状态不改调度不推送
 *
 * 隔离方案：内存 SQLite 真实执行；mock logger 与 napcatWS。
 */

import Database from 'better-sqlite3'
import { describe, it, expect, beforeEach, vi } from 'vitest'

// 必须在任何 db 访问前设置内存数据库单例
;(globalThis as unknown as { __db?: Database.Database }).__db = new Database(':memory:')

const { mockLogSystem, mockSendAction } = vi.hoisted(() => ({
  mockLogSystem: vi.fn(),
  mockSendAction: vi.fn(),
}))

vi.mock('../../../logger', () => ({
  logger: {
    logSystem: mockLogSystem,
  },
}))

vi.mock('../../../config', () => ({
  configManager: {
    getConfig: () => ({
      channel: { active: 'napcat', switcherEnabled: true },
      tts: { format: 'wav' },
    }),
    onUpdate: vi.fn(),
  },
}))

vi.mock('../../../napcat-ws', () => ({
  napcatWS: {
    sendAction: mockSendAction,
  },
}))

import { db } from '../../../db'
import { initCronTables, initTaskExecutionsTable, createTask, getTask, updateTask } from '../../store'
import { createExecution, getExecution, casRunning, findPendingByTask } from '../processor'
import { finalizeExecution } from '../finalize'
import type { Task, ExecutionResult } from '../types'

// 建表
initCronTables()
initTaskExecutionsTable()

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** 创建 oneTime 任务（at 秒级） */
function createOneTimeTask(atSec: number, overrides: Partial<Parameters<typeof createTask>[0]> = {}): string {
  const task = createTask({
    userId: '10001',
    name: '单次任务',
    schedule: `at ${new Date(atSec * 1000).toISOString()}`,
    prompt: '提醒我喝水',
    channel: 'napcat',
    scene: 'private',
    targetId: '10001',
    ...overrides,
  })
  updateTask(task.id, { scheduleType: 'at', scheduleAt: atSec })
  return task.id
}

/** 创建 cron 任务 */
function createCronTask(expression = '* * * * *'): string {
  const task = createTask({
    userId: '10001',
    name: '循环任务',
    schedule: expression,
    prompt: '报时',
    channel: 'napcat',
    scene: 'private',
    targetId: '10001',
  })
  updateTask(task.id, { scheduleType: 'cron', scheduleCron: expression })
  return task.id
}

/** 创建 interval 任务 */
function createIntervalTask(intervalSec: number, endTime?: number): string {
  const task = createTask({
    userId: '10001',
    name: '间隔任务',
    schedule: `every ${intervalSec}s`,
    prompt: '心跳',
    channel: 'napcat',
    scene: 'private',
    targetId: '10001',
  })
  updateTask(task.id, { scheduleType: 'every', scheduleInterval: intervalSec, endTime })
  return task.id
}

/** 为任务创建一条已抢占（running）的执行记录 */
function createRunningExec(taskId: string, scheduledAt = Date.now()) {
  const row = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(taskId) as {
    id: string
    user_id: string
    name: string
    prompt: string
    tools: string | null
  }
  const scheduleTypeRow = db.prepare('SELECT schedule_type FROM cron_tasks WHERE id = ?').get(taskId) as {
    schedule_type: string
  }
  const typeMap: Record<string, 'oneTime' | 'interval' | 'cron'> = {
    at: 'oneTime',
    every: 'interval',
    cron: 'cron',
  }
  const execId = createExecution({
    taskId,
    userId: row.user_id,
    scheduledAt,
    status: 'pending',
    scheduleType: typeMap[scheduleTypeRow.schedule_type] ?? 'cron',
    taskName: row.name,
    prompt: row.prompt,
    tools: row.tools || undefined,
    outputFormat: 'text',
    attempts: 1,
    maxRetries: 2,
  })
  casRunning(execId, scheduledAt)
  const exec = getExecution(execId)!
  const taskRow = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(taskId) as Record<string, unknown>
  return { exec, task: makeTaskFromRow(taskRow) }
}

/** 从 DB 行构造 engine Task（复用 finalize 的重读路径） */
function makeTaskFromRow(row: Record<string, unknown>): Task {
  const scheduleType = row.schedule_type as string
  const schedule: Task['schedule'] =
    scheduleType === 'at'
      ? { type: 'oneTime', at: row.schedule_at as number }
      : scheduleType === 'every'
        ? { type: 'interval', interval: row.schedule_interval as number }
        : { type: 'cron', expression: (row.schedule_cron as string) || (row.schedule_raw as string) }
  return {
    id: row.id as string,
    userId: row.user_id as string,
    name: row.name as string,
    schedule,
    scheduleRaw: row.schedule_raw as string,
    prompt: row.prompt as string,
    outputFormat: 'text',
    enabled: row.enabled === 1,
    endTime: (row.end_time as number) || undefined,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  }
}

function successResult(duration = 100): ExecutionResult {
  return { status: 'success', result: '任务完成', duration, attempts: 1 }
}

function failedResult(error: string, extra: Partial<ExecutionResult> = {}): ExecutionResult {
  return { status: 'failed', error, duration: 200, attempts: 1, ...extra }
}

/** 统计某任务 pending 执行记录数 */
function countPending(taskId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS c FROM task_executions WHERE task_id = ? AND status = 'pending'")
    .get(taskId) as { c: number }
  return row.c
}

function logCalls(event: string): Array<Record<string, unknown>> {
  return mockLogSystem.mock.calls
    .filter((call) => call[0] === event)
    .map((call) => call[1] as Record<string, unknown>)
}

beforeEach(() => {
  mockLogSystem.mockClear()
  mockSendAction.mockReset()
  mockSendAction.mockResolvedValue({ status: 'ok', message: 'ok' })
})

// ---------------------------------------------------------------------------
// TC-STATE-001 ~ 003：成功路径
// ---------------------------------------------------------------------------

describe('finalizeExecution - 成功路径', () => {
  it('TC-STATE-001: 单次任务执行成功 → status=completed、run_count=1、next_run_at 空、task_completed 日志', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const taskId = createOneTimeTask(nowSec - 60)
    const { exec, task } = createRunningExec(taskId)

    await finalizeExecution(task, exec, successResult())

    const updated = getTask(taskId)!
    expect(updated.status).toBe('completed')
    expect(updated.runCount).toBe(1)
    expect(updated.lastRunStatus).toBe('success')
    expect(updated.lastRunAt).toBeDefined()
    expect(updated.nextRunAt).toBeUndefined()

    const afterExec = getExecution(exec.id)!
    expect(afterExec.status).toBe('success')
    expect(afterExec.result).toBe('任务完成')
    expect(afterExec.completedAt).toBeDefined()

    expect(logCalls('cron.task_completed').length).toBe(1)
    // 成功不推送
    expect(mockSendAction).not.toHaveBeenCalled()
    // 单次任务无下一条
    expect(countPending(taskId)).toBe(0)
  })

  it('TC-STATE-002: cron 任务执行成功 → next_run_at 更新、run_count+1、last_run_* 更新、生成新 pending', async () => {
    const taskId = createCronTask('* * * * *')
    const { exec, task } = createRunningExec(taskId)

    await finalizeExecution(task, exec, successResult())

    const updated = getTask(taskId)!
    expect(updated.status).toBeUndefined() // 循环任务无终态
    expect(updated.runCount).toBe(1)
    expect(updated.lastRunStatus).toBe('success')
    expect(updated.nextRunAt).toBeDefined()
    expect(updated.nextRunAt!).toBeGreaterThan(Date.now() - 1000)

    // 生成新的 pending execution（调度链延续）
    expect(countPending(taskId)).toBe(1)
    const pending = findPendingByTask(taskId)!
    expect(pending.scheduledAt).toBe(updated.nextRunAt)

    // 无终态日志
    expect(logCalls('cron.task_completed').length).toBe(0)
    expect(logCalls('cron.task_expired').length).toBe(0)
  })

  it('TC-STATE-003: interval 任务迟到执行成功 → 从 max(scheduledAt, now) 快进到未来，不链式补跑', async () => {
    const taskId = createIntervalTask(60)
    const scheduledAt = Date.now() - 60_000
    const { exec, task } = createRunningExec(taskId, scheduledAt)
    const before = Date.now()

    await finalizeExecution(task, exec, successResult())

    const updated = getTask(taskId)!
    expect(updated.status).toBeUndefined()
    expect(updated.runCount).toBe(1)
    expect(updated.lastRunStatus).toBe('success')
    expect(updated.nextRunAt!).toBeGreaterThan(before)
    expect(updated.nextRunAt!).toBeLessThanOrEqual(Date.now() + 60_001)
    expect(countPending(taskId)).toBe(1)
    expect(findPendingByTask(taskId)!.scheduledAt).toBe(updated.nextRunAt)
  })
})

// ---------------------------------------------------------------------------
// TC-STATE-004 ~ 005：失败路径
// ---------------------------------------------------------------------------

describe('finalizeExecution - 失败路径', () => {
  it('TC-STATE-004: 单次任务失败（429 耗尽）→ status=expired + 属主收到友好失败通知', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const taskId = createOneTimeTask(nowSec - 60)
    const { exec, task } = createRunningExec(taskId)

    await finalizeExecution(task, exec, failedResult('API 限流 (429)', { rateLimited: true }))

    const updated = getTask(taskId)!
    expect(updated.status).toBe('expired')
    expect(updated.lastRunStatus).toBe('failed')
    expect(updated.lastRunError).toBe('API 限流 (429)')
    expect(updated.runCount).toBe(1)

    // 失败通知：429 友好文案
    expect(mockSendAction).toHaveBeenCalledTimes(1)
    const [action, params] = mockSendAction.mock.calls[0]
    expect(action).toBe('send_msg')
    expect(params.user_id).toBe('10001')
    const text = params.message[0].data.text as string
    expect(text).toContain('单次任务')
    expect(text).toContain('当前使用人数较多，请稍后再试')

    // 日志：execution_failed 带 notified、task_expired、failure_notify
    const failedLogs = logCalls('cron.execution_failed')
    expect(failedLogs.length).toBe(1)
    expect(failedLogs[0].notified).toBe(true)
    expect(logCalls('cron.task_expired').length).toBe(1)
    expect(logCalls('cron.failure_notify').length).toBe(1)
  })

  it('TC-STATE-004b: 单次任务失败（非 429）→ 通知含截断后的错误原因', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const taskId = createOneTimeTask(nowSec - 60)
    const { exec, task } = createRunningExec(taskId)

    const longError = 'E'.repeat(200)
    await finalizeExecution(task, exec, failedResult(longError))

    const text = (mockSendAction.mock.calls[0][1].message[0].data as { text: string }).text
    expect(text).not.toContain('使用人数较多')
    // 错误截断到 100 字
    expect(text.length).toBeLessThanOrEqual('当前定时任务「单次任务」执行失败：'.length + 100 + 3)
    expect(getTask(taskId)!.status).toBe('expired')
  })

  it('TC-STATE-005: 循环任务执行失败 → status 保持 NULL、notified、下一条照常调度', async () => {
    const taskId = createCronTask('* * * * *')
    const { exec, task } = createRunningExec(taskId)

    await finalizeExecution(task, exec, failedResult('网络超时'))

    const updated = getTask(taskId)!
    expect(updated.status).toBeUndefined()
    expect(updated.lastRunStatus).toBe('failed')
    expect(updated.lastRunError).toBe('网络超时')
    // 下一条照常调度
    expect(countPending(taskId)).toBe(1)
    expect(updated.nextRunAt).toBeDefined()

    // 失败通知已发出
    expect(mockSendAction).toHaveBeenCalledTimes(1)
    const failedLogs = logCalls('cron.execution_failed')
    expect(failedLogs.length).toBe(1)
    expect(failedLogs[0].notified).toBe(true)
  })

  it('TC-STATE-006: interval 任务到达 end_time → status=expired、不再调度', async () => {
    const taskId = createIntervalTask(60, Date.now() - 1000)
    const { exec, task } = createRunningExec(taskId, Date.now() - 60_000)

    await finalizeExecution(task, exec, successResult())

    const updated = getTask(taskId)!
    expect(updated.status).toBe('expired')
    expect(updated.nextRunAt).toBeUndefined()
    expect(countPending(taskId)).toBe(0)

    const expiredLogs = logCalls('cron.task_expired')
    expect(expiredLogs.length).toBe(1)
    expect(expiredLogs[0].reason).toBe('end_time')
  })
})

// ---------------------------------------------------------------------------
// 边界：任务删除 / 手动执行 / 暂停任务
// ---------------------------------------------------------------------------

describe('finalizeExecution - 边界场景', () => {
  it('TC-ENGINE-011: markSuccess 不覆盖非 running 终态（cancelled 保持原状 + 冲突日志）', async () => {
    const taskId = createCronTask('* * * * *')
    const { exec, task } = createRunningExec(taskId)

    // 执行记录在执行期间被外部置为 cancelled（如其他实例恢复流程/人工处理）
    db.prepare("UPDATE task_executions SET status = 'cancelled' WHERE id = ?").run(exec.id)

    await finalizeExecution(task, exec, successResult())

    // 终态不被无条件覆盖
    const afterExec = getExecution(exec.id)!
    expect(afterExec.status).toBe('cancelled')
    // 记录冲突日志便于排查
    expect(logCalls('cron.finalize_status_conflict').length).toBe(1)
  })

  it('任务在执行中被删除 → 只写执行记录，不调度下一条、不通知（taskDeleted 日志）', async () => {
    const taskId = createCronTask('* * * * *')
    const { exec, task } = createRunningExec(taskId)

    // 执行期间任务被删除（真实删除流程：先删执行记录再删任务行，引擎内存仍持有 exec 对象）
    db.prepare('DELETE FROM task_executions WHERE task_id = ?').run(taskId)
    db.prepare('DELETE FROM cron_tasks WHERE id = ?').run(taskId)

    await finalizeExecution(task, exec, failedResult('boom'))

    // 不调度、不通知、不更新任务
    expect(mockSendAction).not.toHaveBeenCalled()
    expect(logCalls('cron.task_expired').length).toBe(0)
    const failedLogs = logCalls('cron.execution_failed')
    expect(failedLogs.length).toBe(1)
    expect(failedLogs[0].taskDeleted).toBe(true)
    expect(failedLogs[0].notified).toBe(false)
    expect(failedLogs[0].taskId).toBe(taskId)
  })

  it('manualRun: true → 仅同步 last_run_*/run_count，不改状态、不改调度、不推送', async () => {
    const taskId = createCronTask('* * * * *')
    const { exec, task } = createRunningExec(taskId)

    await finalizeExecution(task, exec, successResult(), 2, { manualRun: true })

    const updated = getTask(taskId)!
    // 状态不变
    expect(updated.status).toBeUndefined()
    // 执行统计已同步
    expect(updated.runCount).toBe(1)
    expect(updated.lastRunStatus).toBe('success')
    // 调度不变：无新增 pending，next_run_at 不动
    expect(countPending(taskId)).toBe(0)
    expect(updated.nextRunAt).toBeUndefined()
    // 不推送
    expect(mockSendAction).not.toHaveBeenCalled()
    // 无终态日志
    expect(logCalls('cron.task_completed').length).toBe(0)
  })

  it('manualRun: true 且失败 → 同步失败统计但不推送不改状态', async () => {
    const taskId = createCronTask('* * * * *')
    const { exec, task } = createRunningExec(taskId)

    await finalizeExecution(task, exec, failedResult('API 限流 (429)', { rateLimited: true }), 2, { manualRun: true })

    const updated = getTask(taskId)!
    expect(updated.status).toBeUndefined()
    expect(updated.lastRunStatus).toBe('failed')
    expect(mockSendAction).not.toHaveBeenCalled()
  })

  it('已暂停（enabled=0）任务失败 → 不推送，但状态同步与终态判定照常', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const taskId = createOneTimeTask(nowSec - 60)
    updateTask(taskId, { enabled: false })
    const { exec, task } = createRunningExec(taskId)

    await finalizeExecution(task, exec, failedResult('boom'))

    expect(getTask(taskId)!.status).toBe('expired')
    expect(mockSendAction).not.toHaveBeenCalled()
    const failedLogs = logCalls('cron.execution_failed')
    expect(failedLogs[0].notified).toBe(false)
  })
})
