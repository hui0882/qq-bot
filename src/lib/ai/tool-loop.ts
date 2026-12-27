/**
 * 可复用的多步工具调用循环（AI 聊天与 cron agent 执行器共用）
 *
 * 修复：
 * - 同一轮 LLM 返回多个 toolCalls 时按顺序全部执行，不再丢弃 toolCalls[1..]
 * - 参数 JSON 解析失败直接返回明确错误给模型，不再静默回退 {}
 * - 非成功工具结果附带结构化 [tool_result] 负载，模型可识别告警/部分失败
 * - 上限提升到 6 轮；达到上限时强制无工具总结
 * - 支持外部 AbortSignal，超时真正中止底层 LLM 请求
 */

import type { ChatMessage, LLMResponse, LLMUsage, ToolCallMessage } from './types'
import { callLLM } from './llm-client'
import { extractTextToolCalls } from './tool-call-recovery'
import { logger } from '../logger'

export const MAX_TOOL_ROUNDS = 6

const FINAL_ROUND_SYSTEM_INSTRUCTION =
  '工具调用轮次已达上限，不要再发起任何工具调用。请基于以上工具执行结果，用自然语言向用户做简短总结，禁止输出任何函数调用或 XML 格式文本。'

export interface ToolLoopExecutionResult {
  success: boolean
  message: string
  status?: 'success' | 'partial' | 'warning' | 'error'
  data?: unknown
}

