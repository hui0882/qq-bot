/**
 * 引擎执行器 buildAIContext 单元测试
 *
 * 覆盖（Spec P8 修复）：定时任务执行的 AI 上下文注入当前系统时间与任务元信息。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const {
  mockGetConfig,
  mockSendAction,
  mockCallLLM,
  mockGetUserAIConfig,
  mockLogSystem,
} = vi.hoisted(() => ({
  mockGetConfig: vi.fn(),
  mockSendAction: vi.fn(),
  mockCallLLM: vi.fn(),
  mockGetUserAIConfig: vi.fn(),
  mockLogSystem: vi.fn(),
}))

vi.mock('../../../config', () => ({
  configManager: {
    getConfig: mockGetConfig,
    onUpdate: vi.fn(),
  },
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
}))

vi.mock('../../../tts', () => ({
  textToSpeech: vi.fn(),
}))

import { buildAIContext, executeTask } from '../executor'
import type { TaskExecution } from '../types'

function makeExec(overrides: Partial<TaskExecution> = {}): TaskExecution {
  return {
    id: 'exec-1',
    taskId: 'task-1',
    userId: '10001',
    scheduledAt: Date.parse('2026-09-05T08:00:00+08:00'),
    status: 'running',
    scheduleType: 'oneTime',
    taskName: '喝水提醒',
    prompt: '提醒用户喝水',
    outputFormat: 'text',
    attempts: 1,
    maxRetries: 2,
    createdAt: Date.now(),
    ...overrides,
  }
}

beforeEach(() => {
  mockGetConfig.mockReturnValue({
    ai: { enabled: true, systemPrompt: '全局系统提示词' },
  })
})

// ---------------------------------------------------------------------------
// executeTask - 文本工具调用块过滤（防 dots 模型调用文本泄露给用户）
// ---------------------------------------------------------------------------

/** 文本调用块（data/logs/2026-09-05.jsonl 真实样本格式，ID 脱敏） */
function textToolCallBlock(): string {
  return [
    '<dots_function_call>',
    '<invoke name="create_scheduled_task">',
    '<parameter name="name">喝水提醒</parameter>',
    '<parameter name="schedule_type">oneTime</parameter>',
    '<parameter name="schedule_config">{"at": "2026-09-05T16:54"}</parameter>',
    '</invoke>',
    '</dots_function_call>',
  ].join('\n')
}

describe('executeTask - 文本调用块过滤', () => {
  beforeEach(() => {
    mockGetConfig.mockReturnValue({
      channel: { active: 'napcat', switcherEnabled: true },
      ai: {
        enabled: true,
        systemPrompt: '全局系统提示词',
        baseUrl: 'http://localhost:11434/v1',
        apiKey: 'test-key',
        model: 'test-model',
      },
    })
    mockGetUserAIConfig.mockReturnValue(null)
    mockSendAction.mockReset()
    mockSendAction.mockResolvedValue({ status: 'ok' })
    mockCallLLM.mockReset()
    mockLogSystem.mockReset()
  })

  it('回复含调用块+正文时：调用块通过 tool loop 处理且不外泄，最终发送正文', async () => {
    mockCallLLM
      .mockResolvedValueOnce({
        content: `任务执行完成：提醒已触发。\n${textToolCallBlock()}`,
      })
      .mockResolvedValueOnce({
        content: '任务执行完成：提醒已触发。',
      })

    const result = await executeTask(makeExec())

    expect(result.status).toBe('success')
    expect(result.result).toBe('任务执行完成：提醒已触发。')
    expect(result.result).not.toContain('<dots_function_call>')

    expect(mockSendAction).toHaveBeenCalledTimes(1)
    const payload = mockSendAction.mock.calls[0][1]
    expect(payload.message[0].data.text).toBe('任务执行完成：提醒已触发。')
  })

  it('回复为纯调用块（后续也无正文）时：不发送消息、打 toolcall_only_response 日志、执行成功', async () => {
    mockCallLLM
      .mockResolvedValueOnce({ content: textToolCallBlock() })
      .mockResolvedValueOnce({ content: '' })

    const result = await executeTask(makeExec())

    expect(result.status).toBe('success')
    expect(mockSendAction).not.toHaveBeenCalled()
    expect(result.result).toBe('')

    const recoveryLogs = mockLogSystem.mock.calls.filter(
      (c) => c[0] === 'CronEngine.Executor: toolcall_only_response',
    )
    expect(recoveryLogs).toHaveLength(1)
    expect(recoveryLogs[0][1]).toMatchObject({ executionId: 'exec-1', taskId: 'task-1' })
  })

  it('正常回复（无调用块）不受过滤影响，照常发送', async () => {
    mockCallLLM.mockResolvedValueOnce({ content: '喝水时间到了！' })

    const result = await executeTask(makeExec())

    expect(result.status).toBe('success')
    expect(result.result).toBe('喝水时间到了！')
    expect(mockSendAction).toHaveBeenCalledTimes(1)
    expect(mockSendAction.mock.calls[0][1].message[0].data.text).toBe('喝水时间到了！')
  })

  it('剥离后正文带 [SILENT] 标记时仍按静默路径发送确认文案', async () => {
    mockCallLLM
      .mockResolvedValueOnce({
        content: `例行检查无异常 [SILENT]\n${textToolCallBlock()}`,
      })
      .mockResolvedValueOnce({
        content: '例行检查无异常 [SILENT]',
      })

    const result = await executeTask(makeExec())

    expect(result.status).toBe('success')
    expect(mockSendAction).toHaveBeenCalledTimes(1)
    expect(mockSendAction.mock.calls[0][1].message[0].data.text)
      .toBe('✅ 定时任务「喝水提醒」已执行完成')
  })
})

describe('buildAIContext - 系统时间与任务元信息注入（P8）', () => {
  it('system prompt 包含 [系统时间: 标记且为可读格式', () => {
    const context = buildAIContext(makeExec())

    const timeLine = context.systemPrompt
      .split('\n')
      .find((line) => line.startsWith('[系统时间:'))
    expect(timeLine).toBeDefined()
    // zh-CN 可读格式包含日期分隔符
    expect(timeLine).toMatch(/\d{4}\/\d{1,2}\/\d{1,2}/)
  })

  it('system prompt 包含任务名、调度类型与计划执行时间', () => {
    const exec = makeExec()
    const context = buildAIContext(exec)

    expect(context.systemPrompt).toContain('[任务: 喝水提醒 | 类型: oneTime | 模式: agent | 计划执行:')
    // 计划执行时间与 exec.scheduledAt 一致
    expect(context.systemPrompt).toContain('2026/09/05 08:00:00')
  })

  it('保留任务提示词与执行规则', () => {
    const context = buildAIContext(makeExec())

    expect(context.systemPrompt).toContain('提醒用户喝水')
    expect(context.systemPrompt).toContain('[SILENT]')
    expect(context.systemPrompt).toContain('全局系统提示词')
  })

  it('tools 快照解析为合法业务 ToolDefinition[]，并排除递归创建任务工具', () => {
    const exec = makeExec({ tools: JSON.stringify(['query_homework', 'create_scheduled_task']) })
    const context = buildAIContext(exec)

    expect(context.tools.map((t) => t.function.name)).toEqual(['query_homework'])
    expect(context.tools[0]).toMatchObject({ type: 'function', function: { name: 'query_homework' } })
    expect(context.userId).toBe('10001')
  })
})
