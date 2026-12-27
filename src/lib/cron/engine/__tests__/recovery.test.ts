/**
 * 宕机恢复 - 缓冲填充单元测试（回归：schedule_at 单位混乱 + 注册即入队）
 *
 * 覆盖 pushTaskToBuffer / fillBuffer：
 * - 已禁用任务、缓冲满、任务已在缓冲中的短路行为
 * - 无 pending 时按调度创建 Execution 并入堆
 * - 有 pending 时直接复用 pending 入堆
 * - 防毒化：毫秒级 schedule_at（旧数据）不会产生 16 位时间戳
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'

// Hoisted 共享 db mock（便于按调用顺序控制 get/run 返回值）
const { mockPrepare, mockGet, mockRun, mockAll } = vi.hoisted(() => ({
  mockPrepare: vi.fn(),
  mockGet: vi.fn(),
  mockRun: vi.fn(),
  mockAll: vi.fn(),
}))

vi.mock('../../../db', () => ({
  db: {
    prepare: vi.fn(() => ({ run: mockRun, get: mockGet, all: mockAll })),
    exec: vi.fn(),
  },
}))

vi.mock('../../../logger', () => ({
  logger: {
    logSystem: vi.fn(),
  },
}))

import { recover, fillBuffer, pushTaskToBuffer, pushOrphanPendingExecutions } from '../recovery'
import { PreFetchBuffer } from '../buffer'
import { db } from '../../../db'
import { logger } from '../../../logger'
import type { Task, TaskExecution } from '../types'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    userId: 'user-1',
    name: '测试任务',
    schedule: { type: 'cron', expression: '0 9 * * *' },
    scheduleRaw: '0 9 * * *',
    prompt: '测试提示词',
    outputFormat: 'text',
    enabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  }
}

function makeExecution(overrides: Partial<TaskExecution> = {}): TaskExecution {
  return {
    id: 'exec-1',
    taskId: 'task-1',
    userId: 'user-1',
    scheduledAt: Date.now() + 60_000,
    status: 'pending',
    scheduleType: 'cron',
    taskName: '测试任务',
    prompt: '测试提示词',
    outputFormat: 'text',
    attempts: 0,
    maxRetries: 2,
    createdAt: Date.now(),
    ...overrides,
  }
}

/** 执行行（getExecutionById 返回） */
function makeExecutionRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'exec-1',
    task_id: 'task-1',
    user_id: 'user-1',
    scheduled_at: Date.now() + 60_000,
    started_at: null,
    completed_at: null,
    status: 'pending',
    schedule_type: 'cron',
    task_name: '测试任务',
    prompt: '测试提示词',
    tools: null,
    output_format: 'text',
    result: null,
    error: null,
    duration: null,
    attempts: 0,
    max_retries: 2,
    created_at: Date.now(),
    ...overrides,
  }
}

/** pending 执行行（findPendingByTask 返回） */
function makePendingRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return makeExecutionRow({ id: 'pending-exec-1', ...overrides })
}

/** 任务活跃行（isTaskActiveInDb 返回：enabled=1 且无终态，TC-ENGINE-012 入堆前 DB 复查） */
const ACTIVE_TASK_ROW = { enabled: 1, status: '' }

/**
 * 队列一次"活跃复查 → 无 pending → 创建 → 读回"流程：
 * 第 1 次 get（isTaskActiveInDb）返回活跃行，
 * 第 2 次 get（findPendingByTask）返回 undefined（无 pending），
 * 第 3 次 get（getExecutionById）返回构造的执行行。
 */
function queueCreateFlow(row: Record<string, unknown>): void {
  mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW).mockReturnValueOnce(undefined).mockReturnValueOnce(row)
}

beforeEach(() => {
  mockPrepare.mockClear()
  mockGet.mockReset()
  mockRun.mockReset()
  mockAll.mockReset()
  vi.mocked(logger.logSystem).mockClear()
})

// ---------------------------------------------------------------------------
// pushTaskToBuffer
// ---------------------------------------------------------------------------

