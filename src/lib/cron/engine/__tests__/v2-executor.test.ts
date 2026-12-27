/**
 * 定时任务 v2 双模式执行 / 多步工具 / 超时中止 / 重试退避（完全离线）
 */

import Database from 'better-sqlite3'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

;(globalThis as unknown as { __db?: Database.Database }).__db = new Database(':memory:')

const {
  mockGetConfig,
  mockCallLLM,
  mockSendAction,
  mockSchoolExecute,
  mockLogSystem,
  mockGetUserAIConfig,
} = vi.hoisted(() => ({
  mockGetConfig: vi.fn(),
  mockCallLLM: vi.fn(),
  mockSendAction: vi.fn(),
  mockSchoolExecute: vi.fn(),
  mockLogSystem: vi.fn(),
  mockGetUserAIConfig: vi.fn(),
}))

vi.mock('../../../config', () => ({
  configManager: { getConfig: mockGetConfig, onUpdate: vi.fn() },
}))
vi.mock('../../../logger', () => ({
  logger: { logSystem: mockLogSystem, logTool: vi.fn(), logAI: vi.fn() },
}))
vi.mock('../../../napcat-ws', () => ({
  napcatWS: { sendAction: mockSendAction },
}))
vi.mock('../../../ai/llm-client', () => ({
  callLLM: mockCallLLM,
}))
vi.mock('../../../db/queries/ai', () => ({
  getUserAIConfig: mockGetUserAIConfig,
  upsertUserAIConfig: vi.fn(),
}))
vi.mock('../../../school/tools', () => ({
  SCHOOL_TOOLS: [
    {
      type: 'function',
      function: {
        name: 'query_homework',
        description: '查询作业',
        parameters: { type: 'object', properties: {}, required: [] },
      },
    },
    {
      type: 'function',
      function: {
        name: 'query_electricity',
        description: '查询电费',
        parameters: { type: 'object', properties: {}, required: [] },
      },
    },
  ],
  executeSchoolTool: mockSchoolExecute,
}))
vi.mock('../../../tts', () => ({ textToSpeech: vi.fn() }))

import { db } from '../../../db'
import { initCronTables, createTask, updateTask, getTask } from '../../store'
import { createExecution, casRunning, getExecution } from '../processor'
import { executeTask, buildAIContext, resolveAgentTools } from '../executor'
import { finalizeExecution } from '../finalize'
import { classifyExecutionError } from '../route'
import { rowToEngineTask } from '../row-to-task'
import type { TaskExecution } from '../types'

initCronTables()

function makeExec(overrides: Partial<TaskExecution> = {}): TaskExecution {
  return {
    id: 'exec-1',
    taskId: 'task-1',
    userId: 'u-1',
    scheduledAt: Date.now(),
    status: 'running',
    scheduleType: 'oneTime',
    taskName: '喝水提醒',
    prompt: '喝水时间到了',
    outputFormat: 'text',
    mode: 'reminder',
    timezone: 'Asia/Shanghai',
    channel: 'napcat',
    scene: 'private',
    targetId: 'u-1',
    silent: false,
    attempts: 0,
    maxRetries: 2,
    createdAt: Date.now(),
    ...overrides,
  }
}

