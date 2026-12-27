/**
 * Cron API 兼容与字段契约：
 * - GET tasks/detail/logs 清晰返回 mode/timezone/channel/duration 等字段且保留旧字段
 * - PUT 切换调度类型时显式清空旧调度列并重建唯一 pending
 */

import Database from 'better-sqlite3'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

;(globalThis as unknown as { __db?: Database.Database }).__db = new Database(':memory:')

vi.mock('@/lib/cron/engine', () => ({
  getCronEngine: () => ({ registerTask: vi.fn(), unregisterTask: vi.fn() }),
}))
vi.mock('@/lib/logger', () => ({
  logger: { logSystem: vi.fn() },
}))
vi.mock('@/lib/config', () => ({
  configManager: {
    getConfig: () => ({
      channel: { active: 'qqbot', switcherEnabled: false },
      ai: { enabled: true },
      log: { maxEntries: 5000 },
    }),
    onUpdate: vi.fn(),
  },
}))

import { db } from '@/lib/db'
import { initCronTables, createTaskWithExecution } from '@/lib/cron/store'
import { GET as getTasks } from '../tasks/route'
import { GET as getTaskDetail, PUT as updateTaskRoute } from '../tasks/[id]/route'
import { GET as getTaskLogs } from '../tasks/[id]/logs/route'

initCronTables()

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-27T00:00:00Z'))
  db.exec('DELETE FROM task_executions')
  db.exec('DELETE FROM cron_tasks')
})

afterEach(() => {
  vi.useRealTimers()
})

function createIntervalTask() {
  const now = Date.now()
  return createTaskWithExecution({
    userId: 'api-user',
    name: '接口字段任务',
    schedule: 'every 10m',
    prompt: '检查',
    outputFormat: 'text',
    scheduleType: 'every',
    scheduleInterval: 600,
    scheduleCron: null,
    scheduleAt: null,
    nextRunAt: now + 600_000,
    mode: 'agent',
    timezone: 'Asia/Shanghai',
    channel: 'qqbot',
    scene: 'private',
    targetId: 'api-user',
    firstExecutionAt: now + 600_000,
  }, now).task!
}

