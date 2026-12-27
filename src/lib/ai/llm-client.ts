// src/lib/ai/llm-client.ts
import type { LLMRequest, LLMResponse, LLMUsage } from './types'
import { logger } from '../logger'

/**
 * 调用 OpenAI 兼容 API，支持 function calling。
 *
 * 内置统一重试：首次 + 最多 5 次重试，指数退避 1s/2s/4s/8s/16s + 随机抖动。
 * - 可重试：网络错误、超时、HTTP 429、HTTP 5xx、200 但无 choices
 * - 不可重试：HTTP 400/401/403（立即返回）
 * - 每次重试记录日志事件 llm.retry（重试序号、错误、下次延迟）
 * - 重试耗尽且最后错误为 429 时，返回带 rateLimited: true 的响应
 */
export async function callLLM(request: LLMRequest): Promise<LLMResponse> {
  let last: CallOutcome = { response: { content: '' }, retryable: false }

  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    if (request.signal?.aborted) {
      return { content: '', error: '请求已中止', aborted: true }
    }

    if (attempt > 0) {
      const delay = RETRY_DELAYS[attempt - 1] + Math.floor(Math.random() * JITTER_MAX)
      logger.logSystem('llm.retry', {
        attempt,
        error: last.response.error,
        nextDelayMs: delay,
      })
      try {
        await sleep(delay, request.signal)
      } catch {
        return { content: '', error: '请求已中止', aborted: true }
      }
    }

    last = await callOnce(request)

    if (request.signal?.aborted) {
      return { ...last.response, error: '请求已中止', aborted: true }
    }
    if (!last.response.error) return last.response
    if (!last.retryable) return last.response
  }

  return last.response
}

// ============ 重试配置 ============

/** 重试退避序列（毫秒）：1s / 2s / 4s / 8s / 16s */
const RETRY_DELAYS = [1000, 2000, 4000, 8000, 16000]

/** 每次退避附加的随机抖动上限（毫秒） */
const JITTER_MAX = 500

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms))
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('请求已中止'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('请求已中止'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 单次调用结果
 *
 * response: 返回给调用方的响应（error 非空表示失败）
 * retryable: 该失败是否值得重试（false 时立即返回，不再重试）
 */
interface CallOutcome {
  response: LLMResponse
  retryable: boolean
}

function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.floor(value))
}

interface RawUsage {
  prompt_tokens?: number
  completion_tokens?: number
  prompt_cache_hit_tokens?: number
  prompt_cache_miss_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number }
}

/** 归一化 OpenAI / DeepSeek 缓存命中字段；无缓存字段时保持旧结构不增加额外键 */
function parseUsage(raw: RawUsage | undefined): LLMUsage | undefined {
  if (!raw) return undefined
  const prompt = nonNegativeInt(raw.prompt_tokens) ?? 0
  const completion = nonNegativeInt(raw.completion_tokens) ?? 0
  const openaiCached = nonNegativeInt(raw.prompt_tokens_details?.cached_tokens)
  const deepseekHit = nonNegativeInt(raw.prompt_cache_hit_tokens)
  const deepseekMiss = nonNegativeInt(raw.prompt_cache_miss_tokens)

  if (openaiCached === undefined && deepseekHit === undefined && deepseekMiss === undefined) {
    return { prompt, completion }
  }

  const cached = openaiCached ?? deepseekHit ?? 0
  const hit = deepseekHit ?? openaiCached ?? 0
  const miss = deepseekMiss ?? Math.max(0, prompt - hit)
  return {
    prompt,
    completion,
    cachedTokens: cached,
    cached_tokens: cached,
    cacheHitTokens: hit,
    cacheMissTokens: miss,
  }
}

// ============ 单次调用 ============

/**
 * 执行单次 LLM 调用（无重试）
 *
 * 将各类失败归一化为 CallOutcome：
 * - HTTP 400/401/403 → retryable: false（客户端参数/鉴权错误，重试无意义）
 * - HTTP 429 → retryable: true，error 为「API 限流 (429)」，耗尽时返回体带 rateLimited
 * - HTTP 5xx / 网络错误 / 超时 / 200 但无 choices → retryable: true
 */
