/**
 * 调度器单元测试（新架构）
 *
 * 验证 CronEngine 的核心功能：
 * - 任务注册/注销
 * - 引擎启动/停止
 * - 状态查询
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// Hoisted 共享 db mock（引擎内部多处 prepare 复用同一组 get/run/all，
// 便于按调用顺序控制返回值；prepare 本体可断言 SQL，供 CAS 抢占用例使用）
const { mockPrepare, mockGet, mockRun, mockAll } = vi.hoisted(() => ({
  mockPrepare: vi.fn((_sql?: string) => ({})),
  mockGet: vi.fn(),
  mockRun: vi.fn(),
  mockAll: vi.fn(),
}))

// Mock dependencies
vi.mock('../../db', () => ({
  db: {
    prepare: mockPrepare.mockImplementation(() => ({
      all: mockAll,
      get: mockGet,
      run: mockRun,
    })),
    exec: vi.fn(),
    // initCronTables 的列迁移使用 db.pragma 读取现有列
    pragma: vi.fn(() => []),
  },
  initDatabase: vi.fn().mockResolvedValue(undefined),
  closeDatabase: vi.fn(),
}))

vi.mock('../../logger', () => ({
  logger: {
    logSystem: vi.fn(),
  },
}))

// 引擎 tick 测试需要替换执行器与收尾（TC-ENGINE-001~006）；
// 既有用例不触及执行路径，mock 不影响其行为
vi.mock('../engine/executor', () => ({
  executeTask: vi.fn(),
}))

vi.mock('../engine/finalize', () => ({
  finalizeExecution: vi.fn(),
}))

vi.mock('../engine/lease', () => ({
  acquireOrRenewLease: vi.fn(() => true),
  releaseLease: vi.fn(),
  DEFAULT_LEASE_NAME: 'cron_engine',
  DEFAULT_LEASE_TTL_MS: 30_000,
}))

// Import after mocking
import { CronEngine, getCronEngine } from '../engine/scheduler'
import { executeTask } from '../engine/executor'
import { finalizeExecution } from '../engine/finalize'
import type { Task } from '../engine/types'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'test-task-id',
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

/** pending 执行行（findPendingByTask 返回） */
function makePendingRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'pending-exec-1',
    task_id: 'test-task-id',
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

/** 任务活跃行（isTaskActiveInDb 返回：enabled=1 且无终态，TC-ENGINE-012 入堆/执行前 DB 复查） */
const ACTIVE_TASK_ROW = { enabled: 1, status: '' }

/**
 * 队列一次"活跃复查 → 无 pending → 创建 → 读回"流程：
 * 第 1 次 get（isTaskActiveInDb）返回活跃行，
 * 第 2 次 get（findPendingByTask）返回 undefined，
 * 第 3 次 get（getExecutionById）返回构造的执行行。
 */
function queueCreateFlow(row: Record<string, unknown>): void {
  mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW).mockReturnValueOnce(undefined).mockReturnValueOnce(row)
}

// 全局 db mock 默认行为：
// - loadTasks / findRunningExecutions / findMissedExecutions → 空表
// - 单个用例按需用 mockReturnValueOnce 队列控制 get 的返回值
beforeEach(() => {
  mockPrepare.mockClear()
  mockAll.mockReset()
  mockAll.mockReturnValue([])
  mockRun.mockReset()
  mockGet.mockReset()
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CronEngine - 基本功能', () => {
  let engine: CronEngine

  beforeEach(() => {
    // 重置单态
    (globalThis as any).__napcatCronEngine = undefined
    engine = new CronEngine({
      bufferSize: 5,
      tickInterval: 10_000,
      maxConcurrent: 2,
    })
  })

  afterEach(() => {
    engine.stop()
  })

  it('应该能启动和停止引擎', () => {
    expect(engine.getStatus().running).toBe(false)

    engine.start()
    expect(engine.getStatus().running).toBe(true)

    engine.stop()
    expect(engine.getStatus().running).toBe(false)
  })

  it('重复启动不会出错', () => {
    engine.start()
    engine.start() // 第二次调用应该被忽略
    expect(engine.getStatus().running).toBe(true)
  })

  it('未启动时停止不会出错', () => {
    engine.stop() // 不应该抛出错误
    expect(engine.getStatus().running).toBe(false)
  })

  it('应该返回正确的初始状态', () => {
    const status = engine.getStatus()
    expect(status.running).toBe(false)
    expect(status.buffered).toBe(0)
    expect(status.runningCount).toBe(0)
    expect(status.totalTasks).toBe(0)
    expect(status.enabledTasks).toBe(0)
  })
})

