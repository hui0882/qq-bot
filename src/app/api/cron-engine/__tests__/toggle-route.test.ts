/**
 * POST /api/cron-engine/tasks/[id]/toggle 回归：
 * 启用时只生成一条 pending，不再因 registerTask + route 双写产生重复
 */

import Database from 'better-sqlite3'
import { describe, it, expect, beforeEach, vi } from 'vitest'

;(globalThis as unknown as { __db?: Database.Database }).__db = new Database(':memory:')

const { mockRegisterTask, mockUnregisterTask } = vi.hoisted(() => ({
  mockRegisterTask: vi.fn(),
  mockUnregisterTask: vi.fn(),
}))

vi.mock('@/lib/cron/engine', () => ({
  getCronEngine: () => ({
    registerTask: mockRegisterTask,
    unregisterTask: mockUnregisterTask,
  }),
}))

import { db } from '@/lib/db'
import { initCronTables, createTaskWithExecution, updateTask } from '@/lib/cron/store'
import { POST } from '../tasks/[id]/toggle/route'

initCronTables()

beforeEach(() => {
  db.exec('DELETE FROM task_executions')
  db.exec('DELETE FROM cron_logs')
  db.exec('DELETE FROM cron_tasks')
  vi.clearAllMocks()
})

function createTask(enabled: boolean) {
  const now = Date.now()
  const task = createTaskWithExecution({
    userId: 'u-toggle',
    name: '切换任务',
    schedule: 'every 10m',
    prompt: '提醒',
    outputFormat: 'text',
    scheduleType: 'every',
    scheduleInterval: 600,
    scheduleCron: null,
    scheduleAt: null,
    nextRunAt: now + 600_000,
    mode: 'reminder',
    timezone: 'Asia/Shanghai',
    channel: 'napcat',
    scene: 'private',
    targetId: 'u-toggle',
    firstExecutionAt: now + 600_000,
  }, now).task!
  updateTask(task.id, { enabled })
  return task
}

describe('toggle route v2', () => {
  it('启用时即使已有 pending 也只保留一条（createExecution 幂等 + 先建后注册）', async () => {
    const task = createTask(false)
    // 模拟历史遗留 pending 未被取消
    const existingPending = db.prepare("SELECT id FROM task_executions WHERE task_id = ? AND status = 'pending'").get(task.id) as { id: string }
    expect(existingPending).toBeDefined()

    const res = await POST(new Request('http://localhost/api/cron-engine/tasks/x/toggle', { method: 'POST' }), {
      params: Promise.resolve({ id: task.id }),
    })
    const body = await res.json()

    expect(body).toMatchObject({ success: true, data: { enabled: true } })
    expect(mockRegisterTask).toHaveBeenCalledTimes(1)
    const pending = db.prepare("SELECT COUNT(*) AS c FROM task_executions WHERE task_id = ? AND status = 'pending'").get(task.id) as { c: number }
    expect(pending.c).toBe(1)
  })

  it('暂停会取消 pending 并注销引擎；再次启用后恢复恰好 1 条 pending', async () => {
    const task = createTask(true)
    const req = () => new Request('http://localhost/x', { method: 'POST' })

    const disabled = await (await POST(req(), { params: Promise.resolve({ id: task.id }) })).json()
    expect(disabled.data.enabled).toBe(false)
    expect(mockUnregisterTask).toHaveBeenCalledWith(task.id)
    let pending = db.prepare("SELECT COUNT(*) AS c FROM task_executions WHERE task_id = ? AND status = 'pending'").get(task.id) as { c: number }
    expect(pending.c).toBe(0)

    const enabled = await (await POST(req(), { params: Promise.resolve({ id: task.id }) })).json()
    expect(enabled.data.enabled).toBe(true)
    pending = db.prepare("SELECT COUNT(*) AS c FROM task_executions WHERE task_id = ? AND status = 'pending'").get(task.id) as { c: number }
    expect(pending.c).toBe(1)
  })
})
