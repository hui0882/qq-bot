/**
 * 定时任务 v2 强契约核心回归（完全离线、内存 SQLite）
 *
 * 覆盖：
 * - once（in 5m / 2h / 1d、过去时间拒绝）
 * - recurring（cron / every 最小 1m、无下一次匹配报错不退化 7 天）
 * - Asia/Shanghai 时区解析（不依赖宿主时区）
 * - 事务创建 + 5 分钟同名同规则幂等 + 显式 idempotency_key
 * - 部分唯一索引封死双 active
 * - SQLite lease 互斥/过期接管
 * - 18 小时宕机恢复仅生成 1 条未来 pending（快进 max(scheduledAt, now)）
 */

import Database from 'better-sqlite3'
import { describe, it, expect, beforeEach } from 'vitest'

;(globalThis as unknown as { __db?: Database.Database }).__db = new Database(':memory:')

import { db } from '../../db'
import {
  initCronTables,
  createTaskWithExecution,
  getTask,
  getUserTasks,
  updateTask,
  refreshPendingExecutionSnapshot,
} from '../store'
import {
  parseSchedule,
  parseAtFormat,
  parseEveryFormat,
  calculateNextCron,
  validateSchedule,
  CronValidationError,
} from '../parser'
import {
  createExecution,
  findPendingByTask,
  getExecution,
  markSkipped,
  casRunning,
} from '../engine/processor'
import { recover } from '../engine/recovery'
import { PreFetchBuffer } from '../engine/buffer'
import { acquireOrRenewLease, getLease, releaseLease } from '../engine/lease'
import { rowToEngineTask } from '../engine/row-to-task'

const NOW_MS = Date.UTC(2026, 11, 27, 0, 0, 0) // 2026-12-27 08:00 Asia/Shanghai
const NOW_SEC = Math.floor(NOW_MS / 1000)

beforeEach(() => {
  initCronTables()
  db.exec('DELETE FROM task_executions')
  db.exec('DELETE FROM cron_logs')
  db.exec('DELETE FROM cron_tasks')
  db.exec('DELETE FROM cron_leases')
})

function createIntervalTask(userId: string, name: string, nextAt: number, opts: Partial<Parameters<typeof createTaskWithExecution>[0]> = {}) {
  return createTaskWithExecution({
    userId,
    name,
    schedule: 'every 10m',
    prompt: '喝水提醒',
    outputFormat: 'text',
    scheduleType: 'every',
    scheduleCron: null,
    scheduleInterval: 600,
    scheduleAt: null,
    nextRunAt: nextAt,
    mode: 'reminder',
    timezone: 'Asia/Shanghai',
    channel: 'qqbot',
    scene: 'private',
    targetId: userId,
    maxRetries: 2,
    firstExecutionAt: nextAt,
    maxTasks: 20,
    ...opts,
  }, nextAt)
}