async function callOnce(request: LLMRequest): Promise<CallOutcome> {
  const { messages, config, tools } = request
  const { baseUrl, apiKey, model, maxTokens, temperature } = config

  // 构建请求 URL
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`

  // 构建请求体
  const body: Record<string, unknown> = {
    model,
    messages: messages.map(m => {
      const msg: Record<string, unknown> = { role: m.role, content: m.content }
      if (m.tool_calls) msg.tool_calls = m.tool_calls
      if (m.tool_call_id) msg.tool_call_id = m.tool_call_id
      return msg
    }),
    max_tokens: maxTokens,
    temperature,
  }

  // 如果有工具定义，添加到请求体
  if (tools && tools.length > 0) {
    body.tools = tools
  }

  const timeoutSignal = AbortSignal.timeout(60000)
  const fetchSignal = request.signal
    ? AbortSignal.any([request.signal, timeoutSignal])
    : timeoutSignal

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: fetchSignal,
    })

    if (!response.ok) {
      const errorText = await response.text()

      // 不可重试：客户端参数 / 鉴权类错误
      if (response.status === 400 || response.status === 401 || response.status === 403) {
        return {
          response: { content: '', error: `API 错误 (${response.status}): ${errorText}` },
          retryable: false,
        }
      }

      // 限流：单独给出友好错误并携带 rateLimited 标记
      if (response.status === 429) {
        return {
          response: { content: '', error: 'API 限流 (429)', rateLimited: true },
          retryable: true,
        }
      }

      // 其余（含 5xx）：可重试
      return {
        response: { content: '', error: `API 错误 (${response.status}): ${errorText}` },
        retryable: true,
      }
    }

    const data = await response.json() as {
      choices?: Array<{
        message?: {
          content?: string
          tool_calls?: Array<{
            id: string
            type: 'function'
            function: { name: string; arguments: string }
          }>
        }
        finish_reason?: string
      }>
      usage?: {
        prompt_tokens?: number
        completion_tokens?: number
        prompt_cache_hit_tokens?: number
        prompt_cache_miss_tokens?: number
        prompt_tokens_details?: { cached_tokens?: number }
      }
    }

    const choice = data.choices?.[0]
    if (!choice?.message) {
      return {
        response: { content: '', error: 'API 返回空响应' },
        retryable: true,
      }
    }

    const usage = parseUsage(data.usage)
    if (usage?.cachedTokens !== undefined) {
      const hit = usage.cacheHitTokens ?? usage.cachedTokens ?? 0
      const miss = usage.cacheMissTokens ?? Math.max(0, usage.prompt - hit)
      logger.logSystem('llm.usage', {
        model,
        promptTokens: usage.prompt,
        completionTokens: usage.completion,
        cachedTokens: usage.cachedTokens,
        promptCacheHitTokens: hit,
        promptCacheMissTokens: miss,
        cacheHitRate: usage.prompt > 0 ? Number((hit / usage.prompt).toFixed(4)) : 0,
      })
    }

    const result: LLMResponse = {
      content: choice.message.content || '',
      usage,
      finishReason: choice.finish_reason,
    }

    // 解析工具调用
    if (choice.message.tool_calls && choice.message.tool_calls.length > 0) {
      result.toolCalls = choice.message.tool_calls
    }

    return { response: result, retryable: false }
  } catch (err) {
    const message = err instanceof Error ? err.message : '未知错误'
    if (request.signal?.aborted) {
      return { response: { content: '', error: '请求已中止', aborted: true }, retryable: false }
    }
    if (message.includes('timeout') || message.includes('TimeoutError') || message.includes('aborted')) {
      return { response: { content: '', error: '请求超时（60s）' }, retryable: true }
    }
    return { response: { content: '', error: `请求失败: ${message}` }, retryable: true }
  }
}