beforeEach(() => {
  mockLogSystem.mockReset()
  mockCallLLM.mockReset()
  mockSendAction.mockReset()
  mockSchoolExecute.mockReset()
  mockSendAction.mockResolvedValue({ status: 'ok' })
  mockSchoolExecute.mockResolvedValue({ success: true, message: '作业列表' })
  mockGetUserAIConfig.mockReturnValue(null)
  mockGetConfig.mockReturnValue({
    channel: { active: 'napcat', switcherEnabled: true },
    ai: {
      enabled: true,
      systemPrompt: '全局提示词',
      baseUrl: 'http://localhost:11434/v1',
      apiKey: 'fake-key',
      model: 'fake-model',
      maxTokens: 2048,
      temperature: 0.7,
    },
  })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('mode=reminder：零 LLM 直发', () => {
  it('直接发送 prompt 到持久化路由，不调用 LLM', async () => {
    const result = await executeTask(makeExec())

    expect(result.status).toBe('success')
    expect(result.mode).toBe('reminder')
    expect(result.result).toBe('喝水时间到了')
    expect(mockCallLLM).not.toHaveBeenCalled()
    expect(mockSendAction).toHaveBeenCalledTimes(1)
    const [action, params] = mockSendAction.mock.calls[0]
    expect(action).toBe('send_msg')
    expect(params.message_type).toBe('private')
    expect(params.user_id).toBe('u-1')
    expect(params.message[0].data.text).toBe('喝水时间到了')
  })

  it('群聊路由使用持久化 scene=group 与 target_id 群号', async () => {
    const result = await executeTask(makeExec({ scene: 'group', targetId: '88888' }))
    expect(result.status).toBe('success')
    const params = mockSendAction.mock.calls[0][1]
    expect(params.message_type).toBe('group')
    expect(params.group_id).toBe('88888')
  })

  it('silent=true 发送完成提示而非提醒正文', async () => {
    const result = await executeTask(makeExec({ silent: true }))
    expect(result.status).toBe('success')
    expect(result.silent).toBe(true)
    expect(mockSendAction.mock.calls[0][1].message[0].data.text).toContain('已执行完成')
  })

  it('通道断连失败标记 channelUnavailable 且不可重试', async () => {
    mockSendAction.mockRejectedValue(new Error('QQBot 未连接'))
    const result = await executeTask(makeExec())
    expect(result.status).toBe('failed')
    expect(result.retryable).toBe(false)
    expect(result.channelUnavailable).toBe(true)
  })
})

describe('mode=agent：真实多步工具调用', () => {
  it('按声明解析合法 ToolDefinition[] 并完成多步 tool loop 后发送最终答复', async () => {
    mockCallLLM
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          { id: 'tc1', type: 'function', function: { name: 'query_homework', arguments: '{}' } },
        ],
      })
      .mockResolvedValueOnce({ content: '今天有 2 项作业待提交。' })

    const result = await executeTask(makeExec({
      mode: 'agent',
      prompt: '查询我的作业',
      tools: JSON.stringify(['query_homework']),
    }))

    expect(result.status).toBe('success')
    expect(result.result).toBe('今天有 2 项作业待提交。')
    expect(mockSchoolExecute).toHaveBeenCalledWith('u-1', 'query_homework', {})
    expect(mockCallLLM).toHaveBeenCalledTimes(2)
    const firstReq = mockCallLLM.mock.calls[0][0]
    expect(Array.isArray(firstReq.tools)).toBe(true)
    expect(firstReq.tools[0]).toMatchObject({
      type: 'function',
      function: { name: 'query_homework' },
    })
    expect(typeof firstReq.tools[0]).toBe('object')
    expect(mockSendAction.mock.calls[0][1].message[0].data.text).toBe('今天有 2 项作业待提交。')
  })

  it('排除递归创建定时任务工具；未声明时默认全部业务工具', async () => {
    const declared = makeExec({
      mode: 'agent',
      tools: JSON.stringify(['create_scheduled_task', 'query_electricity']),
    })
    const resolved = resolveAgentTools(declared)
    expect(resolved.tools.map((t) => t.function.name)).toEqual(['query_electricity'])

    mockCallLLM.mockResolvedValue({ content: '完成' })
    await executeTask(makeExec({ mode: 'agent', tools: undefined, prompt: '汇总信息' }))
    const request = mockCallLLM.mock.calls[0][0]
    const names = request.tools.map((t: { function: { name: string } }) => t.function.name)
    expect(names).toEqual(['query_homework', 'query_electricity'])
    expect(names).not.toContain('create_scheduled_task')
  })

  it('上下文注入当前时区时间、任务元信息与用户自定义提示词', () => {
    mockGetUserAIConfig.mockReturnValue({ custom_system_prompt: '请用简洁风格' })
    const context = buildAIContext(makeExec({ mode: 'agent', prompt: '查作业' }))
    expect(context.systemPrompt).toContain('[系统时间:')
    expect(context.systemPrompt).toContain('Asia/Shanghai')
    expect(context.systemPrompt).toContain('[任务: 喝水提醒')
    expect(context.systemPrompt).toContain('请用简洁风格')
    expect(context.systemPrompt).toContain('查作业')
    expect(context.tools).toHaveLength(2)
  })

  it('AI 未启用时不可重试失败，不发起 LLM 请求', async () => {
    mockGetConfig.mockReturnValue({
      channel: { active: 'napcat', switcherEnabled: true },
      ai: { enabled: false, systemPrompt: 'x' },
    })
    const result = await executeTask(makeExec({ mode: 'agent' }))
    expect(result.status).toBe('failed')
    expect(result.retryable).toBe(false)
    expect(result.error).toContain('AI 未启用')
    expect(mockCallLLM).not.toHaveBeenCalled()
  })

  it('超时触发 AbortController，中止底层 LLM 请求并返回 timeout+retryable', async () => {
    vi.useFakeTimers()
    let observedAbort = false
    mockCallLLM.mockImplementation(({ signal }: { signal?: AbortSignal }) => new Promise((_, reject) => {
      signal?.addEventListener('abort', () => {
        observedAbort = true
        reject(new Error('aborted'))
      }, { once: true })
    }))

    const pending = executeTask(makeExec({ mode: 'agent' }))
    await vi.advanceTimersByTimeAsync(60_000)
    const result = await pending

    expect(observedAbort).toBe(true)
    expect(result.status).toBe('timeout')
    expect(result.retryable).toBe(true)
  })
})