export interface ToolLoopOptions {
  userId: string | number
  messages: ChatMessage[]
  llmConfig: {
    baseUrl: string
    apiKey: string
    model: string
    maxTokens: number
    temperature: number
  }
  tools: NonNullable<Parameters<typeof callLLM>[0]['tools']>
  executeTool: (
    userId: string | number,
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<ToolLoopExecutionResult>
  initialResponse?: LLMResponse
  maxRounds?: number
  signal?: AbortSignal
}

export interface ToolLoopResult {
  response: LLMResponse
  /** 累积到最后一轮工具结果为止的消息（用于空内容总结调用） */
  messages: ChatMessage[]
  usage?: LLMUsage
  toolExecCount: number
  lastToolResult?: { tool: string; success: boolean; message: string; status?: string }
  rounds: number
  isSplitReply: boolean
  firstResponse?: string
}

/** 文本工具调用恢复：部分模型以 <dots_function_call> 文本块发起调用 */
export function applyTextToolCallRecovery(res: LLMResponse): void {
  if (res.error || (res.toolCalls && res.toolCalls.length > 0) || !res.content) return
  const recovery = extractTextToolCalls(res.content)
  if (recovery.toolCalls.length > 0) {
    res.content = recovery.cleanedContent
    res.toolCalls = recovery.toolCalls.map((tc) => ({
      id: tc.id,
      type: 'function' as const,
      function: {
        name: tc.name,
        arguments: JSON.stringify(tc.arguments),
      },
    }))
  } else if (recovery.cleanedContent !== res.content) {
    res.content = recovery.cleanedContent
  }
}

/** 将非成功结果编码成模型易读的结构化尾部，不改变成功路径的纯文本兼容性 */
export function formatToolResultForModel(result: ToolLoopExecutionResult): string {
  const status = result.status || (result.success ? 'success' : 'error')
  if (result.success && status === 'success') return result.message
  return `${result.message}\n[tool_result]${JSON.stringify({
    success: false,
    status,
    message: result.message,
  })}`
}

function parseToolArguments(raw: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: '参数必须是一个 JSON 对象' }
    }
    return { ok: true, value: parsed as Record<string, unknown> }
  } catch (err) {
    return {
      ok: false,
      error: `参数 JSON 格式错误：${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

/** 合并多轮 LLM usage，按需保留并累加缓存命中观测字段 */
export function mergeLLMUsage(
  base: LLMUsage | undefined,
  next: LLMUsage | undefined,
): LLMUsage | undefined {
  if (!base) {
    if (!next) return undefined
    const copy: LLMUsage = { prompt: next.prompt, completion: next.completion }
    if (next.cachedTokens !== undefined || next.cached_tokens !== undefined) {
      const cached = next.cachedTokens ?? next.cached_tokens ?? 0
      copy.cachedTokens = cached
      copy.cached_tokens = cached
    }
    if (next.cacheHitTokens !== undefined) copy.cacheHitTokens = next.cacheHitTokens
    if (next.cacheMissTokens !== undefined) copy.cacheMissTokens = next.cacheMissTokens
    return copy
  }
  if (!next) return base

  const merged: LLMUsage = {
    prompt: base.prompt + next.prompt,
    completion: base.completion + next.completion,
  }
  if (
    base.cachedTokens !== undefined
    || base.cached_tokens !== undefined
    || next.cachedTokens !== undefined
    || next.cached_tokens !== undefined
  ) {
    const cached = (base.cachedTokens ?? base.cached_tokens ?? 0)
      + (next.cachedTokens ?? next.cached_tokens ?? 0)
    merged.cachedTokens = cached
    merged.cached_tokens = cached
  }
  if (base.cacheHitTokens !== undefined || next.cacheHitTokens !== undefined) {
    merged.cacheHitTokens = (base.cacheHitTokens ?? 0) + (next.cacheHitTokens ?? 0)
  }
  if (base.cacheMissTokens !== undefined || next.cacheMissTokens !== undefined) {
    merged.cacheMissTokens = (base.cacheMissTokens ?? 0) + (next.cacheMissTokens ?? 0)
  }
  return merged
}

export async function runToolLoop(options: ToolLoopOptions): Promise<ToolLoopResult> {
  const maxRounds = Math.max(1, options.maxRounds ?? MAX_TOOL_ROUNDS)
  let current: LLMResponse = options.initialResponse
    ?? await callLLM({
      messages: options.messages,
      config: options.llmConfig,
      tools: options.tools,
      signal: options.signal,
    })

  applyTextToolCallRecovery(current)

  let usage: LLMUsage | undefined = current.usage
    ? mergeLLMUsage(undefined, current.usage)
    : undefined
  let loopMessages: ChatMessage[] = [...options.messages]
  let toolExecCount = 0
  let rounds = 0
  let lastToolResult: ToolLoopResult['lastToolResult']
  let isSplitReply = false
  let firstResponse: string | undefined

  while (!current.error && current.toolCalls && current.toolCalls.length > 0 && rounds < maxRounds) {
    rounds++
    const calls: ToolCallMessage[] = current.toolCalls
    const assistantMessage: ChatMessage = {
      role: 'assistant',
      content: current.content || '',
      tool_calls: calls,
    }
    const toolMessages: ChatMessage[] = []

    for (const toolCall of calls) {
      const toolName = toolCall.function.name
      const toolStartTime = Date.now()
      const parsed = parseToolArguments(toolCall.function.arguments)
      const logArgs = parsed.ok ? parsed.value : { _invalidJson: toolCall.function.arguments }

      logger.logTool({
        action: 'tool_call_start',
        userId: options.userId,
        tool: toolName,
        args: logArgs,
        toolCallId: toolCall.id,
      })

      let result: ToolLoopExecutionResult
      if (options.signal?.aborted) {
        result = {
          success: false,
          status: 'error',
          message: '执行已超时/中止，未执行该工具调用',
        }
      } else if (!parsed.ok) {
        result = {
          success: false,
          status: 'error',
          message: `工具 ${toolName} ${parsed.error}。请修正 arguments 后重新调用。`,
        }
      } else if (toolName === 'reply_in_parts') {
        const first = parsed.value.first_response
        if (typeof first === 'string' && first.trim()) {
          firstResponse = first
          isSplitReply = true
          result = { success: true, status: 'success', message: first }
        } else {
          result = {
            success: false,
            status: 'error',
            message: 'reply_in_parts 缺少必填字段 first_response',
          }
        }
      } else {
        try {
          result = await options.executeTool(options.userId, toolName, parsed.value)
        } catch (err) {
          result = {
            success: false,
            status: 'error',
            message: `工具 ${toolName} 执行异常：${err instanceof Error ? err.message : String(err)}`,
          }
        }
      }

      const normalized: ToolLoopExecutionResult = {
        ...result,
        status: result.status ?? (result.success ? 'success' : 'error'),
      }

      logger.logTool({
        action: 'tool_call_end',
        userId: options.userId,
        tool: toolName,
        args: logArgs,
        toolCallId: toolCall.id,
        success: normalized.success,
        resultMessage: normalized.message,
        duration: Date.now() - toolStartTime,
      })

      toolExecCount++
      lastToolResult = {
        tool: toolName,
        success: normalized.success,
        message: normalized.message,
        status: normalized.status,
      }
      current.toolResult = lastToolResult

      toolMessages.push({
        role: 'tool',
        content: formatToolResultForModel(normalized),
        tool_call_id: toolCall.id,
      })
    }

    loopMessages = [...loopMessages, assistantMessage, ...toolMessages]

    // reply_in_parts 保留旧语义：拿到 first_response 后短路，最终正文取当前 response.content
    if (isSplitReply) break

    const reachedCap = rounds >= maxRounds
    const nextMessages: ChatMessage[] = reachedCap
      ? [...loopMessages, { role: 'system', content: FINAL_ROUND_SYSTEM_INSTRUCTION }]
      : loopMessages

    current = await callLLM({
      messages: nextMessages,
      config: options.llmConfig,
      tools: reachedCap ? undefined : options.tools,
      signal: options.signal,
    })
    usage = mergeLLMUsage(usage, current.usage)
    applyTextToolCallRecovery(current)
  }

  return {
    response: { ...current, usage: usage ?? current.usage },
    messages: loopMessages,
    usage,
    toolExecCount,
    lastToolResult,
    rounds,
    isSplitReply,
    firstResponse,
  }
}
