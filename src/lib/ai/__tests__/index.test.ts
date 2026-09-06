/**
 * AI 主流程（processAIMessage）工具调用日志单元测试
 *
 * 覆盖本次「日志展示优化」改动：
 * - 工具调用成功/失败时产生一对 logTool(tool_call_start / tool_call_end) 日志
 * - 不再产生 'AI: tool_call_start' 的 system 日志
 *
 * 通过 vi.mock 完整 mock LLM 调用链（callLLM / executeToolCall / memoryManager / logger），
 * 不发起任何真实网络请求。
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { AIConfig } from '@/types/napcat'
import type { LLMResponse } from '../types'

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const {
  mockCallLLM,
  mockGetUserAIConfig,
  mockBuildSystemPrompt,
  mockExecuteToolCall,
  mockLogTool,
  mockLogSystem,
  mockLogAI,
  mockBuildContext,
  mockSaveConversation,
} = vi.hoisted(() => ({
  mockCallLLM: vi.fn(),
  mockGetUserAIConfig: vi.fn(),
  mockBuildSystemPrompt: vi.fn(),
  mockExecuteToolCall: vi.fn(),
  mockLogTool: vi.fn(),
  mockLogSystem: vi.fn(),
  mockLogAI: vi.fn(),
  mockBuildContext: vi.fn(),
  mockSaveConversation: vi.fn(),
}))

vi.mock('../llm-client', () => ({ callLLM: mockCallLLM }))
vi.mock('@/lib/db/queries/ai', () => ({ getUserAIConfig: mockGetUserAIConfig }))
vi.mock('../prompt', () => ({ buildSystemPrompt: mockBuildSystemPrompt }))
vi.mock('../tools', () => ({
  PROMPT_TOOLS: [],
  executeToolCall: mockExecuteToolCall,
}))
vi.mock('@/lib/cron/tools', () => ({
  CRON_TOOLS: [],
  CRON_SYSTEM_PROMPT: '[CRON_SYSTEM_PROMPT_MOCK]',
}))
vi.mock('@/lib/school/tools', () => ({ SCHOOL_TOOLS: [] }))
vi.mock('@/lib/logger', () => ({
  logger: {
    logTool: mockLogTool,
    logSystem: mockLogSystem,
    logAI: mockLogAI,
  },
}))
vi.mock('@/lib/memory', () => ({
  memoryManager: {
    buildContext: mockBuildContext,
    saveConversation: mockSaveConversation,
    clearAll: vi.fn(),
    clearConversation: vi.fn(),
    getStats: vi.fn(),
  },
}))

// Import after mocking
import { processAIMessage } from '../index'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const globalConfig: AIConfig = {
  enabled: true,
  baseUrl: 'http://localhost:11434/v1',
  apiKey: 'test-key',
  model: 'test-model',
  maxTokens: 2048,
  temperature: 0.7,
  maxContextRounds: 10,
  defaultReplyType: 'text',
  debugContext: false,
  fileReplyEnabled: false,
  systemPrompt: '你是一个测试助手',
}

function toolCallResponse(id = 'call_abc123', name = 'get_prompt'): LLMResponse {
  return {
    content: '让我查一下你的提示词',
    toolCalls: [
      { id, type: 'function', function: { name, arguments: '{}' } },
    ],
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('processAIMessage 工具调用日志', () => {
  beforeEach(() => {
    vi.resetAllMocks()

    mockGetUserAIConfig.mockReturnValue(undefined)
    mockBuildSystemPrompt.mockReturnValue({ role: 'system', content: '系统提示词' })
    mockBuildContext.mockReturnValue({
      userProfiles: {},
      conversationSummary: '',
      recentMessages: [],
      relatedMemories: [],
    })
  })

  it('工具调用成功时产生 tool_call_start / tool_call_end 一对日志，且无 AI system 日志', async () => {
    mockCallLLM
      .mockResolvedValueOnce(toolCallResponse())
      .mockResolvedValueOnce({
        content: '最终回复内容',
        usage: { prompt: 15, completion: 8 },
      })
    mockExecuteToolCall.mockResolvedValue({ success: true, message: '✅ 当前无个人提示词' })

    const response = await processAIMessage(42, '我的提示词是什么？', 'text', globalConfig)

    // 1. logTool 恰好被调用两次（start + end）
    expect(mockLogTool).toHaveBeenCalledTimes(2)

    // 2. start 日志字段
    expect(mockLogTool).toHaveBeenNthCalledWith(1, {
      action: 'tool_call_start',
      userId: 42,
      tool: 'get_prompt',
      args: {},
      toolCallId: 'call_abc123',
    })

    // 3. end 日志字段（含执行结果与耗时）
    const endCall = mockLogTool.mock.calls[1][0]
    expect(endCall.action).toBe('tool_call_end')
    expect(endCall.userId).toBe(42)
    expect(endCall.tool).toBe('get_prompt')
    expect(endCall.toolCallId).toBe('call_abc123')
    expect(endCall.success).toBe(true)
    expect(endCall.resultMessage).toBe('✅ 当前无个人提示词')
    expect(endCall.duration).toEqual(expect.any(Number))

    // 4. 不再产生 'AI: tool_call_start' 的 system 日志
    const systemMessages = mockLogSystem.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes('AI: tool_call_start'))
    expect(systemMessages).toHaveLength(0)

    // 5. 最终回复来自第二次 callLLM
    expect(response.content).toBe('最终回复内容')
    expect(mockCallLLM).toHaveBeenCalledTimes(2)
  })

  it('工具执行失败时 end 日志带 success=false 与失败信息', async () => {
    mockCallLLM
      .mockResolvedValueOnce(toolCallResponse('call_xyz', 'set_prompt'))
      .mockResolvedValueOnce({ content: '', error: 'API 错误 (500): boom' })
    mockExecuteToolCall.mockResolvedValue({ success: false, message: '提示词内容不能为空' })

    const response = await processAIMessage(7, '设置提示词', 'text', globalConfig)

    expect(mockLogTool).toHaveBeenCalledTimes(2)
    const startCall = mockLogTool.mock.calls[0][0]
    const endCall = mockLogTool.mock.calls[1][0]

    expect(startCall.action).toBe('tool_call_start')
    expect(startCall.tool).toBe('set_prompt')
    expect(startCall.toolCallId).toBe('call_xyz')

    expect(endCall.action).toBe('tool_call_end')
    expect(endCall.success).toBe(false)
    expect(endCall.resultMessage).toBe('提示词内容不能为空')
    expect(endCall.duration).toEqual(expect.any(Number))

    // 第二次 LLM 失败时回退使用工具结果作为回复内容
    expect(response.content).toBe('提示词内容不能为空')
  })

  it('无工具调用时不产生 logTool 日志', async () => {
    mockCallLLM.mockResolvedValueOnce({ content: '普通回答，不需要工具' })

    const response = await processAIMessage(42, '你好', 'text', globalConfig)

    expect(response.error).toBeUndefined()
    expect(response.content).toBe('普通回答，不需要工具')
    expect(mockLogTool).not.toHaveBeenCalled()
    expect(mockCallLLM).toHaveBeenCalledTimes(1)
  })

  it('start 与 end 日志共享同一 toolCallId（同一工具调用配对）', async () => {
    mockCallLLM
      .mockResolvedValueOnce(toolCallResponse('call_pair_1', 'get_prompt'))
      .mockResolvedValueOnce({ content: 'ok' })
    mockExecuteToolCall.mockResolvedValue({ success: true, message: 'ok' })

    await processAIMessage(99, '查提示词', 'text', globalConfig)

    const startCall = mockLogTool.mock.calls[0][0]
    const endCall = mockLogTool.mock.calls[1][0]
    expect(startCall.toolCallId).toBe('call_pair_1')
    expect(endCall.toolCallId).toBe('call_pair_1')
    expect(startCall.tool).toBe('get_prompt')
    expect(endCall.tool).toBe('get_prompt')
  })
})

// ---------------------------------------------------------------------------
// 文本工具调用恢复（dots 模型把 tool_calls 以文本形式输出在 content 中）
// ---------------------------------------------------------------------------

/** 文本调用块（data/logs/2026-09-05.jsonl 真实样本格式，ID 脱敏） */
function textToolCallContent(name = 'batch_delete_scheduled_tasks', argsJson = '["taskaaaa", "taskbbbb"]'): string {
  return [
    '好的，马上为您处理。',
    '<dots_function_call>',
    `<invoke name="${name}">`,
    '<parameter name="task_ids">',
    argsJson,
    '</parameter>',
    '</invoke>',
    '</dots_function_call>',
  ].join('\n')
}