describe('CronEngine - 任务注册/注销', () => {
  let engine: CronEngine

  beforeEach(() => {
    (globalThis as any).__napcatCronEngine = undefined
    engine = new CronEngine()
  })

  afterEach(() => {
    engine.stop()
  })

  it('应该注册任务', () => {
    const task = makeTask()
    engine.registerTask(task)

    const status = engine.getStatus()
    expect(status.totalTasks).toBe(1)
    expect(status.enabledTasks).toBe(1)
  })

  it('应该注销任务', () => {
    const task = makeTask()
    engine.registerTask(task)
    engine.unregisterTask(task.id)

    const status = engine.getStatus()
    expect(status.totalTasks).toBe(0)
    expect(status.enabledTasks).toBe(0)
  })

  it('应该更新已注册的任务', () => {
    const task = makeTask()
    engine.registerTask(task)

    const updatedTask = makeTask({ name: '更新后的任务' })
    engine.registerTask(updatedTask)

    const status = engine.getStatus()
    expect(status.totalTasks).toBe(1) // 仍然是 1 个任务
  })

  it('禁用任务后 enabledTasks 应减少', () => {
    const task = makeTask()
    engine.registerTask(task)

    const disabledTask = makeTask({ enabled: false })
    engine.registerTask(disabledTask)

    const status = engine.getStatus()
    expect(status.totalTasks).toBe(1)
    expect(status.enabledTasks).toBe(0)
  })

  it('注销不存在的任务不会出错', () => {
    engine.unregisterTask('non-existent-id') // 不应该抛出错误
    expect(engine.getStatus().totalTasks).toBe(0)
  })
})

describe('CronEngine - 启动失败恢复', () => {
  let engine: CronEngine

  beforeEach(() => {
    (globalThis as any).__napcatCronEngine = undefined
    engine = new CronEngine({
      bufferSize: 5,
      tickInterval: 10_000,
      maxConcurrent: 2,
    })
  })

  afterEach(() => {
    engine.stop()
  })

  it('loadTasks 抛错时 running 复位为 false 并可再次启动成功', async () => {
    const { logger } = await import('../../logger')

    // 第一次启动：加载任务抛错（loadTasks 是私有方法，spy 模拟其抛错）
    const loadTasksSpy = vi
      .spyOn(engine as unknown as { loadTasks: () => void }, 'loadTasks')
      .mockImplementationOnce(() => {
        throw new Error('数据库连接失败')
      })

    expect(() => engine.start()).toThrow('数据库连接失败')

    // 修复：启动失败后 running 必须复位，否则引擎永久瘫痪
    expect(engine.getStatus().running).toBe(false)
    expect(logger.logSystem).toHaveBeenCalledWith(
      'CronEngine: start_failed',
      expect.objectContaining({ error: '数据库连接失败' }),
    )

    // 数据库恢复后可以再次启动成功
    engine.start()
    expect(engine.getStatus().running).toBe(true)

    loadTasksSpy.mockRestore()
  })

  it('成功启动时创建主循环定时器', () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    try {
      engine.start()
      expect(engine.getStatus().running).toBe(true)
      expect(setIntervalSpy).toHaveBeenCalledTimes(1)
    } finally {
      setIntervalSpy.mockRestore()
    }
  })
})

