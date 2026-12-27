/**
 * callLLM 统一重试单元测试
 *
 * 覆盖（Spec 第 8 章 TC-RETRY-001 ~ 008）：
 * - 首次 + 最多 5 次重试，指数退避 1s/2s/4s/8s/16s + 随机抖动
 * - 可重试：网络错误 / 超时 / 429 / 5xx / 200 但无 choices
 * - 不可重试：400/401/403（立即返回，fetch 仅调用 1 次）
 * - 429 耗尽返回 rateLimited: true；网络错误耗尽无 rateLimited
 * - 每次重试记录日志事件 llm.retry
 *
 * 隔离方案：mock global.fetch + mock logger + fake timers（跳过真实退避等待）。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { mockLogSystem } = vi.hoisted(() => ({
  mockLogSystem: vi.fn(),
}))

vi.mock('../../logger', () => ({
  logger: {
    logSystem: mockLogSystem,
  },
}))

import { callLLM } from '../llm-client'
import type { LLMRequest, LLMResponse } from '../types'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const baseRequest: LLMRequest = {
  messages: [{ role: 'user', content: '你好' }],
  config: {
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'test-key',
    model: 'test-model',
    maxTokens: 1024,
    temperature: 0.7,
  },
}

const mockFetch = vi.fn()

/** 构造 HTTP 错误响应 */
function httpError(status: number, text = 'error body'): Response {
  return new Response(text, { status })
}

/** 构造成功响应 */
function okBody(): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: '模型回复' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }),
    { status: 200 },
  )
}

/**
 * 在 fake timers 下执行 callLLM：
 * 先发起调用，再推进所有 timer（跳过退避等待），最后取回结果。
 */
async function callWithTimers(request: LLMRequest): Promise<LLMResponse> {
  const promise = callLLM(request)
  await vi.runAllTimersAsync()
  return promise
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.stubGlobal('fetch', mockFetch)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// ---------------------------------------------------------------------------
// 重试成功路径
// ---------------------------------------------------------------------------

describe('callLLM 统一重试 - 成功路径', () => {
  it('TC-RETRY-001: 第 2 次调用成功则正常返回，日志记录 1 次重试', async () => {
    mockFetch
      .mockResolvedValueOnce(httpError(500))
      .mockResolvedValueOnce(okBody())

    const result = await callWithTimers(baseRequest)

    expect(result.error).toBeUndefined()
    expect(result.content).toBe('模型回复')
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(mockLogSystem).toHaveBeenCalledWith(
      'llm.retry',
      expect.objectContaining({ attempt: 1 }),
    )
    expect(mockLogSystem).toHaveBeenCalledTimes(1)
  })

  it('TC-RETRY-002: 500 后重试成功，正常返回', async () => {
    mockFetch
      .mockResolvedValueOnce(httpError(502))
      .mockResolvedValueOnce(okBody())

    const result = await callWithTimers(baseRequest)

    expect(result.error).toBeUndefined()
    expect(result.content).toBe('模型回复')
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('TC-RETRY-003: 恰好第 5 次重试成功，共 6 次调用', async () => {
    for (let i = 0; i < 5; i++) {
      mockFetch.mockResolvedValueOnce(httpError(500))
    }
    mockFetch.mockResolvedValueOnce(okBody())

    const result = await callWithTimers(baseRequest)

    expect(result.error).toBeUndefined()
    expect(result.content).toBe('模型回复')
    expect(mockFetch).toHaveBeenCalledTimes(6)
    expect(mockLogSystem).toHaveBeenCalledTimes(5)
    // 重试序号依次为 1~5
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(mockLogSystem).toHaveBeenCalledWith(
        'llm.retry',
        expect.objectContaining({ attempt }),
      )
    }
  })

  it('重试退避序列为 1s/2s/4s/8s/16s（含抖动上限 500ms）', async () => {
    for (let i = 0; i < 5; i++) {
      mockFetch.mockResolvedValueOnce(httpError(500))
    }
    mockFetch.mockResolvedValueOnce(okBody())

    await callWithTimers(baseRequest)

    const delays = mockLogSystem.mock.calls.map(
      (call) => (call[1] as { nextDelayMs: number }).nextDelayMs,
    )
    const baseDelays = [1000, 2000, 4000, 8000, 16000]
    expect(delays.length).toBe(5)
    for (let i = 0; i < 5; i++) {
      expect(delays[i]).toBeGreaterThanOrEqual(baseDelays[i])
      expect(delays[i]).toBeLessThan(baseDelays[i] + 500)
    }
  })
})

// ---------------------------------------------------------------------------
// 重试耗尽
// ---------------------------------------------------------------------------

describe('callLLM 统一重试 - 耗尽', () => {
  it('TC-RETRY-004: 网络错误 5 次重试耗尽，返回错误且无 rateLimited', async () => {
    mockFetch.mockRejectedValue(new Error('fetch failed'))

    const result = await callWithTimers(baseRequest)

    expect(result.content).toBe('')
    expect(result.error).toBeDefined()
    expect(result.rateLimited).toBeUndefined()
    expect(mockFetch).toHaveBeenCalledTimes(6)
  })

  it('TC-RETRY-005: 429 耗尽后返回 rateLimited=true', async () => {
    for (let i = 0; i < 6; i++) {
      mockFetch.mockResolvedValueOnce(httpError(429, 'Too Many Requests'))
    }

    const result = await callWithTimers(baseRequest)

    expect(result.content).toBe('')
    expect(result.error).toContain('429')
    expect(result.rateLimited).toBe(true)
    expect(mockFetch).toHaveBeenCalledTimes(6)
  })
})

// ---------------------------------------------------------------------------
// 不可重试错误
// ---------------------------------------------------------------------------

describe('callLLM 统一重试 - 不可重试', () => {
  it('TC-RETRY-006: 401 不重试立即返回，fetch 仅调用 1 次', async () => {
    mockFetch.mockResolvedValueOnce(httpError(401, 'Unauthorized'))

    const result = await callWithTimers(baseRequest)

    expect(result.error).toContain('401')
    expect(result.rateLimited).toBeUndefined()
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(mockLogSystem).not.toHaveBeenCalled()
  })

  it('TC-RETRY-007: 400 不重试立即返回，fetch 仅调用 1 次', async () => {
    mockFetch.mockResolvedValueOnce(httpError(400, 'Bad Request'))

    const result = await callWithTimers(baseRequest)

    expect(result.error).toContain('400')
    expect(result.rateLimited).toBeUndefined()
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(mockLogSystem).not.toHaveBeenCalled()
  })

  it('403 不重试立即返回，fetch 仅调用 1 次', async () => {
    mockFetch.mockResolvedValueOnce(httpError(403, 'Forbidden'))

    const result = await callWithTimers(baseRequest)

    expect(result.error).toContain('403')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// 空响应
// ---------------------------------------------------------------------------

describe('callLLM 统一重试 - 空响应', () => {
  it('TC-RETRY-008: 200 但无 choices 视为可重试错误，重试后成功', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }))
      .mockResolvedValueOnce(okBody())

    const result = await callWithTimers(baseRequest)

    expect(result.error).toBeUndefined()
    expect(result.content).toBe('模型回复')
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(mockLogSystem).toHaveBeenCalledTimes(1)
  })

  it('空响应耗尽后返回错误且无 rateLimited', async () => {
    for (let i = 0; i < 6; i++) {
      mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }))
    }

    const result = await callWithTimers(baseRequest)

    expect(result.error).toContain('空响应')
    expect(result.rateLimited).toBeUndefined()
    expect(mockFetch).toHaveBeenCalledTimes(6)
  })
})

