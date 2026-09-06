/**
 * 聊天层 AI 错误友好文案单元测试（Spec 第 8 章 TC-CHAT-001 / TC-CHAT-002）
 *
 * 覆盖 friendlyAIErrorMessage 纯函数：
 * - TC-CHAT-001: rateLimited（429 耗尽）→ "当前使用人数较多，请稍后再试"
 * - TC-CHAT-002: 其他最终错误 → "AI 服务暂时不可用，请稍后再试"
 *
 * 原始错误信息仅保留在日志，不再透出给用户。
 */

import { describe, it, expect, vi } from 'vitest'

// 隔离：ai/index 的全部重依赖（不发起任何真实请求 / 不触碰 db 与引擎）
vi.mock('../llm-client', () => ({ callLLM: vi.fn() }))
vi.mock('@/lib/db/queries/ai', () => ({ getUserAIConfig: vi.fn() }))
vi.mock('@/lib/school/tools', () => ({ SCHOOL_TOOLS: [] }))
vi.mock('@/lib/logger', () => ({
  logger: { logSystem: vi.fn(), logTool: vi.fn(), logAI: vi.fn() },
}))
vi.mock('@/lib/memory', () => ({
  memoryManager: {
    buildContext: vi.fn(),
    saveConversation: vi.fn(),
    clearAll: vi.fn(),
    clearConversation: vi.fn(),
  },
}))
vi.mock('@/lib/cron/tools', () => ({
  CRON_TOOLS: [],
  CRON_SYSTEM_PROMPT: '',
  executeCronToolCall: vi.fn(),
}))

import { friendlyAIErrorMessage } from '../index'

describe('聊天层 AI 错误友好文案', () => {
  it('TC-CHAT-001: rateLimited 错误 → 回复"当前使用人数较多，请稍后再试"', () => {
    expect(friendlyAIErrorMessage({ error: 'API 限流 (429)', rateLimited: true })).toBe(
      '当前使用人数较多，请稍后再试',
    )
  })

  it('TC-CHAT-002: 其他最终错误 → 回复"AI 服务暂时不可用，请稍后再试"', () => {
    expect(friendlyAIErrorMessage({ error: '网络超时' })).toBe('AI 服务暂时不可用，请稍后再试')
    expect(friendlyAIErrorMessage({ error: 'API 限流 (429)', rateLimited: false })).toBe(
      'AI 服务暂时不可用，请稍后再试',
    )
  })

  it('边界：无 error 字段的空响应也返回通用文案，不抛错', () => {
    expect(friendlyAIErrorMessage({})).toBe('AI 服务暂时不可用，请稍后再试')
  })
})