describe('CronEngine - registerTask 注册即入队（回归）', () => {
  let engine: CronEngine

  beforeEach(() => {
    (globalThis as any).__napcatCronEngine = undefined
    engine = new CronEngine()
  })

  afterEach(() => {
    engine.stop()
  })

  it('引擎运行中注册任务后 buffer 立即包含该任务最早的执行（无 pending 时按调度创建）', () => {
    engine.start()
    const nowSec = Math.floor(Date.now() / 1000)
    const task = makeTask({ schedule: { type: 'oneTime', at: nowSec + 3600 } })
    queueCreateFlow(makePendingRow({ id: 'created-exec', task_id: task.id, scheduled_at: (nowSec + 3600) * 1000 }))

    engine.registerTask(task)

    const buffered = engine.getBufferedExecutions()
    expect(buffered).toHaveLength(1)
    expect(buffered[0].taskId).toBe(task.id)
    expect(buffered[0].scheduledAt).toBe((nowSec + 3600) * 1000)
    expect(mockRun).toHaveBeenCalled() // 创建了 Execution 记录
  })

  it('引擎运行中注册任务后直接复用已有 pending Execution 入堆（不新建）', () => {
    engine.start()
    const pendingRow = makePendingRow({ scheduled_at: Date.now() + 5_000 })
    mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW) // isTaskActiveInDb：任务活跃
    mockGet.mockReturnValueOnce(pendingRow) // findPendingByTask

    engine.registerTask(makeTask())

    const buffered = engine.getBufferedExecutions()
    expect(buffered).toHaveLength(1)
    expect(buffered[0].id).toBe('pending-exec-1')
    expect(buffered[0].scheduledAt).toBe(pendingRow.scheduled_at)
    expect(mockRun).not.toHaveBeenCalled()
  })

  it('引擎未运行时注册任务只更新缓存，不触发入队', () => {
    const task = makeTask({ schedule: { type: 'interval', interval: 60 } })
    engine.registerTask(task)

    expect(engine.getStatus().totalTasks).toBe(1)
    expect(engine.getBufferedExecutions()).toHaveLength(0)
    expect(mockGet).not.toHaveBeenCalled()
    expect(mockRun).not.toHaveBeenCalled()
  })

  it('引擎运行中注册禁用任务不入队', () => {
    engine.start()
    engine.registerTask(makeTask({ enabled: false }))

    expect(engine.getBufferedExecutions()).toHaveLength(0)
    expect(mockGet).not.toHaveBeenCalled()
  })

  it('重新注册（更新）时先移除缓冲中旧记录再入队新记录', () => {
    engine.start()
    mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW)
    mockGet.mockReturnValueOnce(makePendingRow({ id: 'old-exec', scheduled_at: Date.now() + 60_000 }))
    engine.registerTask(makeTask({ name: 'v1' }))
    expect(engine.getBufferedExecutions()).toHaveLength(1)

    mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW)
    mockGet.mockReturnValueOnce(makePendingRow({ id: 'new-exec', scheduled_at: Date.now() + 5_000 }))
    engine.registerTask(makeTask({ name: 'v2' }))

    const buffered = engine.getBufferedExecutions()
    expect(buffered).toHaveLength(1)
    expect(buffered[0].id).toBe('new-exec')
  })
})

