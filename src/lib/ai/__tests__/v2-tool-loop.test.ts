/**
 * AI 多步工具循环 v2：同轮多 toolCalls、坏 JSON 明确反馈、MAX_TOOL_ROUNDS=6
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockCallLLM, mockLogTool, mockLogSystem } = vi.hoisted(() => ({
  mockCallLLM: vi.fn(),
  mockLogTool: vi.fn(),
  mockLogSystem: vi.fn(),
}))

vi.mock('../llm-client', () => ({ callLLM: mockCallLLM }))
vi.mock('../../logger', () => ({
  logger: { logTool: mockLogTool, logSystem: mockLogSystem },
}))

import { runToolLoop, MAX_TOOL_ROUNDS } from '../tool-loop'
import type { ToolDefinition } from '../types'

const llmConfig = {
  baseUrl: 'http://localhost',
  apiKey: 'fake',
  model: 'fake-model',
  maxTokens: 1024,
  temperature: 0.2,
}

const tools: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'tool_a',
      description: 'A',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'tool_b',
      description: 'B',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
]

beforeEach(() => {
  mockCallLLM.mockReset()
  mockLogTool.mockReset()
})

describe('runToolLoop v2', () => {
  it('同一轮返回多个 toolCalls 时按顺序全部执行，不丢弃后续调用', async () => {
    const executeTool = vi.fn(async (_uid, name, args) => ({
      success: true,
      status: 'success' as const,
      message: `${name}:${JSON.stringify(args)}`,
    }))
    mockCallLLM
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          { id: 'c1', type: 'function', function: { name: 'tool_a', arguments: '{"x":1}' } },
          { id: 'c2', type: 'function', function: { name: 'tool_b', arguments: '{"y":2}' } },
        ],
      })
      .mockResolvedValueOnce({ content: '两个工具都完成了' })

    const result = await runToolLoop({
      userId: 'u1',
      messages: [{ role: 'system', content: 'sys' }],
      llmConfig,
      tools,
      executeTool,
    })

    expect(executeTool).toHaveBeenCalledTimes(2)
    expect(executeTool.mock.calls[0]).toEqual(['u1', 'tool_a', { x: 1 }])
    expect(executeTool.mock.calls[1]).toEqual(['u1', 'tool_b', { y: 2 }])
    expect(result.toolExecCount).toBe(2)
    expect(result.rounds).toBe(1)
    expect(result.response.content).toBe('两个工具都完成了')

    const secondReq = mockCallLLM.mock.calls[1][0]
    const toolMessages = secondReq.messages.filter((m: { role: string }) => m.role === 'tool')
    expect(toolMessages).toHaveLength(2)
    expect(toolMessages[0].tool_call_id).toBe('c1')
    expect(toolMessages[1].tool_call_id).toBe('c2')
  })

  it('工具参数 JSON.parse 失败：返回明确格式错误，不静默传 {} 且不执行工具', async () => {
    const executeTool = vi.fn(async () => ({ success: true, message: '不应执行' }))
    mockCallLLM
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          { id: 'bad', type: 'function', function: { name: 'tool_a', arguments: '{bad json' } },
        ],
      })
      .mockResolvedValueOnce({ content: '已修正参数' })

    const result = await runToolLoop({
      userId: 'u1',
      messages: [{ role: 'system', content: 'sys' }],
      llmConfig,
      tools,
      executeTool,
    })

    expect(executeTool).not.toHaveBeenCalled()
    expect(result.toolExecCount).toBe(1)
    const secondReq = mockCallLLM.mock.calls[1][0]
    const toolMsg = secondReq.messages.find((m: { role: string }) => m.role === 'tool')
    expect(toolMsg.content).toContain('参数 JSON 格式错误')
    expect(toolMsg.content).toContain('arguments')
    expect(toolMsg.content).not.toContain('"{}"')
  })

  it('MAX_TOOL_ROUNDS=6：持续调用时最多 6 轮工具执行，并做无工具总结', async () => {
    expect(MAX_TOOL_ROUNDS).toBe(6)
    mockCallLLM.mockImplementation(async () => ({
      content: '',
      toolCalls: [
        {
          id: `call-${mockCallLLM.mock.calls.length}`,
          type: 'function',
          function: { name: 'tool_a', arguments: '{}' },
        },
      ],
    }))
    const executeTool = vi.fn(async () => ({ success: true, message: 'ok' }))

    await runToolLoop({
      userId: 'u1',
      messages: [{ role: 'system', content: 'sys' }],
      llmConfig,
      tools,
      executeTool,
    })

    expect(executeTool).toHaveBeenCalledTimes(6)
    expect(mockCallLLM).toHaveBeenCalledTimes(7)
    const finalRequest = mockCallLLM.mock.calls[6][0]
    expect(finalRequest.tools).toBeUndefined()
    expect(finalRequest.messages.at(-1).content).toContain('工具调用轮次已达上限')
  })

  it('告警/部分失败在工具消息中附结构化 [tool_result] 状态', async () => {
    const executeTool = vi.fn(async () => ({
      success: false,
      status: 'warning' as const,
      message: '⚠️ 已经是暂停状态',
    }))
    mockCallLLM
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          { id: 'warn', type: 'function', function: { name: 'tool_a', arguments: '{}' } },
        ],
      })
      .mockResolvedValueOnce({ content: '任务已经是暂停状态' })

    await runToolLoop({
      userId: 'u1',
      messages: [{ role: 'system', content: 'sys' }],
      llmConfig,
      tools,
      executeTool,
    })

    const toolMsg = mockCallLLM.mock.calls[1][0].messages.find((m: { role: string }) => m.role === 'tool')
    expect(toolMsg.content).toContain('[tool_result]')
    expect(toolMsg.content).toContain('"status":"warning"')
    expect(toolMsg.content).toContain('"success":false')
  })
})