describe('v2 强契约解析', () => {
  it('once 原生支持 in 5m / in 2h / in 1d 并换算为绝对未来时间', () => {
    const in5m = parseSchedule('in 5m', { now: NOW_MS, timezone: 'Asia/Shanghai' })
    expect(in5m).toMatchObject({ type: 'at', trigger: 'once', source: 'relative' })
    expect(in5m.at).toBe(NOW_SEC + 300)

    const in2h = parseSchedule('in 2h', { now: NOW_MS, timezone: 'Asia/Shanghai' })
    expect(in2h.at).toBe(NOW_SEC + 7200)

    const in1d = parseSchedule('once in 1d', { now: NOW_MS, timezone: 'Asia/Shanghai' })
    expect(in1d.at).toBe(NOW_SEC + 86400)
  })

  it('once 明确过去时间返回结构化 PAST_TIME，不落库也不返回成功', () => {
    const result = validateSchedule('at 2026-12-27 07:59', { now: NOW_MS, timezone: 'Asia/Shanghai' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('PAST_TIME')
      expect(result.error.message).toContain('已过去')
    }
    expect(() => parseAtFormat('2026-12-27 07:59', { now: NOW_MS, timezone: 'Asia/Shanghai' }))
      .toThrow(CronValidationError)
  })

  it('Asia/Shanghai 默认时区固定 +8：2026-12-28 08:00 对应 00:00 UTC', () => {
    const parsed = parseSchedule('at 2026-12-28 08:00', { now: NOW_MS })
    expect(parsed.timezone).toBe('Asia/Shanghai')
    expect(parsed.at).toBe(Date.UTC(2026, 11, 28, 0, 0, 0) / 1000)

    const explicitTz = parseAtFormat('2026-12-28 08:00', {
      now: NOW_MS,
      timezone: 'America/New_York',
    })
    expect(explicitTz.timezone).toBe('America/New_York')
    expect(explicitTz.at).toBe(Date.parse('2026-12-28T08:00:00-05:00') / 1000)
  })

  it('recurring 支持 5 位 cron 与 every N(m|h|d)，最小 1 分钟', () => {
    expect(parseSchedule('0 9 * * *')).toMatchObject({
      type: 'cron',
      trigger: 'recurring',
      cron: '0 9 * * *',
      timezone: 'Asia/Shanghai',
    })
    expect(parseSchedule('recurring every 2h')).toMatchObject({
      type: 'every',
      trigger: 'recurring',
      interval: 7200,
    })
    expect(() => parseEveryFormat('30s')).toThrow('无效的 every 间隔格式')
    expect(() => parseEveryFormat('0m')).toThrow('间隔值必须大于 0')
    expect(parseEveryFormat('1m').interval).toBe(60)
  })

  it('calculateNextCron 按 Asia/Shanghai 找到准确下一次，不依赖宿主机时区', () => {
    // 2026-12-27 08:00:00 Asia/Shanghai → 下一次每天 09:00 是 09:00(+08) = 01:00 UTC
    const next = calculateNextCron('0 9 * * *', Math.floor(Date.parse('2026-12-27T00:00:00Z') / 1000), 'Asia/Shanghai')
    expect(next).toBe(Date.parse('2026-12-27T01:00:00Z') / 1000)
  })

  it('calculateNextCron 找不到合理匹配时明确报 NO_NEXT_MATCH，不退化 now+7 天', () => {
    let caught: unknown
    try {
      calculateNextCron('0 0 31 2 *', Math.floor(Date.parse('2026-01-01T00:00:00Z') / 1000), 'Asia/Shanghai')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(CronValidationError)
    expect((caught as CronValidationError).code).toBe('NO_NEXT_MATCH')
  })
})

describe('v2 store 原子创建/幂等/唯一索引', () => {
  it('createTaskWithExecution 在同一事务写入完整字段与首条 pending', () => {
    const future = NOW_MS + 600_000
    const result = createIntervalTask('u1', '喝水', future)
    expect(result.created).toBe(true)
    expect(result.task).toMatchObject({
      userId: 'u1',
      name: '喝水',
      scheduleType: 'every',
      scheduleInterval: 600,
      mode: 'reminder',
      timezone: 'Asia/Shanghai',
      channel: 'qqbot',
      scene: 'private',
      targetId: 'u1',
      nextRunAt: future,
    })
    const pending = findPendingByTask(result.task!.id)
    expect(pending?.scheduledAt).toBe(future)
  })

  it('5 分钟窗口内同用户同名同规则任务返回既有任务，不重复创建', () => {
    const future = NOW_MS + 600_000
    const first = createIntervalTask('u1', '喝水', future)
    const second = createIntervalTask('u1', '喝水', future)

    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(second.duplicateType).toBe('same_schedule')
    expect(second.task?.id).toBe(first.task?.id)
    expect(getUserTasks('u1')).toHaveLength(1)
    expect((db.prepare('SELECT COUNT(*) AS c FROM task_executions').get() as { c: number }).c).toBe(1)
  })

  it('显式 idempotency_key 即使名称/调度不同也只创建一次', () => {
    const future = NOW_MS + 600_000
    const first = createIntervalTask('u1', '喝水', future, { idempotencyKey: 'idem-001' })
    const second = createIntervalTask('u1', '另一个名字', future + 60_000, {
      idempotencyKey: 'idem-001',
      schedule: 'every 1h',
      scheduleInterval: 3600,
    })

    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(second.duplicateType).toBe('idempotency_key')
    expect(second.task?.id).toBe(first.task?.id)
    expect(getUserTasks('u1')).toHaveLength(1)
  })

  it('活跃额度仅统计非 completed/expired 任务', () => {
    const future = NOW_MS + 600_000
    const old = createIntervalTask('u1', '已完成', future)
    updateTask(old.task!.id, { status: 'completed' })
    const result = createIntervalTask('u1', '新任务', future, { maxTasks: 1 })
    expect(result.created).toBe(true)
  })

  it('部分唯一索引在 SQLite 层拒绝第二条 pending/running，createExecution 幂等返回既有 ID', () => {
    const future = NOW_MS + 600_000
    const task = createIntervalTask('u1', '唯一活跃', future).task!
    const firstPending = findPendingByTask(task.id)!

    const dupId = createExecution({
      taskId: task.id,
      userId: 'u1',
      scheduledAt: future + 60_000,
      status: 'pending',
      scheduleType: 'interval',
      taskName: task.name,
      prompt: task.prompt,
      outputFormat: 'text',
      attempts: 0,
      maxRetries: 2,
    })
    expect(dupId).toBe(firstPending.id)

    expect(() => {
      db.prepare(`
        INSERT INTO task_executions (
          id, task_id, user_id, scheduled_at, status, schedule_type,
          task_name, prompt, output_format, attempts, max_retries, created_at
        ) VALUES (?, ?, ?, ?, 'running', 'interval', ?, ?, 'text', 0, 2, ?)
      `).run('raw-dup', task.id, 'u1', future + 120_000, task.name, task.prompt, Date.now())
    }).toThrow(/UNIQUE/)

    const active = db.prepare(`
      SELECT COUNT(*) AS c FROM task_executions WHERE task_id = ? AND status IN ('pending', 'running')
    `).get(task.id) as { c: number }
    expect(active.c).toBe(1)
  })

  it('切换调度类型时显式 null 清理旧列，repair 不会把类型反改回去', () => {
    const future = NOW_MS + 600_000
    const task = createIntervalTask('u1', '切换型', future).task!
    updateTask(task.id, {
      scheduleRaw: 'at 2026-12-28 08:00',
      scheduleType: 'at',
      scheduleCron: null,
      scheduleInterval: null,
      scheduleAt: Date.UTC(2026, 11, 28, 0, 0, 0) / 1000,
      nextRunAt: Date.UTC(2026, 11, 28, 0, 0, 0),
    })
    const row = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(task.id) as Record<string, unknown>
    expect(row.schedule_type).toBe('at')
    expect(row.schedule_interval).toBeNull()
    expect(row.schedule_cron).toBeNull()
    expect(row.schedule_at).toBe(Date.UTC(2026, 11, 28, 0, 0, 0) / 1000)
  })
})

describe('v2 SQLite lease 跨进程互斥', () => {
  it('同一 lease 仅一个 owner，TTL 过期后可接管，release 后释放', () => {
    const base = 1_800_000_000_000
    expect(acquireOrRenewLease('cron_engine', 'owner-a', 30_000, base)).toBe(true)
    expect(acquireOrRenewLease('cron_engine', 'owner-b', 30_000, base + 1_000)).toBe(false)
    expect(getLease('cron_engine')?.ownerId).toBe('owner-a')

    // 同 owner 续约成功
    expect(acquireOrRenewLease('cron_engine', 'owner-a', 30_000, base + 10_000)).toBe(true)
    // 过期后 owner-b 抢占
    expect(acquireOrRenewLease('cron_engine', 'owner-b', 30_000, base + 50_000)).toBe(true)
    expect(getLease('cron_engine')?.ownerId).toBe('owner-b')
    // 原 owner 不能覆盖活跃的新 owner
    expect(acquireOrRenewLease('cron_engine', 'owner-a', 30_000, base + 51_000)).toBe(false)

    releaseLease('cron_engine', 'owner-b')
    expect(acquireOrRenewLease('cron_engine', 'owner-a', 30_000, base + 52_000)).toBe(true)
  })
})

describe('v2 宕机快进恢复（18 小时不雪崩）', () => {
  it('interval 任务 18 小时前 missed pending：skip 后仅生成 1 条未来 pending，不链式复制', () => {
    const scheduledAt = Date.now() - 18 * 3600 * 1000
    const created = createIntervalTask('u1', '18小时宕机', scheduledAt)
    const task = rowToEngineTask(db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(created.task!.id) as never)
    const buffer = new PreFetchBuffer(25)

    const result = recover(buffer, [task], 'skip', { graceMs: 30_000 })

    expect(result.handledMissed).toBe(1)
    expect(result.skipped).toBe(0)
    expect(result.buffered).toBe(1)

    const rows = db.prepare(`
      SELECT id, status, scheduled_at FROM task_executions WHERE task_id = ? ORDER BY created_at ASC
    `).all(task.id) as Array<{ id: string; status: string; scheduled_at: number }>
    expect(rows).toHaveLength(2)
    expect(rows[0].status).toBe('skipped')
    expect(rows[1].status).toBe('pending')
    expect(rows[1].scheduled_at).toBeGreaterThan(Date.now())
    expect(rows[1].scheduled_at - Date.now()).toBeLessThanOrEqual(600_000 + 1_000)
    expect(buffer.size).toBe(1)
  })

  it('markSkipped 原子限制 pending：running 记录不会被误标 skipped', () => {
    const future = NOW_MS + 600_000
    const task = createIntervalTask('u1', 'CAS跳过', future).task!
    const exec = findPendingByTask(task.id)!
    expect(casRunning(exec.id)).toBe(true)
    expect(markSkipped(exec.id)).toBe(false)
    expect(getExecution(exec.id)?.status).toBe('running')
  })

  it('非调度更新会刷新 pending 的 mode/route/prompt 快照', () => {
    const future = NOW_MS + 600_000
    const task = createIntervalTask('u1', '快照', future).task!
    const updated = { ...task, prompt: '新提示词', mode: 'agent' as const, scene: 'group' as const, targetId: 'g123' }
    expect(refreshPendingExecutionSnapshot(updated)).toBe(1)
    const exec = findPendingByTask(task.id)!
    expect(exec.prompt).toBe('新提示词')
    expect(exec.mode).toBe('agent')
    expect(exec.scene).toBe('group')
    expect(exec.targetId).toBe('g123')
  })
})