describe('CronEngine - enqueuePendingExecution（手动触发入队，回归）', () => {
  let engine: CronEngine

  beforeEach(() => {
    (globalThis as any).__napcatCronEngine = undefined
  })

  afterEach(() => {
    engine.stop()
  })

  it('引擎未运行时返回 false 且不入队', () => {
    engine = new CronEngine()

    const result = engine.enqueuePendingExecution('task-1')

    expect(result).toBe(false)
    expect(engine.getBufferedExecutions()).toHaveLength(0)
  })

  it('任务无 pending Execution 时返回 false', () => {
    engine = new CronEngine()
    engine.start()

    const result = engine.enqueuePendingExecution('task-1')

    expect(result).toBe(false)
    expect(engine.getBufferedExecutions()).toHaveLength(0)
    expect(mockGet).toHaveBeenCalledTimes(1) // 查询过 pending
  })

  it('存在 pending Execution 时推入 buffer 并返回 true', () => {
    engine = new CronEngine()
    engine.start()
    mockGet.mockReturnValueOnce(makePendingRow({ task_id: 'task-1', scheduled_at: Date.now() + 5_000 }))

    const result = engine.enqueuePendingExecution('task-1')

    expect(result).toBe(true)
    const buffered = engine.getBufferedExecutions()
    expect(buffered).toHaveLength(1)
    expect(buffered[0].id).toBe('pending-exec-1')
    expect(mockRun).not.toHaveBeenCalled()
  })

  it('buffer 已满时返回 false 且不再查询 DB', () => {
    engine = new CronEngine({ bufferSize: 1 })
    engine.start()
    mockGet.mockReturnValueOnce(makePendingRow({ id: 'exec-a', task_id: 'task-a' }))
    expect(engine.enqueuePendingExecution('task-a')).toBe(true)
    expect(engine.getBufferedExecutions()).toHaveLength(1)

    const result = engine.enqueuePendingExecution('task-b')

    expect(result).toBe(false)
    expect(mockGet).toHaveBeenCalledTimes(1) // 第二次未查询
  })

  it('任务已在 buffer 中时返回 false', () => {
    engine = new CronEngine()
    engine.start()
    mockGet.mockReturnValueOnce(makePendingRow({ id: 'exec-a', task_id: 'task-a' }))
    expect(engine.enqueuePendingExecution('task-a')).toBe(true)

    const result = engine.enqueuePendingExecution('task-a')

    expect(result).toBe(false)
    expect(engine.getBufferedExecutions()).toHaveLength(1)
  })
})

describe('CronEngine - 全流程防毒化（loadTasks → recover → buffer，回归）', () => {
  let engine: CronEngine

  beforeEach(() => {
    (globalThis as any).__napcatCronEngine = undefined
    engine = new CronEngine()
  })

  afterEach(() => {
    engine.stop()
  })

  it('DB 中 schedule_at 为毫秒（旧数据毒化）时，引擎启动后 buffer 中不会出现 16 位时间戳', () => {
    const now = Date.now()
    const cronTaskRow = {
      id: 'legacy-task',
      user_id: 'user-1',
      name: '旧数据任务',
      description: null,
      schedule_raw: 'at 2033-05-18T03:33:20',
      schedule_type: 'at',
      schedule_cron: null,
      schedule_interval: null,
      schedule_at: 2_000_000_000_000, // 毫秒级残留数据（毒化源）
      end_time: null,
      prompt: '测试',
      tools: null,
      output_format: 'text',
      enabled: 1,
      created_at: now,
      updated_at: now,
    }
    // 启动修复（repairCronTasks）与 loadTasks 各读一次任务表，均返回这条毒化行；
    // 该行未过期且类型正确，修复无动作
    mockAll.mockReturnValueOnce([cronTaskRow] as any)
    mockAll.mockReturnValueOnce([cronTaskRow] as any)
    // findPendingByTask → 无 pending；getExecutionById → 读回归一化后的执行行
    queueCreateFlow(makePendingRow({ id: 'exec-1', task_id: 'legacy-task', scheduled_at: 2_000_000_000_000 }))

    engine.start()

    const buffered = engine.getBufferedExecutions()
    expect(buffered).toHaveLength(1)
    expect(buffered[0].taskId).toBe('legacy-task')
    // 归一化：2e12 毫秒 → 2e9 秒 → 2e12 毫秒（13 位），而非 2e15（16 位）
    expect(buffered[0].scheduledAt).toBe(2_000_000_000_000)
    expect(String(buffered[0].scheduledAt).length).toBe(13)
    // 写入 DB 的 scheduled_at 同样被归一化
    expect(mockRun.mock.calls[0][3]).toBe(2_000_000_000_000)
  })
})

// ---------------------------------------------------------------------------
// Spec 第 8 章矩阵核对（TC-ENGINE-001 ~ 006）：引擎 tick 调度 / 并发 / 异常
// ---------------------------------------------------------------------------

