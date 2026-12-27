/**
 * 手动立即执行 /toggle → /cron run v2：
 * - finalizeExecution 必传 manualRun:true
 * - 循环任务不多建 pending，执行结束后保留恰好 1 条未来 pending
 */

import Database from 'better-sqlite3'
import { describe, it, expect, beforeEach, vi } from 'vitest'

;(globalThis as unknown as { __db?: Database.Database }).__db = new Database(':memory:')

const { mockExecuteTask, mockFinalize, mockRegisterTask, mockLogSystem } = vi.hoisted(() => ({
  mockExecuteTask: vi.fn(),
  mockFinalize: vi.fn(),
  mockRegisterTask: vi.fn(),
  mockLogSystem: vi.fn(),
}))

vi.mock('../executor', () => ({ executeTask: mockExecuteTask }))
vi.mock('../finalize', async () => {
  const actual = await vi.importActual<typeof import('../finalize')>('../finalize')
  return {
    ...actual,
    finalizeExecution: (...args: Parameters<typeof actual.finalizeExecution>) => {
      mockFinalize(...args)
      return actual.finalizeExecution(...args)
    },
  }
})
vi.mock('../scheduler', () => ({
  getCronEngine: () => ({ registerTask: mockRegisterTask, unregisterTask: vi.fn() }),
}))
vi.mock('../../../config', () => ({
  configManager: {
    getConfig: () => ({ channel: { active: 'qqbot', switcherEnabled: false }, ai: { enabled: false } }),
    onUpdate: vi.fn(),
  },
}))
vi.mock('../../../napcat-ws', () => ({
  napcatWS: { sendAction: vi.fn().mockResolvedValue({ status: 'ok' }) },
}))
vi.mock('../../../logger', () => ({
  logger: { logSystem: mockLogSystem },
}))

import { db } from '../../../db'
import { initCronTables, createTaskWithExecution, getTask, updateTask } from '../../store'
import { findPendingByTask } from '../processor'
import { runTaskNow } from '../run-now'
import { handleCronCommand } from '../../commands'

initCronTables()

beforeEach(() => {
  db.exec('DELETE FROM task_executions')
  db.exec('DELETE FROM cron_logs')
  db.exec('DELETE FROM cron_tasks')
  vi.clearAllMocks()
  mockExecuteTask.mockResolvedValue({
    status: 'success',
    result: '执行完成',
    duration: 12,
    attempts: 1,
    mode: 'reminder',
  })
})

function createIntervalTask() {
  const now = Date.now()
  const task = createTaskWithExecution({
    userId: 'u-run',
    name: '循环任务',
    schedule: 'every 10m',
    prompt: '喝水',
    outputFormat: 'text',
    scheduleType: 'every',
    scheduleCron: null,
    scheduleInterval: 600,
    scheduleAt: null,
    nextRunAt: now + 600_000,
    mode: 'reminder',
    timezone: 'Asia/Shanghai',
    channel: 'qqbot',
    scene: 'private',
    targetId: 'u-run',
    firstExecutionAt: now + 600_000,
  }, now).task!
  updateTask(task.id, { enabled: true })
  return task
}

describe('runTaskNow / /cron run v2', () => {
  it('finalize 传 manualRun:true；循环任务执行后 pending 数仍为 1，不额外多建', async () => {
    const task = createIntervalTask()
    const originalPending = findPendingByTask(task.id)!

    const result = await runTaskNow(task.id)

    expect(result.status).toBe('success')
    expect(mockFinalize).toHaveBeenCalledTimes(1)
    expect(mockFinalize.mock.calls[0][4]).toEqual({ manualRun: true })
    expect(getTask(task.id)!.runCount).toBe(1)
    expect(getTask(task.id)!.status).toBeUndefined()

    const rows = db.prepare(`SELECT status, scheduled_at FROM task_executions WHERE task_id = ? ORDER BY created_at ASC`)
      .all(task.id) as Array<{ status: string; scheduled_at: number }>
    expect(rows).toHaveLength(2)
    expect(rows[0].status).toBe('success')
    expect(rows[1].status).toBe('pending')
    expect(rows[1].scheduled_at).toBe(originalPending.scheduledAt)

    const pendingCount = (db.prepare("SELECT COUNT(*) AS c FROM task_executions WHERE task_id = ? AND status = 'pending'").get(task.id) as { c: number }).c
    expect(pendingCount).toBe(1)
  })

  it('/cron run 命令走同一共享链路，同样不多建 pending', async () => {
    const task = createIntervalTask()
    const output = await handleCronCommand('u-run', ['run', task.id])
    expect(output).toContain('已执行任务「循环任务」')
    expect(output).toContain('执行成功')
    expect(mockFinalize).toHaveBeenCalledTimes(1)
    expect(mockFinalize.mock.calls[0][4]).toEqual({ manualRun: true })
    const active = db.prepare("SELECT COUNT(*) AS c FROM task_executions WHERE task_id = ? AND status IN ('pending','running')").get(task.id) as { c: number }
    expect(active.c).toBe(1)
  })
})
