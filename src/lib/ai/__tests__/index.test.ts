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
  mockEnsureMarkdownMemory,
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
  mockEnsureMarkdownMemory: vi.fn(),
}))

vi.mock('../llm-client', () => ({ callLLM: mockCallLLM }))
vi.mock('@/lib/db/queries/ai', () => ({ getUserAIConfig: mockGetUserAIConfig }))
vi.mock('../prompt', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../prompt')>()
  return { ...actual, buildSystemPrompt: mockBuildSystemPrompt }
})
vi.mock('../tools', () => ({
  // 提供一个非空工具定义，便于断言多步循环中每轮回传都绑定同一份工具定义
  PROMPT_TOOLS: [{
    type: 'function',
    function: {
      name: 'get_prompt',
      description: 'mock tool definition',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  }],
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
    ensureMarkdownMemory: mockEnsureMarkdownMemory,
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
      coreMemoryIndex: '',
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
      // 空 content 兜底的总结调用也失败
      .mockResolvedValueOnce({ content: '', error: '总结失败' })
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

    // 二次生成与总结调用均失败：返回按工具结果成败区分的简短文案，绝不回显工具结果原文
    expect(response.content).toBe('操作未能完成，请稍后再试。')
    expect(response.content).not.toBe('提示词内容不能为空')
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
      coreMemoryIndex: '',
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

  it('二次生成的回复又输出调用块时：恢复出的调用被继续执行而非回显', async () => {
    mockCallLLM
      .mockResolvedValueOnce({ content: textToolCallContent() })
      // 二次回复模型又输出了纯调用块（抽风场景）：多步循环下继续执行该调用
      .mockResolvedValueOnce({
        content: textToolCallContent().split('\n').slice(1).join('\n'),
      })
      .mockResolvedValueOnce({ content: '好的，已全部处理完成。' })
    mockExecuteToolCall.mockResolvedValue({ success: true, message: '✅ 工具结果兜底文案' })

    const response = await processAIMessage(42, '删除任务', 'text', globalConfig)

    // 两轮调用都被执行
    expect(mockExecuteToolCall).toHaveBeenCalledTimes(2)
    expect(mockLogTool).toHaveBeenCalledTimes(4)

    // 最终回复来自第三次生成，不泄露任何调用文本，也不回显工具结果原文
    expect(response.content).toBe('好的，已全部处理完成。')
    expect(response.content).not.toContain('<dots_function_call>')
    expect(response.content).not.toContain('<invoke')
    expect(response.content).not.toBe('✅ 工具结果兜底文案')
  })

  it('二次生成回复混入调用块且带正文时：调用被执行，正文作为 assistant 上下文保留', async () => {
    mockCallLLM
      .mockResolvedValueOnce({ content: textToolCallContent() })
      // 二次回复含正文+调用块：正文保留为上下文，调用继续执行
      .mockResolvedValueOnce({ content: textToolCallContent('delete_scheduled_task', 'taskeeee') })
      .mockResolvedValueOnce({ content: '已删除任务 taskeeee。' })
    mockExecuteToolCall
      .mockResolvedValueOnce({ success: true, message: '✅ 已删除 2 个任务' })
      .mockResolvedValueOnce({ success: true, message: '✅ 已删除 taskeeee' })

    const response = await processAIMessage(42, '删除任务', 'text', globalConfig)

    // 第二轮的 delete 调用按恢复出的参数执行
    expect(mockExecuteToolCall).toHaveBeenCalledTimes(2)
    expect(mockExecuteToolCall).toHaveBeenNthCalledWith(2, 42, 'delete_scheduled_task', { task_ids: 'taskeeee' })

    // 第三次生成的消息数组中，第二轮 assistant 消息携带剥离后的正文与新恢复的调用
    const thirdCallArg = mockCallLLM.mock.calls[2][0]
    const assistantMsgs = thirdCallArg.messages.filter((m: { role: string }) => m.role === 'assistant')
    expect(assistantMsgs).toHaveLength(2)
    expect(assistantMsgs[1].content).toBe('好的，马上为您处理。')
    expect(assistantMsgs[1].tool_calls[0].function.name).toBe('delete_scheduled_task')

    // 最终回复为自然语言，无调用文本泄露
    expect(response.content).toBe('已删除任务 taskeeee。')
    expect(response.content).not.toContain('<dots_function_call>')
    expect(response.content).not.toContain('<invoke')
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

// ---------------------------------------------------------------------------
// 多步工具调用循环（工具结果回传时绑定 tools，循环直到纯文本或达到轮数上限）
// ---------------------------------------------------------------------------

/** 纯文本调用块（无正文），工具名/参数名/参数值可自定义 */
function dotsCall(
  name = 'batch_delete_scheduled_tasks',
  paramName = 'task_ids',
  value = '["taskaaaa", "taskbbbb"]',
): string {
  return [
    '<dots_function_call>',
    `<invoke name="${name}">`,
    `<parameter name="${paramName}">`,
    value,
    '</parameter>',
    '</invoke>',
    '</dots_function_call>',
  ].join('\n')
}

describe('processAIMessage 多步工具循环与空回复兜底', () => {
  beforeEach(() => {
    vi.resetAllMocks()

    mockGetUserAIConfig.mockReturnValue(undefined)
    mockBuildSystemPrompt.mockReturnValue({ role: 'system', content: '系统提示词' })
    mockBuildContext.mockReturnValue({
      userProfiles: {},
      conversationSummary: '',
      recentMessages: [],
      relatedMemories: [],
      coreMemoryIndex: '',
    })
  })

  it('多步链路：第 1 轮文本调用 list → 第 2 轮文本调用 delete → 第 3 轮纯文本总结', async () => {
    mockCallLLM
      .mockResolvedValueOnce({ content: dotsCall('list_scheduled_tasks') })
      .mockResolvedValueOnce({ content: dotsCall('delete_scheduled_task', 'task_id', 'taskaaaa') })
      .mockResolvedValueOnce({
        content: '已删除任务 taskaaaa，剩余 2 个任务。',
        usage: { prompt: 100, completion: 20 },
      })
    mockExecuteToolCall
      .mockResolvedValueOnce({ success: true, message: '✅ 共 3 个任务：taskaaaa、taskbbbb、taskcccc' })
      .mockResolvedValueOnce({ success: true, message: '✅ 已删除 taskaaaa' })

    const response = await processAIMessage(42, '删掉第一个定时任务', 'text', globalConfig)

    // 两次工具都按恢复出的参数执行
    expect(mockExecuteToolCall).toHaveBeenCalledTimes(2)
    expect(mockExecuteToolCall).toHaveBeenNthCalledWith(1, 42, 'list_scheduled_tasks', { task_ids: ['taskaaaa', 'taskbbbb'] })
    expect(mockExecuteToolCall).toHaveBeenNthCalledWith(2, 42, 'delete_scheduled_task', { task_id: 'taskaaaa' })

    // 每轮执行都走现有日志埋点（2 对 start/end）
    expect(mockLogTool).toHaveBeenCalledTimes(4)
    expect(mockLogTool.mock.calls[0][0].action).toBe('tool_call_start')
    expect(mockLogTool.mock.calls[1][0].action).toBe('tool_call_end')
    expect(mockLogTool.mock.calls[2][0].action).toBe('tool_call_start')
    expect(mockLogTool.mock.calls[3][0].action).toBe('tool_call_end')

    // 工具结果回传的生成调用绑定了与第一轮相同的工具定义
    const firstCall = mockCallLLM.mock.calls[0][0]
    const secondCall = mockCallLLM.mock.calls[1][0]
    const thirdCall = mockCallLLM.mock.calls[2][0]
    expect(secondCall.tools).toBeDefined()
    expect(secondCall.tools).toBe(firstCall.tools)

    // 最终回复为自然语言，无调用文本泄露
    expect(response.content).toBe('已删除任务 taskaaaa，剩余 2 个任务。')
    expect(response.content).not.toContain('<dots_function_call>')
    expect(response.content).not.toContain('<invoke')

    // usage 按轮累计
    expect(response.usage).toEqual({ prompt: 100, completion: 20 })

    // toolResult 为最后一次执行的工具
    expect(response.toolResult).toMatchObject({ tool: 'delete_scheduled_task', success: true })

    // 未达上限的生成不注入上限约束指令
    expect(thirdCall.messages.some((m: { content: string }) => m.content.includes('轮次已达上限'))).toBe(false)
  })

  it('多步循环的消息数组按 OpenAI 格式逐轮累积（assistant(tool_calls) + tool(result) 配对）', async () => {
    mockCallLLM
      .mockResolvedValueOnce({ content: dotsCall('list_scheduled_tasks') })
      .mockResolvedValueOnce({ content: dotsCall('delete_scheduled_task', 'task_id', 'taskaaaa') })
      .mockResolvedValueOnce({ content: '已删除任务 taskaaaa。' })
    mockExecuteToolCall
      .mockResolvedValueOnce({ success: true, message: '✅ 共 3 个任务' })
      .mockResolvedValueOnce({ success: true, message: '✅ 已删除 taskaaaa' })

    await processAIMessage(42, '删掉第一个定时任务', 'text', globalConfig)

    // 第 2 次调用：1 条 assistant（携带恢复的 tool_calls）+ 1 条 tool（第 1 轮结果）
    const call2 = mockCallLLM.mock.calls[1][0]
    const assistants2 = call2.messages.filter((m: { role: string }) => m.role === 'assistant')
    const tools2 = call2.messages.filter((m: { role: string }) => m.role === 'tool')
    expect(assistants2).toHaveLength(1)
    expect(assistants2[0].tool_calls).toHaveLength(1)
    expect(assistants2[0].tool_calls[0].function.name).toBe('list_scheduled_tasks')
    expect(tools2).toHaveLength(1)
    expect(tools2[0].tool_call_id).toBe(assistants2[0].tool_calls[0].id)
    expect(tools2[0].content).toBe('✅ 共 3 个任务')

    // 第 3 次调用：累积到 2 条 assistant + 2 条 tool，配对完整
    const call3 = mockCallLLM.mock.calls[2][0]
    const assistants3 = call3.messages.filter((m: { role: string }) => m.role === 'assistant')
    const tools3 = call3.messages.filter((m: { role: string }) => m.role === 'tool')
    expect(assistants3).toHaveLength(2)
    expect(assistants3[1].tool_calls[0].function.name).toBe('delete_scheduled_task')
    expect(tools3).toHaveLength(2)
    expect(tools3[1].tool_call_id).toBe(assistants3[1].tool_calls[0].id)
    expect(tools3[1].content).toBe('✅ 已删除 taskaaaa')

    // 首条 system 提示词始终在消息数组最前
    expect(call3.messages[0].role).toBe('system')
  })

  it('轮数上限：模型持续返回调用时最多执行 6 次后终止，最终回复来自兜底而非工具结果原文', async () => {
    // 所有轮次（含上限后的最后一次生成与空内容兜底总结）都返回调用文本
    mockCallLLM.mockResolvedValue({ content: dotsCall() })
    mockExecuteToolCall.mockResolvedValue({ success: true, message: '✅ 已删除 2 个任务（工具结果原文）' })

    const response = await processAIMessage(42, '把任务都删掉', 'text', globalConfig)

    // 最多 6 次 executeToolCall
    expect(mockExecuteToolCall).toHaveBeenCalledTimes(6)

    // callLLM：初始 1 + 5 次工具回传 + 上限后的无工具生成 1 + 空内容兜底总结 1 = 8
    expect(mockCallLLM).toHaveBeenCalledTimes(8)

    // 第 7 次（上限后的最后一次生成）：不绑定 tools，且带 system 约束指令
    const cappedCall = mockCallLLM.mock.calls[6][0]
    expect(cappedCall.tools).toBeUndefined()
    expect(cappedCall.messages.some((m: { role: string; content: string }) =>
      m.role === 'system' && m.content.includes('禁止'))).toBe(true)

    // 第 8 次（空内容兜底总结）：同样不绑定 tools，带总结指令
    const summaryCall = mockCallLLM.mock.calls[7][0]
    expect(summaryCall.tools).toBeUndefined()
    expect(summaryCall.messages.some((m: { role: string; content: string }) =>
      m.role === 'system' && m.content.includes('总结'))).toBe(true)

    // 最终回复是简短兜底文案：不含工具结果原文、不含调用文本
    expect(response.content).toBe('操作已完成。')
    expect(response.content).not.toContain('工具结果原文')
    expect(response.content).not.toContain('<dots_function_call>')
    expect(response.content).not.toContain('<invoke')
  })

  it('空内容兜底：最终轮返回空 content 时发起无工具总结调用，不回显工具结果原文', async () => {
    mockCallLLM
      .mockResolvedValueOnce({ content: dotsCall() })
      .mockResolvedValueOnce({ content: '' })
      .mockResolvedValueOnce({ content: '已为您删除 2 个定时任务。' })
    mockExecuteToolCall.mockResolvedValue({ success: true, message: '✅ 已删除 2 个任务（工具结果原文）' })

    const response = await processAIMessage(42, '删除任务', 'text', globalConfig)

    expect(mockExecuteToolCall).toHaveBeenCalledTimes(1)
    expect(mockCallLLM).toHaveBeenCalledTimes(3)

    // 总结调用不绑定 tools
    const summaryCall = mockCallLLM.mock.calls[2][0]
    expect(summaryCall.tools).toBeUndefined()
    expect(summaryCall.messages.some((m: { role: string; content: string }) =>
      m.role === 'system' && m.content.includes('总结'))).toBe(true)

    // 最终回复为总结调用的自然语言
    expect(response.content).toBe('已为您删除 2 个定时任务。')
    expect(response.content).not.toContain('工具结果原文')
  })

  it('空内容兜底：总结调用也失败且工具执行成功时返回成功简短文案', async () => {
    mockCallLLM
      .mockResolvedValueOnce({ content: dotsCall() })
      .mockResolvedValueOnce({ content: '' })
      .mockResolvedValueOnce({ content: '', error: '总结调用失败' })
    mockExecuteToolCall.mockResolvedValue({ success: true, message: '✅ 已删除 2 个任务（工具结果原文）' })

    const response = await processAIMessage(42, '删除任务', 'text', globalConfig)

    expect(response.content).toBe('操作已完成。')
    expect(response.content).not.toContain('工具结果原文')
  })

  it('空内容兜底：总结调用也失败且工具执行失败时返回失败简短文案', async () => {
    mockCallLLM
      .mockResolvedValueOnce({ content: dotsCall() })
      .mockResolvedValueOnce({ content: '' })
      .mockResolvedValueOnce({ content: '', error: '总结调用失败' })
    mockExecuteToolCall.mockResolvedValue({ success: false, message: '删除失败：任务不存在（工具结果原文）' })

    const response = await processAIMessage(42, '删除任务', 'text', globalConfig)

    expect(response.content).toBe('操作未能完成，请稍后再试。')
    expect(response.content).not.toContain('删除失败')
  })

  it('最终回复混入解析失败的调用块时：剥离并以总结兜底，不泄露调用文本', async () => {
    mockCallLLM
      .mockResolvedValueOnce({ content: dotsCall() })
      // 二次回复是无法解析出调用的残缺块：剥离后正文为空 → 走总结兜底
      .mockResolvedValueOnce({ content: '<dots_function_call>\n残缺调用块</dots_function_call>' })
      .mockResolvedValueOnce({ content: '操作已处理完毕。' })
    mockExecuteToolCall.mockResolvedValue({ success: true, message: '✅ 已删除' })

    const response = await processAIMessage(42, '删除任务', 'text', globalConfig)

    // 残缺块不会被当作调用执行
    expect(mockExecuteToolCall).toHaveBeenCalledTimes(1)
    expect(mockCallLLM).toHaveBeenCalledTimes(3)
    expect(response.content).toBe('操作已处理完毕。')
    expect(response.content).not.toContain('<dots_function_call>')
  })

  it('单步回归：一次调用即完成（第二轮返回正常文本），行为与旧版一致', async () => {
    mockCallLLM
      .mockResolvedValueOnce(toolCallResponse('call_single', 'get_prompt'))
      .mockResolvedValueOnce({ content: '最终回复内容', usage: { prompt: 15, completion: 8 } })
    mockExecuteToolCall.mockResolvedValue({ success: true, message: '✅ 当前无个人提示词' })

    const response = await processAIMessage(42, '我的提示词是什么？', 'text', globalConfig)

    expect(mockExecuteToolCall).toHaveBeenCalledTimes(1)
    expect(mockLogTool).toHaveBeenCalledTimes(2)
    expect(mockCallLLM).toHaveBeenCalledTimes(2)
    expect(response.content).toBe('最终回复内容')
    expect(response.usage).toEqual({ prompt: 15, completion: 8 })
  })
})

// ---------------------------------------------------------------------------
// Prompt Cache 前缀稳定性、时间戳后置与 maxContextRounds
// ---------------------------------------------------------------------------

describe('processAIMessage Prompt Cache 稳定性', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mockGetUserAIConfig.mockReturnValue(undefined)
    mockBuildSystemPrompt.mockReturnValue({ role: 'system', content: '静态系统提示词' })
    mockBuildContext.mockReturnValue({
      userProfiles: { career: '后端开发' },
      conversationSummary: '',
      recentMessages: [
        { role: 'user', content: '[12-26 20:00] 昨天的问题' },
        { role: 'assistant', content: '[12-26 20:01] 昨天的回答' },
      ],
      relatedMemories: ['每轮动态召回的记忆不应进入 system'],
      coreMemoryIndex: '# 核心记忆索引\n\n- [2026-12-27][preference] 喜欢简洁直接的中文回复',
    })
  })

  it('两轮不同时间请求共享字节级一致的 system 前缀，当前时间仅在最新 user 消息', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-27T01:02:33Z')) // 上海 09:02
      mockCallLLM.mockImplementation(async () => ({ content: '收到' }))
      await processAIMessage(42, '第一轮', 'text', { ...globalConfig, maxContextRounds: 7 })

      vi.setSystemTime(new Date('2026-12-27T01:03:44Z')) // 上海 09:03
      await processAIMessage(42, '第二轮', 'text', { ...globalConfig, maxContextRounds: 7 })

      expect(mockCallLLM).toHaveBeenCalledTimes(2)
      const firstRequest = mockCallLLM.mock.calls[0][0] as { messages: Array<{ role: string; content: string }> }
      const secondRequest = mockCallLLM.mock.calls[1][0] as { messages: Array<{ role: string; content: string }> }

      const firstSystem = firstRequest.messages[0]
      const secondSystem = secondRequest.messages[0]
      expect(firstSystem.role).toBe('system')
      expect(secondSystem.role).toBe('system')
      expect(firstSystem.content).toBe(secondSystem.content)
      expect(firstRequest.messages.filter(m => m.role === 'system')).toHaveLength(1)

      // 静态规则与核心索引位于首条 system，核心索引在最末尾
      expect(firstSystem.content).toContain('[CRON_SYSTEM_PROMPT_MOCK]')
      expect(firstSystem.content).toContain('memory_search')
      expect(firstSystem.content).toContain('memory_read_topic')
      expect(firstSystem.content).toContain('memory_save')
      expect(firstSystem.content).toContain('memory_forget')
      expect(firstSystem.content.endsWith(
        '# 核心记忆索引\n\n- [2026-12-27][preference] 喜欢简洁直接的中文回复',
      )).toBe(true)

      // 动态 relatedMemories 与动态时间均不得进入 system
      expect(firstSystem.content).not.toContain('每轮动态召回的记忆')
      expect(firstSystem.content).not.toContain('[系统时间')
      expect(firstSystem.content).not.toContain('[当前时间: 2026-')
      expect(firstSystem.content).not.toContain('09:02')
      expect(secondSystem.content).not.toContain('09:03')

      // 当前时间只附在最新一条 user 消息
      const firstLatestUser = firstRequest.messages[firstRequest.messages.length - 1]
      const secondLatestUser = secondRequest.messages[secondRequest.messages.length - 1]
      expect(firstLatestUser).toEqual({
        role: 'user',
        content: '[当前时间: 2026-12-27 09:02 (Asia/Shanghai)]\n第一轮',
      })
      expect(secondLatestUser).toEqual({
        role: 'user',
        content: '[当前时间: 2026-12-27 09:03 (Asia/Shanghai)]\n第二轮',
      })
      // 旧历史保持原样（已有 [MM-DD HH:mm] 前缀，不追加当前时间）
      expect(firstRequest.messages[1].content).toBe('[12-26 20:00] 昨天的问题')
      expect(secondRequest.messages[1].content).toBe('[12-26 20:00] 昨天的问题')
    } finally {
      vi.useRealTimers()
    }
  })

  it('主链路把配置的 maxContextRounds 传给 MemoryManager，不再写死 3', async () => {
    mockCallLLM.mockResolvedValue({ content: '收到' })

    await processAIMessage(42, '测试', 'text', { ...globalConfig, maxContextRounds: 12 })

    expect(mockEnsureMarkdownMemory).toHaveBeenCalledWith('42')
    expect(mockBuildContext).toHaveBeenCalledWith('42', undefined, 12)
    expect(mockSaveConversation).toHaveBeenCalledWith('42', '测试', '收到')
  })

  it('多轮工具调用 usage 累加时保留并累加 cached_tokens 观测字段', async () => {
    mockCallLLM
      .mockResolvedValueOnce({
        ...toolCallResponse(),
        usage: {
          prompt: 100,
          completion: 5,
          cachedTokens: 60,
          cached_tokens: 60,
          cacheHitTokens: 60,
          cacheMissTokens: 40,
        },
      })
      .mockResolvedValueOnce({
        content: '最终回复',
        usage: {
          prompt: 120,
          completion: 10,
          cachedTokens: 90,
          cached_tokens: 90,
          cacheHitTokens: 90,
          cacheMissTokens: 30,
        },
      })
    mockExecuteToolCall.mockResolvedValue({ success: true, message: 'ok' })

    const response = await processAIMessage(42, '查一下', 'text', globalConfig)

    expect(response.usage).toEqual({
      prompt: 220,
      completion: 15,
      cachedTokens: 150,
      cached_tokens: 150,
      cacheHitTokens: 150,
      cacheMissTokens: 70,
    })
  })
})
