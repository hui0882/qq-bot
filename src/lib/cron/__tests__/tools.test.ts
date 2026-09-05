/**
 * 定时任务工具函数单元测试
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// Hoisted mocks for createFirstExecution test
const {
  mockCreateExecution,
  mockComputeNextExecutionTime,
  mockCancelPendingByTask,
  mockDeleteExecutionsByTask,
  mockRegisterTask,
  mockUnregisterTask,
  mockLogSystem,
} = vi.hoisted(() => ({
  mockCreateExecution: vi.fn(),
  mockComputeNextExecutionTime: vi.fn(),
  mockCancelPendingByTask: vi.fn(),
  mockDeleteExecutionsByTask: vi.fn(),
  mockRegisterTask: vi.fn(),
  mockUnregisterTask: vi.fn(),
  mockLogSystem: vi.fn(),
}))

import { executeCronToolCall, CRON_TOOLS, CRON_SYSTEM_PROMPT, parsedToScheduleConfig, createFirstExecution } from '../tools'
import { getCronEngine } from '../engine'

// Mock dependencies
vi.mock('../store', () => ({
  createTask: vi.fn(),
  getUserTaskCount: vi.fn(),
  updateTask: vi.fn(),
  getUserTasks: vi.fn(),
  getTask: vi.fn(),
  deleteTask: vi.fn(),
  getTaskLogs: vi.fn(),
}))

vi.mock('../engine', () => ({
  getCronEngine: vi.fn(() => ({
    unregisterTask: mockUnregisterTask,
    registerTask: mockRegisterTask,
  })),
}))

vi.mock('../parser', () => ({
  parseSchedule: vi.fn(),
  calculateNextRun: vi.fn(),
  cronToReadable: vi.fn(),
  applyTimeShift: vi.fn(),
  parseTimeShiftSeconds: vi.fn(),
}))

vi.mock('../engine/processor', () => ({
  createExecution: mockCreateExecution,
  computeNextExecutionTime: mockComputeNextExecutionTime,
  cancelPendingByTask: mockCancelPendingByTask,
  deleteExecutionsByTask: mockDeleteExecutionsByTask,
}))

vi.mock('../../logger', () => ({
  logger: {
    logSystem: mockLogSystem,
  },
}))

describe('CRON_TOOLS', () => {
  it('应该定义 create_scheduled_task 工具', () => {
    // 7 个单任务工具 + 4 个批量工具
    expect(CRON_TOOLS.length).toBe(11)
    expect(CRON_TOOLS[0].function.name).toBe('create_scheduled_task')
  })

  it('应该有正确的参数定义', () => {
    const tool = CRON_TOOLS[0].function
    const params = tool.parameters

    expect(params.required).toContain('name')
    expect(params.required).toContain('schedule_type')
    expect(params.required).toContain('schedule_config')
    expect(params.required).toContain('prompt')

    expect(params.properties.name.type).toBe('string')
    expect(params.properties.schedule_type.type).toBe('string')
    expect(params.properties.schedule_config.type).toBe('object')
    expect(params.properties.prompt.type).toBe('string')
    expect(params.properties.silent.type).toBe('boolean')
    expect(params.properties.outputFormat.type).toBe('string')
  })

  it('update_scheduled_task 应声明 schedule_type 与 schedule_config（与实现一致，模型可结构化传参）', () => {
    const updateTool = CRON_TOOLS.find((t) => t.function.name === 'update_scheduled_task')
    expect(updateTool).toBeDefined()

    const props = updateTool!.function.parameters.properties as Record<string, any>
    // 实现已支持 schedule_type + schedule_config 结构化改调度，schema 必须声明
    expect(props.schedule_type).toBeDefined()
    expect(props.schedule_type.enum).toEqual(['oneTime', 'cron', 'interval'])
    expect(props.schedule_config).toBeDefined()
    expect(props.schedule_config.type).toBe('object')
    // schedule 调度串参数保留向后兼容
    expect(props.schedule).toBeDefined()
    expect(props.schedule.type).toBe('string')
  })
})

describe('CRON_SYSTEM_PROMPT', () => {
  it('update 指引应包含结构化传参说明（schedule_type + schedule_config）', () => {
    expect(CRON_SYSTEM_PROMPT).toContain('schedule_type')
    expect(CRON_SYSTEM_PROMPT).toContain('schedule_config')
    expect(CRON_SYSTEM_PROMPT).toContain('update_scheduled_task')
  })
})

describe('executeCronToolCall', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('应该处理未知工具', async () => {
    const result = await executeCronToolCall('unknown_tool', {}, '123456')
    expect(result).toContain('未知的定时任务工具')
  })

  it('应该验证必需参数 - 缺少名称', async () => {
    const result = await executeCronToolCall('create_scheduled_task', {}, '123456')
    expect(result).toContain('缺少任务名称')
  })

  it('应该验证必需参数 - 缺少 schedule_type', async () => {
    const result = await executeCronToolCall('create_scheduled_task', {
      name: '测试',
    }, '123456')
    expect(result).toContain('缺少任务类型')
  })

  it('应该验证必需参数 - 缺少 schedule_config', async () => {
    const result = await executeCronToolCall('create_scheduled_task', {
      name: '测试',
      schedule_type: 'cron',
    }, '123456')
    expect(result).toContain('缺少调度配置')
  })

  it('应该验证必需参数 - 缺少 prompt', async () => {
    const result = await executeCronToolCall('create_scheduled_task', {
      name: '测试',
      schedule_type: 'cron',
      schedule_config: { time: '09:00' },
    }, '123456')
    expect(result).toContain('缺少任务提示词')
  })

  it('应该检查任务数量上限（上限 20）', async () => {
    const { getUserTaskCount } = await import('../store')
    vi.mocked(getUserTaskCount).mockReturnValue(20)

    const result = await executeCronToolCall('create_scheduled_task', {
      name: '测试',
      schedule_type: 'cron',
      schedule_config: { time: '09:00' },
      prompt: '测试提示词',
    }, '123456')

    expect(result).toContain('已达 20 个任务上限')
  })

  it('应该成功创建任务', async () => {
    const { createTask, getUserTaskCount, updateTask } = await import('../store')
    const { getCronEngine } = await import('../engine')
    const { parseSchedule, calculateNextRun } = await import('../parser')

    vi.mocked(getUserTaskCount).mockReturnValue(0)
    vi.mocked(parseSchedule).mockReturnValue({ type: 'cron', cron: '0 9 * * *' })
    vi.mocked(calculateNextRun).mockReturnValue(Math.floor(Date.now() / 1000) + 3600)
    vi.mocked(createTask).mockReturnValue({
      id: 'test-id',
      userId: '123456',
      name: '测试任务',
      scheduleRaw: '0 9 * * *',
      prompt: '测试提示词',
      silent: false,
      enabled: true,
      runCount: 0,
      retryCount: 0,
      outputFormat: 'text',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as any)

    const result = await executeCronToolCall('create_scheduled_task', {
      name: '测试任务',
      schedule_type: 'cron',
      schedule_config: { time: '09:00' },
      prompt: '测试提示词',
    }, '123456')

    expect(result).toContain('定时任务创建成功')
    expect(result).toContain('测试任务')
    expect(createTask).toHaveBeenCalled()
    expect(updateTask).toHaveBeenCalled()
    expect(getCronEngine).toHaveBeenCalled()
  })

  it('应该支持 oneTime 类型任务创建', async () => {
    const { createTask, getUserTaskCount, updateTask } = await import('../store')
    const { getCronEngine } = await import('../engine')
    const { parseSchedule, calculateNextRun } = await import('../parser')

    vi.mocked(getUserTaskCount).mockReturnValue(0)
    vi.mocked(parseSchedule).mockReturnValue({ type: 'at', at: Math.floor(Date.now() / 1000) + 3600 })
    vi.mocked(calculateNextRun).mockReturnValue(Math.floor(Date.now() / 1000) + 3600)
    vi.mocked(createTask).mockReturnValue({
      id: 'test-id',
      userId: '123456',
      name: '一次性任务',
      scheduleRaw: 'at 2026-08-01T09:00',
      prompt: '执行一次性任务',
      silent: false,
      enabled: true,
      runCount: 0,
      retryCount: 0,
      outputFormat: 'text',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as any)

    const result = await executeCronToolCall('create_scheduled_task', {
      name: '一次性任务',
      schedule_type: 'oneTime',
      schedule_config: { at: '2026-08-01T09:00' },
      prompt: '执行一次性任务',
    }, '123456')

    expect(result).toContain('定时任务创建成功')
    expect(result).toContain('一次性任务')
  })

  it('应该支持 interval 类型任务创建（生成 every 调度串）', async () => {
    const { createTask, getUserTaskCount, updateTask } = await import('../store')
    const { getCronEngine } = await import('../engine')
    const { parseSchedule, calculateNextRun } = await import('../parser')

    vi.mocked(getUserTaskCount).mockReturnValue(0)
    vi.mocked(parseSchedule).mockReturnValue({ type: 'every', interval: 1800 })
    vi.mocked(calculateNextRun).mockReturnValue(Math.floor(Date.now() / 1000) + 60)
    vi.mocked(createTask).mockReturnValue({
      id: 'test-id',
      userId: '123456',
      name: '间隔任务',
      scheduleRaw: 'every 30m',
      prompt: '执行间隔任务',
      silent: false,
      enabled: true,
      runCount: 0,
      retryCount: 0,
      outputFormat: 'text',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as any)

    const result = await executeCronToolCall('create_scheduled_task', {
      name: '间隔任务',
      schedule_type: 'interval',
      schedule_config: { first_run: '09:00', interval_value: 30, interval_unit: 'm' },
      prompt: '执行间隔任务',
    }, '123456')

    expect(result).toContain('定时任务创建成功')
    expect(result).toContain('间隔任务')
    // 修复：interval_value + interval_unit 应组合为引擎可解析的 every 调度串，而非被丢弃
    expect(parseSchedule).toHaveBeenCalledWith('every 30m')
    expect(updateTask).toHaveBeenCalledWith('test-id', expect.objectContaining({
      scheduleType: 'every',
      scheduleInterval: 1800,
    }))
    // 新任务应注册到引擎（而非无操作 unregisterTask）
    expect(getCronEngine).toHaveBeenCalled()
  })

  it('interval 类型缺少 interval_value 时回退为 at first_run', async () => {
    const { createTask, getUserTaskCount } = await import('../store')
    const { parseSchedule, calculateNextRun } = await import('../parser')

    vi.mocked(getUserTaskCount).mockReturnValue(0)
    vi.mocked(parseSchedule).mockReturnValue({ type: 'at', at: Math.floor(Date.now() / 1000) + 3600 })
    vi.mocked(calculateNextRun).mockReturnValue(Math.floor(Date.now() / 1000) + 3600)
    mockComputeNextExecutionTime.mockReturnValue(null)
    vi.mocked(createTask).mockReturnValue({
      id: 'test-id',
      userId: '123456',
      name: '间隔任务',
      scheduleRaw: 'at 09:00',
      prompt: '执行间隔任务',
      silent: false,
      enabled: true,
      runCount: 0,
      retryCount: 0,
      outputFormat: 'text',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as any)

    const result = await executeCronToolCall('create_scheduled_task', {
      name: '间隔任务',
      schedule_type: 'interval',
      schedule_config: { first_run: '09:00' },
      prompt: '执行间隔任务',
    }, '123456')

    expect(result).toContain('定时任务创建成功')
    expect(parseSchedule).toHaveBeenCalledWith('at 09:00')
  })

  it('interval 类型缺少全部参数时回退为 at 08:00', async () => {
    const { createTask, getUserTaskCount } = await import('../store')
    const { parseSchedule, calculateNextRun } = await import('../parser')

    vi.mocked(getUserTaskCount).mockReturnValue(0)
    vi.mocked(parseSchedule).mockReturnValue({ type: 'at', at: Math.floor(Date.now() / 1000) + 3600 })
    vi.mocked(calculateNextRun).mockReturnValue(Math.floor(Date.now() / 1000) + 3600)
    mockComputeNextExecutionTime.mockReturnValue(null)
    vi.mocked(createTask).mockReturnValue({
      id: 'test-id',
      userId: '123456',
      name: '间隔任务',
      scheduleRaw: 'at 08:00',
      prompt: '执行间隔任务',
      silent: false,
      enabled: true,
      runCount: 0,
      retryCount: 0,
      outputFormat: 'text',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as any)

    const result = await executeCronToolCall('create_scheduled_task', {
      name: '间隔任务',
      schedule_type: 'interval',
      schedule_config: {},
      prompt: '执行间隔任务',
    }, '123456')

    expect(result).toContain('定时任务创建成功')
    expect(parseSchedule).toHaveBeenCalledWith('at 08:00')
  })

  it('创建任务时通过 createFirstExecution 生成首次执行并注册引擎', async () => {
    const { createTask, getUserTaskCount } = await import('../store')
    const { getCronEngine } = await import('../engine')
    const { parseSchedule, calculateNextRun } = await import('../parser')

    // 固定引擎实例，便于断言注册行为
    const mockRegisterTask = vi.fn()
    const mockUnregisterTask = vi.fn()
    vi.mocked(getCronEngine).mockReturnValue({
      registerTask: mockRegisterTask,
      unregisterTask: mockUnregisterTask,
    } as any)

    vi.mocked(getUserTaskCount).mockReturnValue(0)
    vi.mocked(parseSchedule).mockReturnValue({ type: 'every', interval: 1800 })
    vi.mocked(calculateNextRun).mockReturnValue(Math.floor(Date.now() / 1000) + 3600)
    const now = Date.now()
    mockComputeNextExecutionTime.mockReturnValue(now + 60000)
    vi.mocked(createTask).mockReturnValue({
      id: 'test-id',
      userId: '123456',
      name: '间隔任务',
      scheduleRaw: 'every 30m',
      prompt: '执行间隔任务',
      silent: false,
      enabled: true,
      runCount: 0,
      retryCount: 0,
      outputFormat: 'text',
      createdAt: now,
      updatedAt: now,
    } as any)

    const result = await executeCronToolCall('create_scheduled_task', {
      name: '间隔任务',
      schedule_type: 'interval',
      schedule_config: { interval_value: 30, interval_unit: 'm' },
      prompt: '执行间隔任务',
    }, '123456')

    expect(result).toContain('定时任务创建成功')

    // createFirstExecution 收到合并了 updates 的任务对象，以及 parsedToScheduleConfig(parsed) 的结果
    expect(mockComputeNextExecutionTime).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'test-id',
        schedule: { type: 'interval', interval: 1800 },
      }),
      expect.any(Number),
    )

    // createExecution 参数正确（写 task_executions 表，使任务真正生效）
    expect(mockCreateExecution).toHaveBeenCalledWith(expect.objectContaining({
      taskId: 'test-id',
      userId: '123456',
      scheduledAt: now + 60000,
      status: 'pending',
      scheduleType: 'interval',
      taskName: '间隔任务',
      prompt: '执行间隔任务',
      outputFormat: 'text',
      attempts: 0,
      maxRetries: 2,
    }))

    // 任务注册到引擎（而非无操作 unregisterTask）
    expect(mockRegisterTask).toHaveBeenCalledWith(expect.objectContaining({ id: 'test-id' }))
    expect(mockUnregisterTask).not.toHaveBeenCalled()
  })

  it('恢复 at 类型任务时计算失败应重置为 every 1d', async () => {
    const { getTask, updateTask } = await import('../store')
    const { calculateNextRun } = await import('../parser')

    const task = {
      id: 'test-id',
      userId: '123456',
      name: '一次性任务',
      scheduleType: 'at',
      scheduleRaw: 'at 09:00',
      scheduleAt: Math.floor(Date.now() / 1000) - 3600,
      prompt: '测试提示词',
      silent: false,
      enabled: false,
      runCount: 1,
      retryCount: 0,
      outputFormat: 'text',
      createdAt: 1,
      updatedAt: 1,
      nextRunAt: 0,
    } as any
    vi.mocked(getTask).mockReturnValue(task)

    // 第一次计算（at 时间已过）抛错 → 应回退 every 1d；第二次计算（every 1d）成功
    vi.mocked(calculateNextRun)
      .mockImplementationOnce(() => { throw new Error('时间已过') })
      .mockReturnValue(Math.floor(Date.now() / 1000) + 86400)

    const result = await executeCronToolCall('resume_scheduled_task', { task_id: 'test-id' }, '123456')

    expect(result).toContain('已恢复任务')
    expect(updateTask).toHaveBeenCalledWith('test-id', expect.objectContaining({
      enabled: true,
      scheduleType: 'every',
      scheduleInterval: 86400,
      scheduleAt: undefined,
    }))
  })

  it('应该拒绝不支持的 schedule_type', async () => {
    const { getUserTaskCount } = await import('../store')
    vi.mocked(getUserTaskCount).mockReturnValue(0)

    const result = await executeCronToolCall('create_scheduled_task', {
      name: '测试',
      schedule_type: 'unknown_type',
      schedule_config: {},
      prompt: '测试提示词',
    }, '123456')

    expect(result).toContain('不支持的任务类型')
  })

  it('应该处理 list_scheduled_tasks 工具调用', async () => {
    const { getUserTasks } = await import('../store')
    vi.mocked(getUserTasks).mockReturnValue([])

    const result = await executeCronToolCall('list_scheduled_tasks', {}, '123456')
    expect(result).toContain('还没有定时任务')
  })

  it('应该处理 get_scheduled_task_detail 工具调用 - 缺少 task_id', async () => {
    const result = await executeCronToolCall('get_scheduled_task_detail', {}, '123456')
    expect(result).toContain('缺少任务 ID')
  })

  it('应该处理 update_scheduled_task 工具调用 - 缺少 task_id', async () => {
    const result = await executeCronToolCall('update_scheduled_task', {}, '123456')
    expect(result).toContain('缺少任务 ID')
  })

  it('应该处理 delete_scheduled_task 工具调用 - 缺少 task_id', async () => {
    const result = await executeCronToolCall('delete_scheduled_task', {}, '123456')
    expect(result).toContain('缺少任务 ID')
  })

  it('应该处理 pause_scheduled_task 工具调用 - 缺少 task_id', async () => {
    const result = await executeCronToolCall('pause_scheduled_task', {}, '123456')
    expect(result).toContain('缺少任务 ID')
  })

  it('应该处理 resume_scheduled_task 工具调用 - 缺少 task_id', async () => {
    const result = await executeCronToolCall('resume_scheduled_task', {}, '123456')
    expect(result).toContain('缺少任务 ID')
  })
})

describe('parsedToScheduleConfig', () => {
  it('应该将 at 类型映射为 oneTime', () => {
    const result = parsedToScheduleConfig({ type: 'at', at: 1234567890 })
    expect(result.type).toBe('oneTime')
    expect(result.at).toBe(1234567890)
  })

  it('应该将 every 类型映射为 interval', () => {
    const result = parsedToScheduleConfig({ type: 'every', interval: 300 })
    expect(result.type).toBe('interval')
    expect(result.interval).toBe(300)
  })

  it('应该将 cron 类型映射为 cron', () => {
    const result = parsedToScheduleConfig({ type: 'cron', cron: '0 9 * * *' })
    expect(result.type).toBe('cron')
    expect(result.expression).toBe('0 9 * * *')
  })

  it('应该将未知类型默认为 cron', () => {
    const result = parsedToScheduleConfig({ type: 'unknown', cron: '0 9 * * *' })
    expect(result.type).toBe('cron')
  })
})

describe('createFirstExecution', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function makeTask(overrides: Record<string, any> = {}): any {
    return {
      id: 'test-id',
      userId: '123456',
      name: '测试任务',
      scheduleRaw: 'every 30m',
      prompt: '测试提示词',
      tools: ['tool-a'],
      silent: false,
      enabled: true,
      runCount: 0,
      retryCount: 0,
      outputFormat: 'text',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...overrides,
    }
  }

  it('应该创建第一条 Execution 并注册到引擎', async () => {
    const { getCronEngine } = await import('../engine')
    const mockRegisterTask = vi.fn()
    vi.mocked(getCronEngine).mockReturnValue({
      registerTask: mockRegisterTask,
      unregisterTask: vi.fn(),
    } as any)

    mockComputeNextExecutionTime.mockReturnValue(Date.now() + 60000)
    mockCreateExecution.mockReturnValue('exec-id')

    const task = makeTask({ scheduleRaw: '0 9 * * *' })
    const parsedSchedule = { type: 'cron', expression: '0 9 * * *' } as any

    createFirstExecution(task, parsedSchedule)

    expect(mockRegisterTask).toHaveBeenCalled()
  })

  it('computeNextExecutionTime 有值时 createExecution 参数正确且注册引擎', async () => {
    const { getCronEngine } = await import('../engine')
    const mockRegisterTask = vi.fn()
    vi.mocked(getCronEngine).mockReturnValue({
      registerTask: mockRegisterTask,
      unregisterTask: vi.fn(),
    } as any)

    const now = Date.now()
    mockComputeNextExecutionTime.mockReturnValue(now + 120000)
    mockCreateExecution.mockReturnValue('exec-id')

    const task = makeTask()
    const parsedSchedule = { type: 'interval', interval: 1800 } as any

    createFirstExecution(task, parsedSchedule)

    // createExecution 收到完整的执行记录参数（写 task_executions 表）
    expect(mockCreateExecution).toHaveBeenCalledWith(expect.objectContaining({
      taskId: 'test-id',
      userId: '123456',
      scheduledAt: now + 120000,
      status: 'pending',
      scheduleType: 'interval',
      taskName: '测试任务',
      prompt: '测试提示词',
      tools: JSON.stringify(['tool-a']),
      outputFormat: 'text',
      attempts: 0,
      maxRetries: 2,
    }))

    // 引擎收到带 parsedSchedule 的任务
    expect(mockRegisterTask).toHaveBeenCalledWith(expect.objectContaining({
      id: 'test-id',
      schedule: { type: 'interval', interval: 1800 },
    }))
  })

  it('computeNextExecutionTime 返回 null 时不创建 Execution 但仍注册引擎', async () => {
    const { getCronEngine } = await import('../engine')
    const mockRegisterTask = vi.fn()
    vi.mocked(getCronEngine).mockReturnValue({
      registerTask: mockRegisterTask,
      unregisterTask: vi.fn(),
    } as any)

    // 首次执行时间已过（如 at 类型时间已过）→ 不产生执行记录
    mockComputeNextExecutionTime.mockReturnValue(null)

    createFirstExecution(makeTask(), { type: 'interval', interval: 1800 } as any)

    expect(mockCreateExecution).not.toHaveBeenCalled()
    expect(mockRegisterTask).toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// 单任务工具改造（Spec 第 8 章 TC-TOOL-001 ~ 012）
// ---------------------------------------------------------------------------

/** 构造完整 CronTask 形状的任务对象（mock store 返回值用） */
function makeCronTask(overrides: Record<string, any> = {}): any {
  const now = Date.now()
  return {
    id: 'test-task-id',
    userId: '123456',
    name: '测试任务',
    scheduleRaw: 'every 30m',
    scheduleType: 'every',
    scheduleInterval: 1800,
    prompt: '测试提示词',
    silent: false,
    enabled: true,
    runCount: 0,
    retryCount: 0,
    outputFormat: 'text',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

describe('TC-TOOL 单任务工具改造', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // 恢复引擎 mock 默认实现（前置用例可能用 mockReturnValue 覆盖过）
    vi.mocked(getCronEngine).mockImplementation(() => ({
      registerTask: mockRegisterTask,
      unregisterTask: mockUnregisterTask,
    } as any))
    mockComputeNextExecutionTime.mockReturnValue(Date.now() + 60_000)
    mockCreateExecution.mockReturnValue('exec-id')
  })

  it('TC-TOOL-001: create oneTime 创建成功且回显含下次执行时间', async () => {
    const { createTask, getUserTaskCount } = await import('../store')
    const { parseSchedule, calculateNextRun } = await import('../parser')

    vi.mocked(getUserTaskCount).mockReturnValue(0)
    vi.mocked(parseSchedule).mockReturnValue({ type: 'at', at: Math.floor(Date.now() / 1000) + 3600 })
    vi.mocked(calculateNextRun).mockReturnValue(Math.floor(Date.now() / 1000) + 3600)
    vi.mocked(createTask).mockReturnValue(
      makeCronTask({ id: 'test-id', name: '单次任务', scheduleRaw: 'at 2026-09-06T10:00', scheduleType: 'cron' }),
    )

    const result = await executeCronToolCall('create_scheduled_task', {
      name: '单次任务',
      schedule_type: 'oneTime',
      schedule_config: { at: '2026-09-06T10:00' },
      prompt: '提醒我喝水',
    }, '123456')

    expect(result).toContain('定时任务创建成功')
    expect(result).toContain('下次执行：')
  })

  it('TC-TOOL-002: create cron（time+weekdays）cron 表达式正确（7=周日转换）', async () => {
    const { createTask, getUserTaskCount } = await import('../store')
    const { parseSchedule, calculateNextRun } = await import('../parser')

    vi.mocked(getUserTaskCount).mockReturnValue(0)
    vi.mocked(parseSchedule).mockReturnValue({ type: 'cron', cron: '30 08 * * 1,0' })
    vi.mocked(calculateNextRun).mockReturnValue(Math.floor(Date.now() / 1000) + 3600)
    vi.mocked(createTask).mockReturnValue(
      makeCronTask({ id: 'test-id', scheduleRaw: '30 08 * * 1,0' }),
    )

    await executeCronToolCall('create_scheduled_task', {
      name: '循环任务',
      schedule_type: 'cron',
      schedule_config: { time: '08:30', weekdays: [1, 7] },
      prompt: '测试',
    }, '123456')

    // weekdays [1,7] → cron dow "1,0"（AI 协议 1=周一~7=周日 → cron 0=周日）
    expect(parseSchedule).toHaveBeenCalledWith('30 08 * * 1,0')
  })

  it('TC-TOOL-003: create interval every 串正确且 end_time 生效', async () => {
    const { createTask, getUserTaskCount, updateTask } = await import('../store')
    const { parseSchedule, calculateNextRun } = await import('../parser')

    vi.mocked(getUserTaskCount).mockReturnValue(0)
    vi.mocked(parseSchedule).mockReturnValue({ type: 'every', interval: 900 })
    vi.mocked(calculateNextRun).mockReturnValue(Math.floor(Date.now() / 1000) + 900)
    vi.mocked(createTask).mockReturnValue(makeCronTask({ id: 'test-id', scheduleRaw: 'every 15m' }))

    await executeCronToolCall('create_scheduled_task', {
      name: '间隔任务',
      schedule_type: 'interval',
      schedule_config: { interval_value: 15, interval_unit: 'm', end_time: '2026-09-30T18:00' },
      prompt: '测试',
    }, '123456')

    expect(parseSchedule).toHaveBeenCalledWith('every 15m')
    expect(updateTask).toHaveBeenCalledWith('test-id', expect.objectContaining({
      scheduleType: 'every',
      scheduleInterval: 900,
      endTime: Math.floor(new Date('2026-09-30T18:00').getTime() / 1000),
    }))
  })

  it('TC-TOOL-004: list 输出含类型/状态/下次执行/上次执行', async () => {
    const { getUserTasks } = await import('../store')
    const future = Date.now() + 3600_000

    vi.mocked(getUserTasks).mockReturnValue([
      makeCronTask({
        id: 'task-cron-0001',
        name: '循环任务',
        scheduleType: 'cron',
        scheduleCron: '0 9 * * *',
        scheduleRaw: '0 9 * * *',
        nextRunAt: future,
        lastRunStatus: 'success',
        runCount: 3,
      }),
      makeCronTask({
        id: 'task-done-0002',
        name: '已完成单次',
        scheduleType: 'at',
        scheduleRaw: 'at 2026-09-01T10:00',
        status: 'completed',
        runCount: 1,
      }),
      makeCronTask({
        id: 'task-pause-0003',
        name: '暂停任务',
        scheduleType: 'every',
        scheduleInterval: 600,
        enabled: false,
      }),
      makeCronTask({
        id: 'task-wait-0004',
        name: '待执行单次',
        scheduleType: 'at',
        scheduleRaw: 'at 2026-09-06T10:00',
        scheduleAt: Math.floor(future / 1000),
        enabled: true,
        runCount: 0,
      }),
    ])

    const result = await executeCronToolCall('list_scheduled_tasks', {}, '123456')

    expect(result).toContain('类型: 循环')
    expect(result).toContain('状态: 活跃')
    expect(result).toContain('状态: 已完成')
    expect(result).toContain('状态: 已暂停')
    expect(result).toContain('状态: 待执行')
    expect(result).toContain('类型: 单次')
    expect(result).toContain('类型: 间隔')
    expect(result).toContain('下次执行: ')
    expect(result).toContain('上次执行: ✅')
    expect(result).toContain('上次执行: —')
  })

  it('TC-TOOL-005: update 接受 schedule_type+schedule_config 并走重建流程', async () => {
    const { getTask, getUserTasks, updateTask } = await import('../store')
    const { parseSchedule, calculateNextRun } = await import('../parser')

    const task = makeCronTask({ id: 'task-0001', scheduleType: 'cron', scheduleCron: '0 9 * * *', scheduleRaw: '0 9 * * *' })
    vi.mocked(getTask).mockReturnValue(task)
    vi.mocked(getUserTasks).mockReturnValue([task])
    vi.mocked(parseSchedule).mockReturnValue({ type: 'at', at: Math.floor(Date.now() / 1000) + 7200 })
    vi.mocked(calculateNextRun).mockReturnValue(Math.floor(Date.now() / 1000) + 7200)

    const result = await executeCronToolCall('update_scheduled_task', {
      task_id: 'task-0001',
      schedule_type: 'oneTime',
      schedule_config: { at: '2026-09-06T10:00' },
    }, '123456')

    expect(result).toContain('已更新')
    // 重新解析
    expect(parseSchedule).toHaveBeenCalledWith('at 2026-09-06T10:00')
    // 重算 next_run：calculateNextRun 参与且新 next_run 一并落库
    expect(calculateNextRun).toHaveBeenCalled()
    // 重建流程：取消旧 pending → 更新字段并清空终态 → 重建 Execution → 注册引擎
    expect(mockCancelPendingByTask).toHaveBeenCalledWith('task-0001')
    expect(updateTask).toHaveBeenCalledWith('task-0001', expect.objectContaining({
      scheduleType: 'at',
      status: null,
      nextRunAt: expect.any(Number),
    }))
    expect(mockCreateExecution).toHaveBeenCalled()
    expect(mockRegisterTask).toHaveBeenCalled()
  })

  it('update 用 schedule_type+schedule_config 改时间成功（真实链路：cron 08:00 → 09:30）', async () => {
    const { getTask, getUserTasks, updateTask } = await import('../store')
    const { parseSchedule, calculateNextRun } = await import('../parser')

    const task = makeCronTask({ id: 'task-0002', scheduleType: 'cron', scheduleCron: '0 8 * * *', scheduleRaw: '0 8 * * *' })
    vi.mocked(getTask).mockReturnValue(task)
    vi.mocked(getUserTasks).mockReturnValue([task])
    vi.mocked(parseSchedule).mockReturnValue({ type: 'cron', cron: '30 09 * * *' })
    vi.mocked(calculateNextRun).mockReturnValue(Math.floor(Date.now() / 1000) + 5400)

    // 参数完全按 update schema 声明的结构化字段构造（模型视角）
    const result = await executeCronToolCall('update_scheduled_task', {
      task_id: 'task-0002',
      schedule_type: 'cron',
      schedule_config: { time: '09:30' },
    }, '123456')

    expect(result).toContain('已更新')
    // buildScheduleFromConfig 由 time "09:30" 构建 cron 表达式 "30 09 * * *" 并重新解析
    expect(parseSchedule).toHaveBeenCalledWith('30 09 * * *')
    expect(updateTask).toHaveBeenCalledWith('task-0002', expect.objectContaining({
      scheduleType: 'cron',
      scheduleCron: '30 09 * * *',
      scheduleRaw: '30 09 * * *',
      status: null,
      nextRunAt: expect.any(Number),
    }))
  })

  it('TC-TOOL-006: delete 删除任务与执行记录并注销引擎，日志事件 cron.task_deleted', async () => {
    const { getTask, getUserTasks, deleteTask } = await import('../store')

    const task = makeCronTask({ id: 'task-0001', name: '待删任务' })
    vi.mocked(getTask).mockReturnValue(task)
    vi.mocked(getUserTasks).mockReturnValue([task])

    const result = await executeCronToolCall('delete_scheduled_task', { task_id: 'task-0001' }, '123456')

    expect(result).toContain('已删除')
    expect(mockDeleteExecutionsByTask).toHaveBeenCalledWith('task-0001')
    expect(deleteTask).toHaveBeenCalledWith('task-0001')
    expect(mockUnregisterTask).toHaveBeenCalledWith('task-0001')
    expect(mockLogSystem).toHaveBeenCalledWith('cron.task_deleted', expect.objectContaining({
      userId: '123456',
      taskId: 'task-0001',
      taskName: '待删任务',
    }))
  })

  it('TC-TOOL-007: pause 取消 pending 并注销引擎（修复暂停后仍触发一次）', async () => {
    const { getTask, getUserTasks, updateTask } = await import('../store')

    const task = makeCronTask({ id: 'task-0001', enabled: true, scheduleType: 'cron', scheduleCron: '0 9 * * *' })
    vi.mocked(getTask).mockReturnValue(task)
    vi.mocked(getUserTasks).mockReturnValue([task])

    const result = await executeCronToolCall('pause_scheduled_task', { task_id: 'task-0001' }, '123456')

    expect(result).toContain('已暂停')
    expect(updateTask).toHaveBeenCalledWith('task-0001', { enabled: false })
    expect(mockCancelPendingByTask).toHaveBeenCalledWith('task-0001')
    expect(mockUnregisterTask).toHaveBeenCalledWith('task-0001')
  })

  it('TC-TOOL-007: 终态任务 pause 被拒绝且状态不变', async () => {
    const { getTask, getUserTasks, updateTask } = await import('../store')

    const task = makeCronTask({ id: 'task-0001', status: 'completed', enabled: true })
    vi.mocked(getTask).mockReturnValue(task)
    vi.mocked(getUserTasks).mockReturnValue([task])

    const result = await executeCronToolCall('pause_scheduled_task', { task_id: 'task-0001' }, '123456')

    expect(result).toContain('已终态，无需暂停')
    expect(updateTask).not.toHaveBeenCalled()
    expect(mockCancelPendingByTask).not.toHaveBeenCalled()
  })

  it('TC-TOOL-007: resume 走重建 Execution + registerTask 流程', async () => {
    const { getTask, getUserTasks } = await import('../store')
    const { calculateNextRun } = await import('../parser')

    const task = makeCronTask({
      id: 'task-0001',
      enabled: false,
      scheduleType: 'cron',
      scheduleCron: '0 9 * * *',
      scheduleRaw: '0 9 * * *',
    })
    vi.mocked(getTask).mockReturnValue(task)
    vi.mocked(getUserTasks).mockReturnValue([task])
    vi.mocked(calculateNextRun).mockReturnValue(Math.floor(Date.now() / 1000) + 3600)

    const result = await executeCronToolCall('resume_scheduled_task', { task_id: 'task-0001' }, '123456')

    expect(result).toContain('已恢复')
    expect(mockCancelPendingByTask).toHaveBeenCalledWith('task-0001')
    expect(mockCreateExecution).toHaveBeenCalled()
    expect(mockRegisterTask).toHaveBeenCalled()
  })

  it('TC-TOOL-007: 终态任务 resume 被拒绝', async () => {
    const { getTask, getUserTasks } = await import('../store')

    const task = makeCronTask({ id: 'task-0001', enabled: false, status: 'completed' })
    vi.mocked(getTask).mockReturnValue(task)
    vi.mocked(getUserTasks).mockReturnValue([task])

    const result = await executeCronToolCall('resume_scheduled_task', { task_id: 'task-0001' }, '123456')

    expect(result).toContain('已完成的单次任务无法恢复，请修改调度规则')
  })

  it('TC-TOOL-008: 6 位前缀唯一匹配命中', async () => {
    const { getTask, getUserTasks, getTaskLogs } = await import('../store')

    const task = makeCronTask({ id: 'abc12345-full-uuid', name: '前缀任务' })
    vi.mocked(getTask).mockReturnValue(null) // 完整 ID 查不到
    vi.mocked(getUserTasks).mockReturnValue([task])
    vi.mocked(getTaskLogs).mockReturnValue([])

    const result = await executeCronToolCall('get_scheduled_task_detail', { task_id: 'abc123' }, '123456')

    expect(result).toContain('前缀任务')
  })

  it('TC-TOOL-009: 第 20 个任务创建成功（上限 20）', async () => {
    const { createTask, getUserTaskCount } = await import('../store')
    const { parseSchedule, calculateNextRun } = await import('../parser')

    vi.mocked(getUserTaskCount).mockReturnValue(19)
    vi.mocked(parseSchedule).mockReturnValue({ type: 'cron', cron: '0 9 * * *' })
    vi.mocked(calculateNextRun).mockReturnValue(Math.floor(Date.now() / 1000) + 3600)
    vi.mocked(createTask).mockReturnValue(makeCronTask({ id: 'test-id', name: '第20个任务' }))

    const result = await executeCronToolCall('create_scheduled_task', {
      name: '第20个任务',
      schedule_type: 'cron',
      schedule_config: { time: '09:00' },
      prompt: '测试',
    }, '123456')

    expect(result).toContain('定时任务创建成功')
    // 恰好第 20 个：真实落库（mock store 收到创建调用）
    expect(createTask).toHaveBeenCalled()
  })

  it('TC-TOOL-010: 前缀匹配多个任务 → 明确报错；ID 不存在 → 任务不存在', async () => {
    const { getTask, getUserTasks } = await import('../store')

    vi.mocked(getTask).mockReturnValue(null)
    vi.mocked(getUserTasks).mockReturnValue([
      makeCronTask({ id: 'abc12311-one', name: '任务一' }),
      makeCronTask({ id: 'abc12322-two', name: '任务二' }),
    ])

    const ambiguous = executeCronToolCall('get_scheduled_task_detail', { task_id: 'abc123' }, '123456')
    await expect(ambiguous).rejects.toThrow('匹配到多个任务')
    // 明确报错需带引导语
    await expect(ambiguous).rejects.toThrow('请提供更完整的 ID')

    vi.mocked(getUserTasks).mockReturnValue([])
    const missing = await executeCronToolCall('get_scheduled_task_detail', { task_id: 'zzzz99' }, '123456')
    expect(missing).toContain('任务不存在')
  })

  it('TC-TOOL-011: update 非法 schedule → 明确报错且不写库', async () => {
    const { getTask, getUserTasks, updateTask } = await import('../store')
    const { parseSchedule } = await import('../parser')

    const task = makeCronTask({ id: 'task-0001' })
    vi.mocked(getTask).mockReturnValue(task)
    vi.mocked(getUserTasks).mockReturnValue([task])
    vi.mocked(parseSchedule).mockImplementation(() => {
      throw new Error('无法识别的调度规则: "bogus"')
    })

    const result = await executeCronToolCall('update_scheduled_task', {
      task_id: 'task-0001',
      schedule: 'bogus',
    }, '123456')

    expect(result).toContain('更新失败')
    expect(result).toContain('无法识别的调度规则')
    expect(updateTask).not.toHaveBeenCalled()
  })

  it('TC-TOOL-011: 空 prompt（空字符串）创建 → 明确报错且不创建', async () => {
    const { createTask, getUserTaskCount } = await import('../store')

    vi.mocked(getUserTaskCount).mockReturnValue(0)

    const result = await executeCronToolCall('create_scheduled_task', {
      name: '测试',
      schedule_type: 'cron',
      schedule_config: { time: '09:00' },
      prompt: '',
    }, '123456')

    expect(result).toContain('缺少任务提示词')
    expect(createTask).not.toHaveBeenCalled()
  })

  it('TC-TOOL-012: userB 对 userA 的任务 update/delete/pause/resume/detail 一律"任务不存在"且零修改', async () => {
    const { getTask, getUserTasks, updateTask, deleteTask } = await import('../store')
    const { getCronEngine } = await import('../engine')

    const aTask = makeCronTask({ id: 'aaaa1111-usera-task', userId: '10001', name: 'A的任务' })
    vi.mocked(getTask).mockImplementation((id: string) => (id === aTask.id ? aTask : null))
    vi.mocked(getUserTasks).mockImplementation((uid: string) => (uid === '10001' ? [aTask] : []))

    const userB = '20002'
    for (const tool of [
      'update_scheduled_task',
      'delete_scheduled_task',
      'pause_scheduled_task',
      'resume_scheduled_task',
    ]) {
      const result = await executeCronToolCall(tool, { task_id: aTask.id }, userB)
      expect(result).toContain('任务不存在')
    }

    const detail = await executeCronToolCall('get_scheduled_task_detail', { task_id: aTask.id }, userB)
    expect(detail).toContain('任务不存在')

    // DB 零变化断言：任何针对 userA 任务的写操作都未发生
    expect(updateTask).not.toHaveBeenCalled()
    expect(deleteTask).not.toHaveBeenCalled()
    expect(mockCancelPendingByTask).not.toHaveBeenCalled()
    expect(mockDeleteExecutionsByTask).not.toHaveBeenCalled()
    expect(mockUnregisterTask).not.toHaveBeenCalled()
    expect(mockRegisterTask).not.toHaveBeenCalled()
    // 恢复路径若误放行会重建执行记录 → 一并断言为零
    expect(mockCreateExecution).not.toHaveBeenCalled()
  })

  it('get_scheduled_task_detail 执行日志带 result 摘要（截断 80 字）', async () => {
    const { getTask, getUserTasks, getTaskLogs } = await import('../store')

    const task = makeCronTask({ id: 'task-0001' })
    vi.mocked(getTask).mockReturnValue(task)
    vi.mocked(getUserTasks).mockReturnValue([task])
    vi.mocked(getTaskLogs).mockReturnValue([
      {
        id: 1,
        taskId: 'task-0001',
        userId: '123456',
        status: 'success',
        result: 'x'.repeat(120),
        attempts: 1,
        executedAt: Date.now(),
      },
    ] as any)

    const result = await executeCronToolCall('get_scheduled_task_detail', { task_id: 'task-0001' }, '123456')

    const line = result.split('\n').find((l) => l.includes('结果:'))
    expect(line).toBeDefined()
    // 120 字结果被截断为 80 字 + 省略号
    expect(line!.includes('x'.repeat(81))).toBe(false)
    expect(line).toContain('...')
  })
})