describe('v2 max_retries 退避 / duration / 结构化 error / 同通道断连通知跳过', () => {
  function createDbTask(schedule = '* * * * *') {
    const task = createTask({
      userId: 'u-retry',
      name: '重试任务',
      schedule,
      prompt: '查作业',
      mode: 'agent',
      timezone: 'Asia/Shanghai',
      channel: 'qqbot',
      scene: 'private',
      targetId: 'u-retry',
    })
    updateTask(task.id, { scheduleType: 'cron', scheduleCron: schedule })
    return rowToEngineTask(db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(task.id) as never)
  }

  function createRunningExecution(taskId: string, maxRetries = 2) {
    const id = createExecution({
      taskId,
      userId: 'u-retry',
      scheduledAt: Date.now(),
      status: 'pending',
      scheduleType: 'cron',
      taskName: '重试任务',
      prompt: '查作业',
      outputFormat: 'text',
      mode: 'agent',
      timezone: 'Asia/Shanghai',
      channel: 'qqbot',
      scene: 'private',
      targetId: 'u-retry',
      attempts: 0,
      maxRetries,
    })
    expect(casRunning(id)).toBe(true)
    return getExecution(id)!
  }

  beforeEach(() => {
    db.exec('DELETE FROM task_executions')
    db.exec('DELETE FROM cron_tasks')
  })

  it('可重试错误按退避写回 pending，重试耗尽后落库 duration + 结构化 error', async () => {
    const task = createDbTask()
    let exec = createRunningExecution(task.id, 2)

    await finalizeExecution(task, exec, {
      status: 'failed',
      error: 'ECONNRESET: socket hang up',
      duration: 123,
      attempts: 1,
      retryable: true,
    }, 2)

    exec = getExecution(exec.id)!
    expect(exec.status).toBe('pending')
    expect(exec.attempts).toBe(1)
    expect(exec.duration).toBe(123)
    expect(exec.scheduledAt).toBeGreaterThan(Date.now())
    expect(exec.errorInfo).toMatchObject({ code: 'RETRYABLE_ERROR', retryable: true })
    expect(getTask(task.id)!.runCount).toBe(0)

    // 第 2 次尝试
    expect(casRunning(exec.id)).toBe(true)
    exec = getExecution(exec.id)!
    await finalizeExecution(task, exec, {
      status: 'failed',
      error: 'ECONNRESET: socket hang up',
      duration: 456,
      attempts: 2,
      retryable: true,
    }, 2)
    expect(getExecution(exec.id)!.status).toBe('pending')

    // 第 3 次尝试 = 超过 maxRetries=2，终态失败
    expect(casRunning(exec.id)).toBe(true)
    exec = getExecution(exec.id)!
    await finalizeExecution(task, exec, {
      status: 'timeout',
      error: '执行超时（60000ms）',
      duration: 60000,
      attempts: 3,
      retryable: true,
    }, 2)

    const finalExec = getExecution(exec.id)!
    expect(finalExec.status).toBe('failed')
    expect(finalExec.duration).toBe(60000)
    expect(finalExec.attempts).toBe(3)
    expect(finalExec.errorInfo?.code).toBe('EXECUTION_TIMEOUT')
    expect(getTask(task.id)!.runCount).toBe(1)
  })

  it('非可重试错误直接 failed；同通道断连失败通知跳过且不撞通道', async () => {
    const task = createDbTask()
    const exec = createRunningExecution(task.id)

    await finalizeExecution(task, exec, {
      status: 'failed',
      error: '发送消息失败: QQBot 未连接',
      duration: 88,
      attempts: 1,
      retryable: false,
      channelUnavailable: true,
    }, 2)

    const finalExec = getExecution(exec.id)!
    expect(finalExec.status).toBe('failed')
    expect(finalExec.duration).toBe(88)
    expect(finalExec.errorInfo).toMatchObject({
      code: 'EXECUTION_FAILED',
      channelUnavailable: true,
    })
    expect(mockSendAction).not.toHaveBeenCalled()
    expect(mockLogSystem).toHaveBeenCalledWith('cron.failure_notify', expect.objectContaining({
      skipped: true,
      reason: 'same_channel_disconnected',
    }))
  })
})