describe('processAIMessage 文本工具调用恢复', () => {
  beforeEach(() => {
    vi.resetAllMocks()

    mockGetUserAIConfig.mockReturnValue(undefined)
    mockBuildSystemPrompt.mockReturnValue({ role: 'system', content: '系统提示词' })
    mockBuildContext.mockReturnValue({
      userProfiles: {},
      conversationSummary: '',
      recentMessages: [],
      relatedMemories: [],
    })
  })

  it('无原生 toolCalls 时从 content 恢复工具调用并执行，最终回复不含调用文本', async () => {
    mockCallLLM
      .mockResolvedValueOnce({ content: textToolCallContent() })
      .mockResolvedValueOnce({ content: '已经删除了 2 个定时任务' })
    mockExecuteToolCall.mockResolvedValue({ success: true, message: '✅ 已删除 2 个任务' })

    const response = await processAIMessage(42, '删除所有已完成的定时任务', 'text', globalConfig)

    // 工具以恢复出的参数被执行
    expect(mockExecuteToolCall).toHaveBeenCalledTimes(1)
    expect(mockExecuteToolCall).toHaveBeenCalledWith(
      42,
      'batch_delete_scheduled_tasks',
      { task_ids: ['taskaaaa', 'taskbbbb'] },
    )

    // 最终 content 不含任何调用文本
    expect(response.content).toBe('已经删除了 2 个定时任务')
    expect(response.content).not.toContain('<dots_function_call>')
    expect(response.content).not.toContain('<invoke')

    // 恢复的调用走原生日志路径（start/end 配对）
    expect(mockLogTool).toHaveBeenCalledTimes(2)
    expect(mockLogTool.mock.calls[0][0].tool).toBe('batch_delete_scheduled_tasks')
  })

  it('恢复路径的二次生成 assistant 消息携带恢复出的 tool_calls 且 content 为剥离后正文', async () => {
    mockCallLLM
      .mockResolvedValueOnce({ content: textToolCallContent() })
      .mockResolvedValueOnce({ content: '搞定了' })
    mockExecuteToolCall.mockResolvedValue({ success: true, message: '✅ 已删除' })

    await processAIMessage(42, '删除任务', 'text', globalConfig)

    const secondCallArg = mockCallLLM.mock.calls[1][0]
    const assistantMsg = secondCallArg.messages.find(
      (m: { role: string }) => m.role === 'assistant',
    )
    expect(assistantMsg.content).toBe('好的，马上为您处理。')
    expect(assistantMsg.tool_calls).toHaveLength(1)
    expect(assistantMsg.tool_calls[0].function.name).toBe('batch_delete_scheduled_tasks')
    expect(JSON.parse(assistantMsg.tool_calls[0].function.arguments)).toEqual({
      task_ids: ['taskaaaa', 'taskbbbb'],
    })
  })

  it('纯调用块（无正文）时剥离后正文为空，恢复流程正常走通', async () => {
    const pure = textToolCallContent().split('\n').slice(1).join('\n')
    mockCallLLM
      .mockResolvedValueOnce({ content: pure })
      .mockResolvedValueOnce({ content: '删除完成' })
    mockExecuteToolCall.mockResolvedValue({ success: true, message: '✅ 已删除' })

    const response = await processAIMessage(42, '删除任务', 'text', globalConfig)

    expect(mockExecuteToolCall).toHaveBeenCalledTimes(1)
    expect(response.content).toBe('删除完成')
  })

  it('二次生成的回复又混入调用文本时兜底剥离（剥离后为空则回退工具结果）', async () => {
    mockCallLLM
      .mockResolvedValueOnce({ content: textToolCallContent() })
      // 二次回复模型又输出了纯调用块（抽风场景），剥离后正文为空
      .mockResolvedValueOnce({
        content: textToolCallContent().split('\n').slice(1).join('\n'),
      })
    mockExecuteToolCall.mockResolvedValue({ success: true, message: '✅ 工具结果兜底文案' })

    const response = await processAIMessage(42, '删除任务', 'text', globalConfig)

    expect(response.content).not.toContain('<dots_function_call>')
    expect(response.content).not.toContain('<invoke')
    expect(response.content).toBe('✅ 工具结果兜底文案')
  })

  it('二次生成回复混入调用块但剥离后仍有正文时：发送剥离后的正文', async () => {
    mockCallLLM
      .mockResolvedValueOnce({ content: textToolCallContent() })
      // 二次回复含正文+调用块
      .mockResolvedValueOnce({ content: textToolCallContent('delete_scheduled_task', '"taskeeee"') })
    mockExecuteToolCall.mockResolvedValue({ success: true, message: '✅ 工具结果兜底文案' })

    const response = await processAIMessage(42, '删除任务', 'text', globalConfig)

    expect(response.content).not.toContain('<dots_function_call>')
    expect(response.content).not.toContain('<invoke')
    expect(response.content).toBe('好的，马上为您处理。')
  })

  it('原生 toolCalls 已存在时不做文本恢复（不重复处理）', async () => {
    mockCallLLM
      .mockResolvedValueOnce({
        content: textToolCallContent('batch_delete_scheduled_tasks', '["leakedaaa"]'),
        toolCalls: [
          { id: 'call_native', type: 'function', function: { name: 'get_prompt', arguments: '{"k":"native"}' } },
        ],
      })
      .mockResolvedValueOnce({ content: '原生路径最终回复' })
    mockExecuteToolCall.mockResolvedValue({ success: true, message: 'ok' })

    const response = await processAIMessage(42, '查提示词', 'text', globalConfig)

    // 工具按原生参数执行，而非从 content 恢复的调用
    expect(mockExecuteToolCall).toHaveBeenCalledWith(42, 'get_prompt', { k: 'native' })
    expect(mockExecuteToolCall).not.toHaveBeenCalledWith(
      42,
      'batch_delete_scheduled_tasks',
      expect.anything(),
    )
    expect(response.content).toBe('原生路径最终回复')
  })

  it('正常文本回复不受兜底剥离影响（原样返回）', async () => {
    const content = '  这是一段正常回复，结尾保留空格。 '
    mockCallLLM.mockResolvedValueOnce({ content })

    const response = await processAIMessage(42, '你好', 'text', globalConfig)

    expect(response.content).toBe(content)
    expect(mockExecuteToolCall).not.toHaveBeenCalled()
  })
})