/** cron_tasks 完整行（loadTasks → rowToEngineTask 输入） */
function makeTaskRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now()
  return {
    id: 'task-1',
    user_id: 'user-1',
    name: '测试任务',
    description: null,
    schedule_raw: '*/5 * * * *',
    schedule_type: 'cron',
    schedule_cron: '*/5 * * * *',
    schedule_interval: null,
    schedule_at: null,
    end_time: null,
    prompt: '测试提示词',
    tools: null,
    output_format: 'text',
    enabled: 1,
    status: null,
    next_run_at: null,
    last_run_at: null,
    last_run_status: null,
    last_run_error: null,
    run_count: 0,
    silent: 0,
    created_at: now,
    updated_at: now,
    ...overrides,
  }
}

describe('CronEngine - 引擎 tick 调度（TC-ENGINE）', () => {
  /** 直接驱动私有 tick（主循环单步） */
  async function tickOnce(eng: CronEngine): Promise<void> {
    await (eng as unknown as { tick: () => Promise<void> }).tick()
  }

  let engine: CronEngine

  beforeEach(() => {
    ;(globalThis as any).__napcatCronEngine = undefined
    vi.mocked(executeTask).mockReset()
    vi.mocked(finalizeExecution).mockReset()
    vi.mocked(finalizeExecution).mockResolvedValue(undefined)
  })

  afterEach(() => {
    engine?.stop()
  })

  it('TC-ENGINE-001: 到点触发 → CAS 抢占成功并执行（executeTask → finalizeExecution）', async () => {
    engine = new CronEngine({ maxConcurrent: 2 })
    engine.start() // 空任务启动，缓冲为空

    const dueRow = makePendingRow({ id: 'exec-due', task_id: 'task-due', scheduled_at: Date.now() - 1000 })
    mockGet.mockReturnValueOnce(dueRow)
    expect(engine.enqueuePendingExecution('task-due')).toBe(true)

    mockRun.mockReturnValue({ changes: 1 }) // casRunning 抢占成功
    mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW) // pop 后执行前 DB 复查：任务活跃
    await tickOnce(engine)

    // CAS 抢占 SQL（pending → running）已执行
    expect(mockPrepare.mock.calls.some(([sql]) => String(sql).includes("status = 'running'"))).toBe(true)
    // 执行器以该执行记录被调用
    expect(executeTask).toHaveBeenCalledTimes(1)
    expect(vi.mocked(executeTask).mock.calls[0][0].id).toBe('exec-due')
    // 执行后进入收尾流程
    expect(finalizeExecution).toHaveBeenCalledTimes(1)
    // 已从缓冲弹出
    expect(engine.getBufferedExecutions()).toHaveLength(0)
    expect(engine.getStatus().runningCount).toBe(1)
  })

  it('TC-ENGINE-003: 并发满第 4 个 → 重新入堆延迟执行，不溢出并发上限', async () => {
    engine = new CronEngine({ maxConcurrent: 3, bufferSize: 10 })
    engine.start()

    // 依次入堆 4 条已到期执行（scheduled_at 递增保证弹出顺序）
    for (let i = 1; i <= 4; i++) {
      mockGet.mockReturnValueOnce(
        makePendingRow({ id: `exec-${i}`, task_id: `task-${i}`, scheduled_at: Date.now() - 10_000 + i }),
      )
      expect(engine.enqueuePendingExecution(`task-${i}`)).toBe(true)
    }

    // 执行器永不返回，模拟长任务占满并发
    vi.mocked(executeTask).mockImplementation(() => new Promise(() => {}))
    mockRun.mockReturnValue({ changes: 1 })
    // 每次 pop 后执行前 DB 复查：4 次 tick 各 1 次（任务均活跃）
    mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW)
      .mockReturnValueOnce(ACTIVE_TASK_ROW)
      .mockReturnValueOnce(ACTIVE_TASK_ROW)
      .mockReturnValueOnce(ACTIVE_TASK_ROW)

    await tickOnce(engine)
    await tickOnce(engine)
    await tickOnce(engine)
    expect(engine.getStatus().runningCount).toBe(3)

    await tickOnce(engine) // 第 4 个：并发已满

    // 前 3 个执行中，第 4 个未执行且重新入堆
    expect(executeTask).toHaveBeenCalledTimes(3)
    expect(engine.getStatus().runningCount).toBe(3)
    const buffered = engine.getBufferedExecutions()
    expect(buffered).toHaveLength(1)
    expect(buffered[0].id).toBe('exec-4')
    const { logger } = await import('../../logger')
    expect(logger.logSystem).toHaveBeenCalledWith('CronEngine: concurrency_limit', expect.objectContaining({ running: 3, maxConcurrent: 3 }))
  })

  it('TC-ENGINE-004: 缓冲满时 refill 跳过剩余任务，不溢出容量', async () => {
    engine = new CronEngine({ bufferSize: 1 })
    const rows = [makeTaskRow({ id: 'task-a', schedule_cron: '0 8 * * *', schedule_raw: '0 8 * * *' }), makeTaskRow({ id: 'task-b', schedule_cron: '0 9 * * *', schedule_raw: '0 9 * * *' })]
    // 启动流程 all() 顺序：repair → loadTasks → findRunning → findMissed
    mockAll.mockReturnValueOnce(rows as any).mockReturnValueOnce(rows as any).mockReturnValueOnce([]).mockReturnValueOnce([])
    // 启动期 fillBuffer：DB 活跃复查不通过（get 默认 undefined → 任务视为不存在）→ 不入堆，缓冲保持为空
    engine.start()
    expect(engine.getBufferedExecutions()).toHaveLength(0)
    const runsBefore = mockRun.mock.calls.length

    // tick 触发 refill：task-a 走"活跃复查 → 无 pending → 创建 → 读回"入堆
    mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW).mockReturnValueOnce(undefined).mockReturnValueOnce(
      makePendingRow({ id: 'exec-a', task_id: 'task-a', scheduled_at: Date.now() + 300_000 }),
    )
    await tickOnce(engine)

    // 容量 1：只填入 task-a 的执行，task-b 因缓冲满被跳过（无新增 INSERT）
    const buffered = engine.getBufferedExecutions()
    expect(buffered).toHaveLength(1)
    expect(buffered[0].taskId).toBe('task-a')
    expect(mockRun.mock.calls.length - runsBefore).toBe(1)
  })

  it('TC-ENGINE-005: CAS 抢占失败 → 跳过不执行（不入堆不执行）', async () => {
    engine = new CronEngine()
    engine.start()

    const dueRow = makePendingRow({ id: 'exec-raced', task_id: 'task-raced', scheduled_at: Date.now() - 1000 })
    mockGet.mockReturnValueOnce(dueRow)
    expect(engine.enqueuePendingExecution('task-raced')).toBe(true)

    mockRun.mockReturnValue({ changes: 0 }) // CAS 抢占失败（已被其他进程抢占）
    mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW) // pop 后执行前 DB 复查：任务活跃
    await tickOnce(engine)

    // 不执行、不收尾，弹出后也不重新入堆
    expect(executeTask).not.toHaveBeenCalled()
    expect(finalizeExecution).not.toHaveBeenCalled()
    expect(engine.getBufferedExecutions()).toHaveLength(0)
    expect(engine.getStatus().runningCount).toBe(0)
    const { logger } = await import('../../logger')
    expect(logger.logSystem).toHaveBeenCalledWith('CronEngine: cas_failed', expect.objectContaining({ executionId: 'exec-raced' }))
  })

  it('TC-ENGINE-008: 续期 Execution 在 finalize 后入堆，interval 任务连续 3 个周期都能触发', async () => {
    engine = new CronEngine({ maxConcurrent: 1 })
    engine.start()

    mockRun.mockReturnValue({ changes: 1 }) // CAS 抢占成功
    vi.mocked(executeTask).mockResolvedValue({ status: 'success', result: 'ok', duration: 1, attempts: 1 })

    const tid = 'task-cycle'
    const base = Date.now()
    // 周期 1：到期执行入堆 → 执行前预检查 → resolveTask 读回任务定义 → finalize 后 re-push 读到周期 2 的 pending
    mockGet.mockReturnValueOnce(makePendingRow({ id: 'exec-c1', task_id: tid, scheduled_at: base - 1000 }))
    mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW) // executeExecution 执行前 DB 复查
    mockGet.mockReturnValueOnce(makeTaskRow({ id: tid })) // resolveTask 读回任务定义
    mockGet.mockReturnValueOnce(makePendingRow({ id: 'exec-c2', task_id: tid, scheduled_at: base - 500 }))
    expect(engine.enqueuePendingExecution(tid)).toBe(true)

    await tickOnce(engine)
    await vi.waitFor(() => expect(engine.getBufferedExecutions().some(e => e.id === 'exec-c2')).toBe(true))

    // 周期 2
    mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW)
    mockGet.mockReturnValueOnce(makeTaskRow({ id: tid }))
    mockGet.mockReturnValueOnce(makePendingRow({ id: 'exec-c3', task_id: tid, scheduled_at: base - 250 }))
    await tickOnce(engine)
    await vi.waitFor(() => expect(engine.getBufferedExecutions().some(e => e.id === 'exec-c3')).toBe(true))

    // 周期 3（re-push 无下一条 → 默认 undefined）
    mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW)
    mockGet.mockReturnValueOnce(makeTaskRow({ id: tid }))
    await tickOnce(engine)
    await vi.waitFor(() => expect(engine.getStatus().runningCount).toBe(0))

    expect(executeTask).toHaveBeenCalledTimes(3)
    expect(vi.mocked(executeTask).mock.calls.map(c => (c[0] as { id: string }).id))
      .toEqual(['exec-c1', 'exec-c2', 'exec-c3'])
  })

  it('TC-ENGINE-012: executeExecution 对已删除任务（DB 无行）跳过执行并 markCancelled', async () => {
    engine = new CronEngine()
    engine.start()

    mockGet.mockReturnValueOnce(makePendingRow({ id: 'exec-gone', task_id: 'task-gone', scheduled_at: Date.now() - 1000 }))
    expect(engine.enqueuePendingExecution('task-gone')).toBe(true)

    await tickOnce(engine)
    await vi.waitFor(() => expect(engine.getStatus().runningCount).toBe(0))

    // 不执行、不收尾；执行记录被置为 cancelled
    expect(executeTask).not.toHaveBeenCalled()
    expect(finalizeExecution).not.toHaveBeenCalled()
    expect(mockPrepare.mock.calls.some(([sql]) => String(sql).includes("status = 'cancelled'"))).toBe(true)
    const { logger } = await import('../../logger')
    expect(logger.logSystem).toHaveBeenCalledWith(
      'CronEngine: execution_skipped_task_gone',
      expect.objectContaining({ executionId: 'exec-gone' }),
    )
  })

  it('TC-ENGINE-006: 单个执行抛异常 → 记日志走失败收尾，主循环不受影响', async () => {
    engine = new CronEngine()
    engine.start()

    mockGet.mockReturnValueOnce(makePendingRow({ id: 'exec-boom', task_id: 'task-boom', scheduled_at: Date.now() - 1000 }))
    expect(engine.enqueuePendingExecution('task-boom')).toBe(true)
    mockGet.mockReturnValueOnce(makePendingRow({ id: 'exec-next', task_id: 'task-next', scheduled_at: Date.now() - 900 }))
    expect(engine.enqueuePendingExecution('task-next')).toBe(true)

    vi.mocked(executeTask)
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ status: 'success', result: 'ok', duration: 1, attempts: 1 })
    mockRun.mockReturnValue({ changes: 1 })

    mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW) // 第 1 次 pop 后执行前 DB 复查：任务活跃
    await tickOnce(engine)
    // 异步异常落地：走失败收尾而非击穿主循环
    await vi.waitFor(() => expect(finalizeExecution).toHaveBeenCalledTimes(1))
    expect(vi.mocked(finalizeExecution).mock.calls[0][2]).toMatchObject({ status: 'failed', error: 'boom' })
    const { logger } = await import('../../logger')
    expect(logger.logSystem).toHaveBeenCalledWith('CronEngine: execution_error', expect.objectContaining({ error: 'boom' }))

    // 主循环不受影响：下一条执行照常触发
    mockGet.mockReturnValueOnce(ACTIVE_TASK_ROW) // 第 2 次 pop 后执行前 DB 复查：任务活跃
    await tickOnce(engine)
    expect(executeTask).toHaveBeenCalledTimes(2)
    expect(vi.mocked(executeTask).mock.calls[1][0].id).toBe('exec-next')
    expect(engine.getStatus().running).toBe(true)
  })
})