describe('pushTaskToBuffer', () => {
  it('任务已禁用时不入堆且不访问数据库', () => {
    const buffer = new PreFetchBuffer(5)
    const task = makeTask({ enabled: false })

    const result = pushTaskToBuffer(buffer, task)

    expect(result).toBe(false)
    expect(buffer.size).toBe(0)
    expect(mockGet).not.toHaveBeenCalled()
    expect(mockRun).not.toHaveBeenCalled()
  })

  it('缓冲已满时不入堆', () => {
    const buffer = new PreFetchBuffer(1)
    buffer.push(makeExecution({ taskId: 'other-task' }))
    expect(buffer.isFull).toBe(true)

    const result = pushTaskToBuffer(buffer, makeTask())

    expect(result).toBe(false)
    expect(mockGet).not.toHaveBeenCalled()
    expect(mockRun).not.toHaveBeenCalled()
  })

  it('任务已在缓冲中时不重复入堆', () => {
    const buffer = new PreFetchBuffer(5)
    buffer.push(makeExecution({ taskId: 'task-1' }))

    const result = pushTaskToBuffer(buffer, makeTask())

    expect(result).toBe(false)
    expect(buffer.size).toBe(1)
    expect(mockGet).not.toHaveBeenCalled()
  })

  it('无 pending 时按调度计算下次时间、创建 Execution 并入堆（oneTime 秒级）', () => {
    const buffer = new PreFetchBuffer(5)
    const nowSec = Math.floor(Date.now() / 1000)
    const atSec = nowSec + 3600
    const task = makeTask({ schedule: { type: 'oneTime', at: atSec } })
    queueCreateFlow(makeExecutionRow({ task_id: 'task-1', scheduled_at: atSec * 1000 }))

    const result = pushTaskToBuffer(buffer, task)

    expect(result).toBe(true)
    expect(buffer.size).toBe(1)
    expect(buffer.peek()!.taskId).toBe('task-1')
    // 入堆的 scheduledAt 为毫秒 = atSec * 1000（13 位）
    expect(buffer.peek()!.scheduledAt).toBe(atSec * 1000)
    // 写入 DB 的 scheduled_at 也是毫秒
    const insertArgs = mockRun.mock.calls[0]
    expect(insertArgs).toBeDefined()
    expect(insertArgs[3]).toBe(atSec * 1000)
  })

  it('有 pending 时直接复用 pending Execution 入堆，不创建新记录', () => {
    const buffer = new PreFetchBuffer(5)
    const pendingRow = makePendingRow({ scheduled_at: Date.now() + 5_000 })
    mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW) // isTaskActiveInDb：任务活跃
    mockGet.mockReturnValueOnce(pendingRow) // findPendingByTask

    const result = pushTaskToBuffer(buffer, makeTask())

    expect(result).toBe(true)
    expect(buffer.size).toBe(1)
    expect(buffer.peek()!.id).toBe('pending-exec-1')
    expect(buffer.peek()!.scheduledAt).toBe(pendingRow.scheduled_at)
    expect(mockRun).not.toHaveBeenCalled() // 没有 INSERT
  })

  it('oneTime 任务 at 已过期（秒级过去时间）时返回 false', () => {
    const buffer = new PreFetchBuffer(5)
    const nowSec = Math.floor(Date.now() / 1000)
    const task = makeTask({ schedule: { type: 'oneTime', at: nowSec - 3600 } })
    mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW) // isTaskActiveInDb：任务活跃（走 at 过期分支）

    const result = pushTaskToBuffer(buffer, task)

    expect(result).toBe(false)
    expect(buffer.size).toBe(0)
  })

  it('防毒化：oneTime 任务 at 为毫秒（旧数据 2e12）时生成 13 位 scheduledAt 而非 16 位', () => {
    const buffer = new PreFetchBuffer(5)
    const atMs = 2_000_000_000_000 // 毫秒级残留数据（2033 年）
    const task = makeTask({ schedule: { type: 'oneTime', at: atMs } })
    queueCreateFlow(makeExecutionRow({ task_id: 'task-1', scheduled_at: 2_000_000_000_000 }))

    const result = pushTaskToBuffer(buffer, task)

    expect(result).toBe(true)
    // 归一化为秒（2e9）后再转毫秒（2e12，13 位）——若未归一化会是 2e15（16 位）
    expect(buffer.peek()!.scheduledAt).toBe(2_000_000_000_000)
    expect(String(buffer.peek()!.scheduledAt).length).toBe(13)
    expect(mockRun.mock.calls[0][3]).toBe(2_000_000_000_000)
  })

  it('interval 任务按 now + interval 计算下次执行时间', () => {
    const buffer = new PreFetchBuffer(5)
    const nowSec = Math.floor(Date.now() / 1000)
    const task = makeTask({ schedule: { type: 'interval', interval: 60 } })
    queueCreateFlow(makeExecutionRow({ task_id: 'task-1', scheduled_at: (nowSec + 60) * 1000 }))

    const result = pushTaskToBuffer(buffer, task)

    expect(result).toBe(true)
    expect(buffer.peek()!.scheduledAt).toBe((nowSec + 60) * 1000)
  })
})