describe('Cron API v2 字段与更新清理', () => {
  it('GET tasks/detail/logs 返回 mode/timezone/channel/scene/duration，同时保留旧字段', async () => {
    const task = createIntervalTask()
    const pendingId = (db.prepare("SELECT id FROM task_executions WHERE task_id = ? AND status = 'pending'").get(task.id) as { id: string }).id
    // 追加一条已成功执行记录，验证 duration 与 camel/snake 双字段
    db.prepare(`
      INSERT INTO task_executions (
        id, task_id, user_id, scheduled_at, status, schedule_type, task_name,
        prompt, output_format, mode, timezone, channel, scene, target_id,
        silent, result, duration, attempts, max_retries, created_at, completed_at
      ) VALUES ('done-1', ?, 'api-user', ?, 'success', 'interval', '接口字段任务',
        '检查', 'text', 'reminder', 'Asia/Shanghai', 'napcat', 'group', 'g-1',
        0, 'ok', 321, 1, 2, ?, ?)
    `).run(task.id, Date.now() - 1000, Date.now() - 2000, Date.now())

    const listRes = await (await getTasks(new Request('http://localhost/api/cron-engine/tasks?userId=api-user'))).json()
    expect(listRes.success).toBe(true)
    expect(listRes.data[0]).toMatchObject({
      id: task.id,
      scheduleType: 'every',
      mode: 'agent',
      timezone: 'Asia/Shanghai',
      channel: 'qqbot',
      scene: 'private',
    })
    expect(listRes.data[0].scheduleRaw).toBe('every 10m')

    const detailRes = await (await getTaskDetail(new Request('http://localhost/x'), {
      params: Promise.resolve({ id: task.id }),
    })).json()
    expect(detailRes.success).toBe(true)
    expect(detailRes.data.task).toMatchObject({
      mode: 'agent', timezone: 'Asia/Shanghai', channel: 'qqbot',
    })
    const done = detailRes.data.executions.find((e: { id: string }) => e.id === 'done-1')
    expect(done).toMatchObject({
      duration: 321,
      mode: 'reminder',
      timezone: 'Asia/Shanghai',
      channel: 'napcat',
      scene: 'group',
      targetId: 'g-1',
      outputFormat: 'text',
    })

    const logsRes = await (await getTaskLogs(new Request('http://localhost/x'), {
      params: Promise.resolve({ id: task.id }),
    })).json()
    expect(logsRes.success).toBe(true)
    const doneRow = logsRes.data.find((r: { id: string }) => r.id === 'done-1')
    expect(doneRow.duration).toBe(321)
    expect(doneRow.taskId).toBe(task.id)
    expect(doneRow.task_id).toBe(task.id)
    expect(doneRow.mode).toBe('reminder')
    expect(doneRow.channel).toBe('napcat')

    // pending 仍存在
    expect(pendingId).toBeTruthy()
  })

  it('D1: detail/logs 统一返回 snake_case 旧字段 + camelCase 新字段，并用 null 保留缺失值不丢键', async () => {
    const task = createIntervalTask()
    const pendingRaw = db.prepare("SELECT * FROM task_executions WHERE task_id = ? AND status = 'pending'").get(task.id) as Record<string, any>
    expect(pendingRaw).toBeDefined()

    // 构造一条失败记录：result = NULL、error 非空、duration 非空
    db.prepare(`
      INSERT INTO task_executions (
        id, task_id, user_id, scheduled_at, started_at, completed_at,
        status, schedule_type, task_name, prompt, tools, output_format,
        mode, timezone, channel, scene, target_id, silent,
        result, error, duration, attempts, max_retries, created_at
      ) VALUES (
        'failed-1', ?, 'api-user', ?, ?, ?,
        'failed', 'interval', '接口字段任务', '检查', NULL, 'text',
        'agent', 'Asia/Shanghai', 'qqbot', 'private', 'api-user', 1,
        NULL, ?, 456, 3, 2, ?
      )
    `).run(
      task.id,
      Date.now() - 1000,
      Date.now() - 3000,
      Date.now() - 2000,
      JSON.stringify({ code: 'EXECUTION_FAILED', message: '上游失败', retryable: false }),
      Date.now() - 4000,
    )

    const detailRes = await (await getTaskDetail(new Request('http://localhost/x'), {
      params: Promise.resolve({ id: task.id }),
    })).json()
    const logsRes = await (await getTaskLogs(new Request('http://localhost/x'), {
      params: Promise.resolve({ id: task.id }),
    })).json()

    expect(detailRes.success).toBe(true)
    expect(logsRes.success).toBe(true)

    const detailExecutions = detailRes.data.executions as Array<Record<string, any>>
    const logExecutions = logsRes.data as Array<Record<string, any>>
    const detailPending = detailExecutions.find((e) => e.id === pendingRaw.id)!
    const detailFailed = detailExecutions.find((e) => e.id === 'failed-1')!
    const logPending = logExecutions.find((e) => e.id === pendingRaw.id)!
    const logFailed = logExecutions.find((e) => e.id === 'failed-1')!

    // 两个端点走统一序列化：同一条 DB 记录返回完全一致的结构
    expect(detailPending).toEqual(logPending)
    expect(detailFailed).toEqual(logFailed)

    // 旧 snake_case 字段完整存在（含原始 null）
    for (const key of [
      'task_id', 'user_id', 'scheduled_at', 'started_at', 'completed_at',
      'schedule_type', 'task_name', 'prompt', 'tools', 'output_format',
      'mode', 'timezone', 'channel', 'scene', 'target_id', 'silent',
      'result', 'error', 'duration', 'attempts', 'max_retries', 'created_at',
    ]) {
      expect(Object.prototype.hasOwnProperty.call(detailPending, key)).toBe(true)
      expect(Object.prototype.hasOwnProperty.call(detailFailed, key)).toBe(true)
    }

    // pending：旧字段 + 新 camelCase 并存；null 值必须保留为 null，JSON 中不能丢键
    expect(detailPending).toMatchObject({
      task_id: task.id,
      user_id: 'api-user',
      scheduled_at: pendingRaw.scheduled_at,
      started_at: null,
      completed_at: null,
      schedule_type: 'every',
      task_name: '接口字段任务',
      output_format: 'text',
      max_retries: 2,
      created_at: pendingRaw.created_at,
      result: null,
      error: null,
      duration: null,
      taskId: task.id,
      userId: 'api-user',
      scheduledAt: pendingRaw.scheduled_at,
      startedAt: null,
      completedAt: null,
      scheduleType: 'every',
      taskName: '接口字段任务',
      outputFormat: 'text',
      maxRetries: 2,
      createdAt: pendingRaw.created_at,
      mode: 'agent',
      timezone: 'Asia/Shanghai',
      channel: 'qqbot',
      scene: 'private',
      targetId: 'api-user',
      silent: false,
      tools: null,
    })
    expect(Object.prototype.hasOwnProperty.call(detailPending, 'duration')).toBe(true)
    expect(detailPending.duration).toBeNull()
    expect(detailPending.result).toBeNull()
    expect(detailPending.error).toBeNull()

    // failed：DB result 为 NULL，旧 result 键与新 Failed 字段均不得丢失
    expect(detailFailed).toMatchObject({
      task_id: task.id,
      user_id: 'api-user',
      schedule_type: 'interval',
      task_name: '接口字段任务',
      output_format: 'text',
      max_retries: 2,
      duration: 456,
      attempts: 3,
      result: null,
      error: '上游失败',
      errorInfo: { code: 'EXECUTION_FAILED', message: '上游失败', retryable: false },
      taskId: task.id,
      userId: 'api-user',
      scheduleType: 'interval',
      taskName: '接口字段任务',
      outputFormat: 'text',
      maxRetries: 2,
      startedAt: expect.any(Number),
      completedAt: expect.any(Number),
      targetId: 'api-user',
      silent: true,
    })
    expect(Object.prototype.hasOwnProperty.call(detailFailed, 'result')).toBe(true)
    expect(detailFailed.result).toBeNull()
    expect(Object.prototype.hasOwnProperty.call(detailFailed, 'started_at')).toBe(true)
    expect(detailFailed.startedAt).toBe(detailFailed.started_at)
    expect(detailFailed.completedAt).toBe(detailFailed.completed_at)
  })

  it('PUT 从 interval 切到 oneTime：旧 schedule_interval/cron 置 NULL，重建唯一 pending', async () => {
    const task = createIntervalTask()
    const res = await updateTaskRoute(new Request('http://localhost/x', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        schedule_type: 'oneTime',
        schedule_config: { at: '2026-12-28 08:00' },
        output_format: 'voice',
        mode: 'reminder',
      }),
    }), { params: Promise.resolve({ id: task.id }) })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.data).toMatchObject({
      mode: 'reminder',
      timezone: 'Asia/Shanghai',
      outputFormat: 'voice',
      scheduleType: 'at',
    })

    const row = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(task.id) as Record<string, unknown>
    expect(row.schedule_type).toBe('at')
    expect(row.schedule_interval).toBeNull()
    expect(row.schedule_cron).toBeNull()
    expect(row.schedule_at).toBe(Date.UTC(2026, 11, 28, 0, 0, 0) / 1000)

    const pending = db.prepare("SELECT * FROM task_executions WHERE task_id = ? AND status = 'pending'").all(task.id) as Array<Record<string, unknown>>
    expect(pending).toHaveLength(1)
    expect(pending[0].mode).toBe('reminder')
    expect(pending[0].output_format).toBe('voice')
  })
})