describe('CronEngine - 单例', () => {
  beforeEach(() => {
    ;(globalThis as any).__napcatCronEngine = undefined
  })

  it('getCronEngine 应该返回同一个实例', () => {
    const engine1 = getCronEngine()
    const engine2 = getCronEngine()
    expect(engine1).toBe(engine2)
  })
})

describe('CronEngine - rowToTask 类型映射', () => {
  let engine: CronEngine

  beforeEach(() => {
    (globalThis as any).__napcatCronEngine = undefined
    engine = new CronEngine()
  })

  afterEach(() => {
    engine.stop()
  })

  it('应该将 at 类型映射为 oneTime', () => {
    // 通过 registerTask 和 getStatus 验证类型映射
    // rowToTask 是私有方法，通过 loadTasks 间接测试
    // 这里我们直接测试 registerTask 的行为
    const task = makeTask({
      schedule: { type: 'oneTime', at: Math.floor(Date.now() / 1000) + 3600 },
    })
    engine.registerTask(task)

    const status = engine.getStatus()
    expect(status.totalTasks).toBe(1)
    expect(status.enabledTasks).toBe(1)
  })

  it('应该将 every 类型映射为 interval', () => {
    const task = makeTask({
      schedule: { type: 'interval', interval: 3600 },
    })
    engine.registerTask(task)

    const status = engine.getStatus()
    expect(status.totalTasks).toBe(1)
  })

  it('应该将 cron 类型映射为 cron', () => {
    const task = makeTask({
      schedule: { type: 'cron', expression: '0 9 * * *' },
    })
    engine.registerTask(task)

    const status = engine.getStatus()
    expect(status.totalTasks).toBe(1)
  })

  it('应该正确处理 endTime 字段', () => {
    const endTime = Date.now() + 86400000
    const task = makeTask({
      schedule: { type: 'interval', interval: 3600 },
      endTime,
    })
    engine.registerTask(task)

    const status = engine.getStatus()
    expect(status.totalTasks).toBe(1)
  })

  it('getBufferedExecutions 应该返回缓冲内容', () => {
    const buffered = engine.getBufferedExecutions()
    expect(buffered).toEqual([])
  })
})