// ---------------------------------------------------------------------------
// fillBuffer（全流程防毒化回归）
// ---------------------------------------------------------------------------

describe('fillBuffer', () => {
  it('毫秒 schedule_at 任务走完整流程后 buffer 中不会出现 16 位时间戳', () => {
    const buffer = new PreFetchBuffer(15)
    const nowSec = Math.floor(Date.now() / 1000)

    const tasks = [
      // 旧数据：毫秒级 at（应归一化为秒 → 13 位毫秒时间戳）
      makeTask({ id: 'legacy-ms', schedule: { type: 'oneTime', at: 2_000_000_000_000 } }),
      // 正常 interval 任务
      makeTask({ id: 'normal-interval', schedule: { type: 'interval', interval: 300 } }),
      // 禁用任务不应入堆
      makeTask({ id: 'disabled', enabled: false, schedule: { type: 'interval', interval: 60 } }),
      // 已过期的一次性任务不应入堆
      makeTask({ id: 'expired', schedule: { type: 'oneTime', at: nowSec - 3600 } }),
    ]

    // 队列：每个任务一次"无 pending → 创建 → 读回"流程
    queueCreateFlow(makeExecutionRow({ id: 'exec-legacy', task_id: 'legacy-ms', scheduled_at: 2_000_000_000_000 }))
    queueCreateFlow(makeExecutionRow({ id: 'exec-normal', task_id: 'normal-interval', scheduled_at: (nowSec + 300) * 1000 }))

    const count = fillBuffer(buffer, tasks)

    expect(count).toBe(2)
    expect(buffer.size).toBe(2)

    const buffered = buffer.toArray()
    for (const exec of buffered) {
      // 任何情况下不允许 16 位时间戳（> 1e15）
      expect(exec.scheduledAt).toBeLessThan(1_000_000_000_000_000)
      // 正常毫秒时间戳最多 13 位
      expect(String(exec.scheduledAt).length).toBeLessThanOrEqual(13)
    }

    const legacy = buffered.find(e => e.taskId === 'legacy-ms')
    expect(legacy).toBeDefined()
    expect(legacy!.scheduledAt).toBe(2_000_000_000_000) // 13 位
    const normal = buffered.find(e => e.taskId === 'normal-interval')
    expect(normal!.scheduledAt).toBe((nowSec + 300) * 1000)
  })

  it('缓冲满时停止填充剩余任务', () => {
    const buffer = new PreFetchBuffer(1)
    const tasks = [
      makeTask({ id: 'task-a', schedule: { type: 'interval', interval: 60 } }),
      makeTask({ id: 'task-b', schedule: { type: 'interval', interval: 60 } }),
    ]
    queueCreateFlow(makeExecutionRow({ task_id: 'task-a' }))

    const count = fillBuffer(buffer, tasks)

    expect(count).toBe(1)
    expect(buffer.size).toBe(1)
    expect(buffer.peek()!.taskId).toBe('task-a')
  })
})

// ---------------------------------------------------------------------------
// Spec 第 8 章矩阵核对（TC-ENGINE-007）：宕机恢复 recover()
// ---------------------------------------------------------------------------

