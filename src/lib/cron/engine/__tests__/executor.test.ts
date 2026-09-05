/**
 * 引擎执行器 buildAIContext 单元测试
 *
 * 覆盖（Spec P8 修复）：定时任务执行的 AI 上下文注入当前系统时间与任务元信息。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockGetConfig } = vi.hoisted(() => ({
  mockGetConfig: vi.fn(),
}))

vi.mock('../../../config', () => ({
  configManager: {
    getConfig: mockGetConfig,
    onUpdate: vi.fn(),
  },
}))

vi.mock('../../../logger', () => ({
  logger: { logSystem: vi.fn() },
}))

vi.mock('../../../napcat-ws', () => ({
  napcatWS: { sendAction: vi.fn() },
}))

vi.mock('../../../ai/llm-client', () => ({
  callLLM: vi.fn(),
}))

vi.mock('../../../db/queries/ai', () => ({
  getUserAIConfig: vi.fn(),
}))

vi.mock('../../../tts', () => ({
  textToSpeech: vi.fn(),
}))

import { buildAIContext } from '../executor'
import type { TaskExecution } from '../types'

function makeExec(overrides: Partial<TaskExecution> = {}): TaskExecution {
  return {
    id: 'exec-1',
    taskId: 'task-1',
    userId: '10001',
    scheduledAt: new Date('2026-09-05T08:00:00').getTime(),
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

    expect(context.systemPrompt).toContain('[任务: 喝水提醒 | 类型: oneTime | 计划执行:')
    // 计划执行时间与 exec.scheduledAt 一致
    expect(context.systemPrompt).toContain(new Date(exec.scheduledAt).toLocaleString('zh-CN'))
  })

  it('保留任务提示词与执行规则', () => {
    const context = buildAIContext(makeExec())

    expect(context.systemPrompt).toContain('提醒用户喝水')
    expect(context.systemPrompt).toContain('[SILENT]')
    expect(context.systemPrompt).toContain('全局系统提示词')
  })

  it('tools JSON 快照解析为工具列表', () => {
    const exec = makeExec({ tools: JSON.stringify(['web_search']) })
    const context = buildAIContext(exec)

    expect(context.tools).toEqual(['web_search'])
    expect(context.userId).toBe('10001')
  })
})