describe('CronEngine v2 缓冲/租约/日志回归', () => {
  let engine: CronEngine

  beforeEach(() => {
    (globalThis as any).__napcatCronEngine = undefined
    engine = new CronEngine()
  })

  afterEach(() => {
    engine.stop()
  })

  it('默认 bufferSize >= 20 个活跃任务额度，避免第 16-20 个任务饥饿', () => {
    const buffer = (engine as unknown as { buffer: { maxSize: number } }).buffer
    expect(buffer.maxSize).toBeGreaterThanOrEqual(20)
  })

  it('无待执行任务 tick 不再每 10s 刷 CronEngine: buffer_refilled 日志', async () => {
    const { logger } = await import('../../logger')
    engine.start()
    vi.mocked(logger.logSystem).mockClear()

    await (engine as unknown as { tick: () => Promise<void> }).tick()

    expect(logger.logSystem).not.toHaveBeenCalledWith(
      'CronEngine: buffer_refilled',
      expect.anything(),
    )
  })

  it('未抢到 SQLite 租约的实例进入 standby，不巡检/不执行', async () => {
    const lease = await import('../engine/lease')
    const { logger } = await import('../../logger')
    vi.mocked(lease.acquireOrRenewLease).mockReturnValue(false)
    vi.mocked(logger.logSystem).mockClear()
    try {
      engine.start()
      expect(engine.getStatus().leaseOwned).toBe(false)

      await (engine as unknown as { tick: () => Promise<void> }).tick()
      expect(engine.getStatus().leaseOwned).toBe(false)
      expect(logger.logSystem).toHaveBeenCalledWith('CronEngine: lease_held_by_other', expect.anything())
    } finally {
      vi.mocked(lease.acquireOrRenewLease).mockReturnValue(true)
    }
  })
})