describe('recover（宕机恢复）', () => {
  it('TC-ENGINE-007: running 残留 → 标记 failed（引擎宕机导致执行中断）并计数', () => {
    const buffer = new PreFetchBuffer(5)
    const runningRow = makeExecutionRow({
      id: 'exec-running',
      task_id: 'task-1',
      status: 'running',
      started_at: Date.now() - 60_000,
      attempts: 1,
    })
    // all() 调用顺序：findRunningExecutions → findMissedExecutions
    mockAll.mockReturnValueOnce([runningRow]).mockReturnValueOnce([])
    // markFailed 返回 changes>0（running → failed 写入成功）
    mockRun.mockReturnValue({ changes: 1 })

    const result = recover(buffer, [], 'skip')

    expect(result.recoveredRunning).toBe(1)
    expect(result.handledMissed).toBe(0)
    expect(result.skipped).toBe(0)
    expect(result.buffered).toBe(0)
    // markFailed 参数：结构化 error、duration、attempts、completedAt、id
    expect(mockRun).toHaveBeenCalledWith(
      expect.stringContaining('RECOVERED_RUNNING'),
      expect.any(Number),
      1,
      expect.any(Number),
      'exec-running',
    )
  })

  it('TC-ENGINE-007: interval 任务 missed pending（skip 策略）→ 原记录 skipped + 生成新 pending', () => {
    const buffer = new PreFetchBuffer(5)
    const scheduledAt = Date.now() - 60_000
    const missedRow = makeExecutionRow({
      id: 'exec-missed',
      task_id: 'task-interval',
      status: 'pending',
      schedule_type: 'interval',
      scheduled_at: scheduledAt,
    })
    mockAll.mockReturnValueOnce([]).mockReturnValueOnce([missedRow])

    const task = makeTask({ id: 'task-interval', schedule: { type: 'interval', interval: 300 } })
    // 快进基准 = max(scheduledAt, now)，新 pending 在未来 now + interval
    const expectedNext = (Math.floor(Date.now() / 1000) + 300) * 1000
    mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW)
    mockGet.mockReturnValueOnce(
      makeExecutionRow({
        id: 'exec-next',
        task_id: 'task-interval',
        status: 'pending',
        schedule_type: 'interval',
        scheduled_at: expectedNext,
      }),
    )

    const result = recover(buffer, [task], 'skip')

    expect(result.recoveredRunning).toBe(0)
    expect(result.handledMissed).toBe(1)
    expect(result.skipped).toBe(0)
    // 原 missed 执行被条件更新为 skipped：pending → skipped
    expect(mockRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.stringContaining('"code":"SKIPPED"'),
      'exec-missed',
    )
    // 新 pending Execution 快进到未来最近一次计划时刻（now + interval）
    const insert = mockRun.mock.calls.find((call) => call.length === 24)
    expect(insert).toBeDefined()
    expect(insert![3]).toBe(expectedNext)
    // 缓冲填充：复用新 pending 入堆
    expect(result.buffered).toBe(1)
    expect(buffer.peek()!.id).toBe('exec-next')
    // interval 任务跳过后仍有下一次：不回写任务终态（cron_tasks.status 保持 NULL）
    const cronTaskUpdates = vi.mocked(db.prepare).mock.calls.filter(([sql]) =>
      String(sql).includes('UPDATE cron_tasks'),
    )
    expect(cronTaskUpdates).toHaveLength(0)
    expect(logger.logSystem).not.toHaveBeenCalledWith(
      'cron.task_expired',
      expect.objectContaining({ taskId: 'task-interval' }),
    )
  })

  it('TC-ENGINE-007: oneTime 任务 missed pending（skip 策略）→ 标记 skipped、回写任务 expired、不再生成新 pending', () => {
    const buffer = new PreFetchBuffer(5)
    const nowSec = Math.floor(Date.now() / 1000)
    const missedRow = makeExecutionRow({
      id: 'exec-onetime',
      task_id: 'task-once',
      status: 'pending',
      schedule_type: 'oneTime',
      scheduled_at: (nowSec - 3600) * 1000,
    })
    mockAll.mockReturnValueOnce([]).mockReturnValueOnce([missedRow])

    const task = makeTask({ id: 'task-once', schedule: { type: 'oneTime', at: nowSec - 3600 } })

    const result = recover(buffer, [task], 'skip')

    // 单次任务错过即终局：不补排新执行
    expect(result.handledMissed).toBe(0)
    expect(result.skipped).toBe(1)
    expect(mockRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.stringContaining('"code":"SKIPPED"'),
      'exec-onetime',
    )
    // 回写任务终态（Spec 4.2）：updateTask → UPDATE cron_tasks SET status='expired'
    expect(mockRun).toHaveBeenCalledWith('expired', expect.any(Number), 'task-once')
    // 全程只有 markSkipped + 任务终态回写两次写库，无新 Execution INSERT
    expect(mockRun.mock.calls.length).toBe(2)
    expect(result.buffered).toBe(0)
    expect(buffer.size).toBe(0)
    // 回写终态时打 cron.task_expired 日志
    expect(logger.logSystem).toHaveBeenCalledWith(
      'cron.task_expired',
      expect.objectContaining({ taskId: 'task-once', reason: 'missed_skip' }),
    )
  })
})

// ---------------------------------------------------------------------------
// 宽限窗口与 running 保护（TC-ENGINE-009 ~ 011）
// ---------------------------------------------------------------------------