// ---------------------------------------------------------------------------
// Prompt Cache usage 解析与结构化日志
// ---------------------------------------------------------------------------

describe('callLLM cached_tokens 解析与观测', () => {
  it('解析 OpenAI usage.prompt_tokens_details.cached_tokens 并记录 llm.usage', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{ message: { content: '缓存命中' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 42,
        prompt_tokens_details: { cached_tokens: 768 },
      },
    }), { status: 200 }))

    const result = await callWithTimers(baseRequest)

    expect(result.error).toBeUndefined()
    expect(result.usage).toEqual({
      prompt: 1000,
      completion: 42,
      cachedTokens: 768,
      cached_tokens: 768,
      cacheHitTokens: 768,
      cacheMissTokens: 232,
    })
    expect(mockLogSystem).toHaveBeenCalledWith('llm.usage', {
      model: 'test-model',
      promptTokens: 1000,
      completionTokens: 42,
      cachedTokens: 768,
      promptCacheHitTokens: 768,
      promptCacheMissTokens: 232,
      cacheHitRate: 0.768,
    })
  })

  it('兼容 DeepSeek prompt_cache_hit_tokens / prompt_cache_miss_tokens', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{ message: { content: 'DeepSeek 缓存命中' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 800,
        completion_tokens: 20,
        prompt_cache_hit_tokens: 600,
        prompt_cache_miss_tokens: 200,
      },
    }), { status: 200 }))

    const result = await callWithTimers(baseRequest)

    expect(result.usage).toEqual({
      prompt: 800,
      completion: 20,
      cachedTokens: 600,
      cached_tokens: 600,
      cacheHitTokens: 600,
      cacheMissTokens: 200,
    })
    expect(mockLogSystem).toHaveBeenCalledWith('llm.usage', expect.objectContaining({
      cachedTokens: 600,
      promptCacheHitTokens: 600,
      promptCacheMissTokens: 200,
      cacheHitRate: 0.75,
    }))
  })

  it('只有 hit 字段时自动推导 miss，无缓存字段时保持旧 usage 结构', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { content: 'a' } }],
        usage: { prompt_tokens: 500, completion_tokens: 5, prompt_cache_hit_tokens: 400 },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { content: 'b' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }), { status: 200 }))

    const derived = await callWithTimers(baseRequest)
    expect(derived.usage?.cacheMissTokens).toBe(100)

    mockLogSystem.mockClear()
    const legacy = await callWithTimers(baseRequest)
    expect(legacy.usage).toEqual({ prompt: 10, completion: 5 })
    expect(mockLogSystem).not.toHaveBeenCalled()
  })
})