describe('D2 上游 HTTP 错误分类与任务层 max_retries 退避重排', () => {
  function createStatusTask(kind: 'cron' | 'oneTime') {
    const now = Date.now()
    const atSec = Math.floor(now / 1000) + 3600
    const task = createTask({
      userId: 'u-status',
      name: `状态分类-${kind}`,
      schedule: kind === 'cron' ? '* * * * *' : `at ${new Date(atSec * 1000).toISOString()}`,
      prompt: '检查状态',
      mode: 'agent',
      timezone: 'Asia/Shanghai',
      channel: 'napcat',
      scene: 'private',
      targetId: 'u-status',
    })
    updateTask(
      task.id,
      kind === 'cron'
        ? { scheduleType: 'cron', scheduleCron: '* * * * *' }
        : { scheduleType: 'at', scheduleAt: atSec },
    )
    return rowToEngineTask(db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(task.id) as never)
  }

  function createStatusExecution(taskId: string, scheduleType: 'cron' | 'oneTime', maxRetries = 2) {
    const id = createExecution({
      taskId,
      userId: 'u-status',
      scheduledAt: Date.now(),
      status: 'pending',
      scheduleType,
      taskName: `状态分类-${scheduleType === 'cron' ? 'cron' : 'oneTime'}`,
      prompt: '检查状态',
      outputFormat: 'text',
      mode: 'agent',
      timezone: 'Asia/Shanghai',
      channel: 'napcat',
      scene: 'private',
      targetId: 'u-status',
      attempts: 0,
      maxRetries,
    })
    expect(casRunning(id)).toBe(true)
    return getExecution(id)!
  }

  beforeEach(() => {
    db.exec('DELETE FROM task_executions')
    db.exec('DELETE FROM cron_tasks')
  })

  it('classifyExecutionError：408/429/5xx 及英文常见上游模式可重试；400/401/403/404/422 不可重试', () => {
    for (const status of [408, 429, 500, 502, 503, 504]) {
      expect(classifyExecutionError(`API 错误 (${status}): upstream failure`).retryable).toBe(true)
    }
    for (const message of [
      'API 错误 (500): {"error":"invalid_request"}',
      'HTTP 500 Internal Server Error',
      'HTTP 5xx upstream',
      'status 503 Service Unavailable',
      'status 5xx',
      'HTTP 429 Too Many Requests',
      'rate limit exceeded',
      '429 Too Many Requests',
    ]) {
      expect(classifyExecutionError(message).retryable, message).toBe(true)
    }

    for (const status of [400, 401, 403, 404, 422]) {
      expect(classifyExecutionError(`API 错误 (${status}): invalid_request`).retryable).toBe(false)
      expect(classifyExecutionError(`HTTP ${status} client error`).retryable).toBe(false)
    }
    expect(classifyExecutionError('AI 未启用，请在配置中启用 AI').retryable).toBe(false)
    const disconnected = classifyExecutionError('发送消息失败: QQBot 未连接')
    expect(disconnected.retryable).toBe(false)
    expect(disconnected.channelUnavailable).toBe(true)
    expect(classifyExecutionError('API 错误 (500): request timeout').retryable).toBe(true)
    expect(classifyExecutionError('API 错误 (500): rate limit').rateLimited).toBe(true)
  })

  it.each([500, 502, 503, 429])(
    'executeTask → finalizeExecution：API 错误 (%i) 判 retryable=true 并按退避写回 pending',
    async (status) => {
      const task = createStatusTask('cron')
      const exec = createStatusExecution(task.id, 'cron', 2)
      const message = status === 429
        ? 'API 错误 (429): too many requests'
        : `API 错误 (${status}): upstream internal error`

      expect(classifyExecutionError(message).retryable).toBe(true)
      mockCallLLM.mockResolvedValue({ content: '', error: message, rateLimited: status === 429 })

      const result = await executeTask(exec)
      expect(result.status).toBe('failed')
      expect(result.retryable).toBe(true)
      if (status === 429) expect(result.rateLimited).toBe(true)

      await finalizeExecution(task, exec, result, 2)

      const pending = getExecution(exec.id)!
      expect(pending.status).toBe('pending')
      expect(pending.attempts).toBe(1)
      expect(pending.scheduledAt).toBeGreaterThan(Date.now() + 1_500)
      expect(pending.scheduledAt).toBeLessThanOrEqual(Date.now() + 2_500)
      expect(pending.errorInfo).toMatchObject({
        code: status === 429 ? 'RATE_LIMITED' : 'RETRYABLE_ERROR',
        retryable: true,
      })
      expect(getTask(task.id)!.runCount).toBe(0)
    },
  )

  it.each([400, 401, 403])(
    'executeTask → finalizeExecution：API 错误 (%i) 保持 retryable=false 并直接 failed',
    async (status) => {
      const task = createStatusTask('oneTime')
      const exec = createStatusExecution(task.id, 'oneTime', 2)
      const message = `API 错误 (${status}): invalid_request`

      expect(classifyExecutionError(message).retryable).toBe(false)
      mockCallLLM.mockResolvedValue({ content: '', error: message })

      const result = await executeTask(exec)
      expect(result.status).toBe('failed')
      expect(result.retryable).toBe(false)

      await finalizeExecution(task, exec, result, 2)

      const failed = getExecution(exec.id)!
      expect(failed.status).toBe('failed')
      expect(failed.attempts).toBe(1)
      expect(failed.errorInfo).toMatchObject({ code: 'EXECUTION_FAILED', retryable: false })
      expect(getTask(task.id)!.status).toBe('expired')
      expect(getTask(task.id)!.runCount).toBe(1)
    },
  )
})