describe('recover - 宽限窗口与 running 保护（TC-ENGINE-009 ~ 011）', () => {
  it('TC-ENGINE-009: grace 窗口内重启（scheduled_at = now-5s）→ pending 保留原状并入堆，不 skip 不回写 expired', () => {
    const buffer = new PreFetchBuffer(5)
    const scheduledAt = Date.now() - 5_000
    const graceRow = makeExecutionRow({
      id: 'exec-grace',
      task_id: 'task-grace',
      status: 'pending',
      schedule_type: 'oneTime',
      scheduled_at: scheduledAt,
    })
    mockAll.mockReturnValueOnce([]).mockReturnValueOnce([graceRow])
    const task = makeTask({ id: 'task-grace', schedule: { type: 'oneTime', at: Math.floor(scheduledAt / 1000) } })

    const result = recover(buffer, [task], 'skip')

    expect(result.handledMissed).toBe(0)
    expect(result.skipped).toBe(0)
    expect(result.graceKept).toBe(1)
    // 保持 pending 原样入堆（即将执行）
    expect(buffer.peek()!.id).toBe('exec-grace')
    expect(buffer.peek()!.status).toBe('pending')
    // 无任何写库（不 markSkipped、不回写任务终态、不新建 Execution）
    expect(mockRun).not.toHaveBeenCalled()
    expect(logger.logSystem).not.toHaveBeenCalledWith('cron.task_expired', expect.anything())
  })

  it('TC-ENGINE-010: 超过 grace 的 missed（now-35s）仍走 skip + oneTime expired 回写（848b58d 行为保留）', () => {
    const buffer = new PreFetchBuffer(5)
    const scheduledAt = Date.now() - 35_000
    const staleRow = makeExecutionRow({
      id: 'exec-stale',
      task_id: 'task-stale',
      status: 'pending',
      schedule_type: 'oneTime',
      scheduled_at: scheduledAt,
    })
    mockAll.mockReturnValueOnce([]).mockReturnValueOnce([staleRow])
    const task = makeTask({ id: 'task-stale', schedule: { type: 'oneTime', at: Math.floor(scheduledAt / 1000) } })

    const result = recover(buffer, [task], 'skip')

    expect(result.skipped).toBe(1)
    expect(result.graceKept).toBe(0)
    // markSkipped(pending→skipped) + 任务终态回写('expired', now, taskId)
    expect(mockRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.stringContaining('"code":"SKIPPED"'),
      'exec-stale',
    )
    expect(mockRun).toHaveBeenCalledWith('expired', expect.any(Number), 'task-stale')
    expect(buffer.size).toBe(0)
  })

  it('TC-ENGINE-011: started_at 距今小于超时窗口的 running 记录不被 recover 标 failed（可能是其他活实例正在执行）', () => {
    const buffer = new PreFetchBuffer(5)
    const freshRow = makeExecutionRow({
      id: 'exec-fresh',
      task_id: 'task-fresh',
      status: 'running',
      started_at: Date.now() - 10_000,
      attempts: 1,
    })
    mockAll.mockReturnValueOnce([freshRow]).mockReturnValueOnce([])

    const result = recover(buffer, [], 'skip', { runningTimeoutMs: 60_000 })

    expect(result.recoveredRunning).toBe(0)
    expect(mockRun).not.toHaveBeenCalled()
    expect(logger.logSystem).toHaveBeenCalledWith(
      'CronEngine: recovery_running_kept',
      expect.objectContaining({ executionId: 'exec-fresh' }),
    )
  })

  it('TC-ENGINE-011: started_at 距今超过超时窗口的 running 记录仍被标 failed（真宕机残留）', () => {
    const buffer = new PreFetchBuffer(5)
    const staleRunning = makeExecutionRow({
      id: 'exec-stale-run',
      task_id: 'task-stale-run',
      status: 'running',
      started_at: Date.now() - 120_000,
      attempts: 1,
    })
    mockAll.mockReturnValueOnce([staleRunning]).mockReturnValueOnce([])
    // markFailed 返回 changes>0（running → failed 写入成功）
    mockRun.mockReturnValue({ changes: 1 })

    const result = recover(buffer, [], 'skip', { runningTimeoutMs: 60_000 })

    expect(result.recoveredRunning).toBe(1)
    expect(mockRun).toHaveBeenCalledWith(
      expect.stringContaining('RECOVERED_RUNNING'),
      expect.any(Number),
      1,
      expect.any(Number),
      'exec-stale-run',
    )
  })
})

// ---------------------------------------------------------------------------
// 已删除/终态任务防护 + cron 整分对齐（TC-ENGINE-012 / 013）
// ---------------------------------------------------------------------------

describe('已删除/终态任务防护（TC-ENGINE-012）', () => {
  it('已删除任务（DB 无行）不会被 fillBuffer 重建 Execution', () => {
    const buffer = new PreFetchBuffer(5)
    const task = makeTask({ id: 'task-deleted' })

    const count = fillBuffer(buffer, [task])

    expect(count).toBe(0)
    expect(buffer.size).toBe(0)
    expect(mockRun).not.toHaveBeenCalled()
  })

  it('终态任务（status=expired）不会被 fillBuffer 重建 Execution', () => {
    const buffer = new PreFetchBuffer(5)
    const task = makeTask({ id: 'task-expired' })
    mockGet.mockReturnValueOnce({ enabled: 1, status: 'expired' })

    const count = fillBuffer(buffer, [task])

    expect(count).toBe(0)
    expect(buffer.size).toBe(0)
    expect(mockRun).not.toHaveBeenCalled()
  })

  it('TC-ENGINE-013: recovery 创建的 cron 执行同样对齐整分（无秒级尾差）', () => {
    const buffer = new PreFetchBuffer(5)
    const task = makeTask({ id: 'task-cron-align', schedule: { type: 'cron', expression: '0 * * * *' } })
    // 活跃检查 + 无 pending + 创建后读回（读回行同样整分对齐）
    mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW).mockReturnValueOnce(undefined)
    mockGet.mockReturnValueOnce(
      makeExecutionRow({
        id: 'exec-align',
        task_id: 'task-cron-align',
        scheduled_at: (Math.floor(Date.now() / 60_000) + 1) * 60_000,
      }),
    )

    const ok = pushTaskToBuffer(buffer, task)

    expect(ok).toBe(true)
    // createExecution 的 INSERT 共 24 个绑定参数
    const insert = mockRun.mock.calls.find((call) => call.length === 24)
    expect(insert).toBeDefined()
    // scheduled_at 对齐整分（毫秒数能被 60000 整除）
    expect(insert![3] % 60_000).toBe(0)
    expect(buffer.peek()!.scheduledAt % 60_000).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// 无主 pending 周期巡检（P0-1 放大器修复）
// ---------------------------------------------------------------------------

describe('pushOrphanPendingExecutions（无主 pending 巡检）', () => {
  it('活跃任务的未入堆 pending 被推入缓冲', () => {
    const buffer = new PreFetchBuffer(5)
    mockAll.mockReturnValueOnce([
      makeExecutionRow({ id: 'exec-orphan', task_id: 'task-orphan', scheduled_at: Date.now() + 60_000 }),
    ])
    mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW)

    const count = pushOrphanPendingExecutions(buffer)

    expect(count).toBe(1)
    expect(buffer.peek()!.id).toBe('exec-orphan')
  })

  it('已删除任务的 pending 被跳过且不写库', () => {
    const buffer = new PreFetchBuffer(5)
    mockAll.mockReturnValueOnce([makeExecutionRow({ id: 'exec-orphan-dead', task_id: 'task-dead' })])
    mockGet.mockReturnValueOnce(undefined) // 任务不存在

    const count = pushOrphanPendingExecutions(buffer)

    expect(count).toBe(0)
    expect(buffer.size).toBe(0)
    expect(mockRun).not.toHaveBeenCalled()
  })

  it('已在缓冲中的任务不重复入堆（hasTask 去重）', () => {
    const buffer = new PreFetchBuffer(5)
    buffer.push(makeExecution({ taskId: 'task-x', id: 'exec-in-buffer' }))
    mockAll.mockReturnValueOnce([makeExecutionRow({ id: 'exec-orphan-dup', task_id: 'task-x' })])

    const count = pushOrphanPendingExecutions(buffer)

    expect(count).toBe(0)
    expect(buffer.size).toBe(1)
    expect(mockGet).not.toHaveBeenCalled()
  })

  it('缓冲满时立即停止巡检（保持容量上限）', () => {
    const buffer = new PreFetchBuffer(1)
    buffer.push(makeExecution({ taskId: 'task-fill', id: 'exec-fill' }))
    mockAll.mockReturnValueOnce([
      makeExecutionRow({ id: 'exec-o1', task_id: 'task-o1' }),
      makeExecutionRow({ id: 'exec-o2', task_id: 'task-o2' }),
    ])

    const count = pushOrphanPendingExecutions(buffer)

    expect(count).toBe(0)
    expect(buffer.size).toBe(1)
    // 缓冲已满，直接停止，不做任务复查
    expect(mockGet).not.toHaveBeenCalled()
  })
})
