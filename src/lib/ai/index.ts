// src/lib/ai/index.ts
import type { AIConfig } from '@/types/napcat'
import type { ChatMessage, LLMResponse, LLMUsage } from './types'
import { callLLM } from './llm-client'
import { getUserAIConfig } from '@/lib/db/queries/ai'
import {
  buildCurrentUserTurn,
  buildSystemPrompt,
  CURRENT_TIME_SYSTEM_RULE,
  MEMORY_SYSTEM_GUIDE,
} from './prompt'
import { PROMPT_TOOLS, executeToolCall } from './tools'
import { extractTextToolCalls } from './tool-call-recovery'
import { CRON_SYSTEM_PROMPT } from '@/lib/cron/tools'
import { SCHOOL_TOOLS } from '@/lib/school/tools'
import { logger } from '@/lib/logger'
import { memoryManager } from '@/lib/memory'

export type { LLMResponse }

/** 多步工具调用的执行轮数上限（总计最多 3 次 executeToolCall） */
const MAX_TOOL_ROUNDS = 3

/**
 * 在不修改 cron 模块边界的前提下，将旧定时任务说明中的动态时间描述
 * 归一化为静态约定，确保首条 system 不含 `[系统时间: ...]` 字样且跨轮字节恒定。
 */
const STABLE_CRON_SYSTEM_PROMPT = CRON_SYSTEM_PROMPT.replace(
  /^.*\[系统时间:[^\n]*\n?/gm,
  '- 当前时间统一由最新一条 user 消息头部提供，系统提示词不包含动态时间。\n',
)

/** 达到轮数上限后，最后一次生成（不绑定 tools）附带的最小 system 约束 */
const FINAL_ROUND_SYSTEM_INSTRUCTION =
  '工具调用轮次已达上限，不要再发起任何工具调用。请基于以上工具执行结果，用自然语言向用户做简短总结，禁止输出任何函数调用或 XML 格式文本。'

/** 空 content 兜底总结调用（无工具）的 system 指令 */
const SUMMARY_SYSTEM_INSTRUCTION =
  '请用一两句话向用户总结刚才的工具执行结果，不要输出任何函数调用或 XML 格式文本。'

/** 总结调用仍失败/为空时的简短兜底文案（按最后一条工具结果成败区分），绝不回显工具结果原文 */
const TOOL_SUCCESS_FALLBACK = '操作已完成。'
const TOOL_FAILURE_FALLBACK = '操作未能完成，请稍后再试。'

/**
 * 文本工具调用恢复：部分模型（如 dots3-note-prev）不返回原生 tool_calls，
 * 而是把调用以 <dots_function_call> 文本块输出在 content 中。
 * 从 content 恢复出 toolCalls 后走原生工具调用路径，防止调用文本泄露给用户；
 * 解析失败的调用块同样从 content 剥离（宁可不执行也不能泄露）。
 * 多步工具循环中的每一轮 LLM 响应都需执行该恢复。
 */
function applyTextToolCallRecovery(res: LLMResponse): void {
  if (res.error || (res.toolCalls && res.toolCalls.length > 0) || !res.content) {
    return
  }
  const recovery = extractTextToolCalls(res.content)
  if (recovery.toolCalls.length > 0) {
    res.content = recovery.cleanedContent
    res.toolCalls = recovery.toolCalls.map(tc => ({
      id: tc.id,
      type: 'function' as const,
      function: {
        name: tc.name,
        arguments: JSON.stringify(tc.arguments),
      },
    }))
  } else if (recovery.cleanedContent !== res.content) {
    // 只有解析失败的调用块：剥不掉执行，但绝不能把原始调用文本发给用户
    res.content = recovery.cleanedContent
  }
}

/** 多轮工具调用 usage 合并（可选缓存字段仅在存在时累计，保持旧响应结构兼容） */
function mergeLLMUsage(base: LLMUsage | undefined, next: LLMUsage | undefined): LLMUsage | undefined {
  if (!base) return next
  if (!next) return base
  const merged: LLMUsage = {
    prompt: base.prompt + next.prompt,
    completion: base.completion + next.completion,
  }
  if (base.cachedTokens !== undefined || next.cachedTokens !== undefined) {
    const cached = (base.cachedTokens || 0) + (next.cachedTokens || 0)
    merged.cachedTokens = cached
    merged.cached_tokens = cached
  }
  if (base.cacheHitTokens !== undefined || next.cacheHitTokens !== undefined) {
    merged.cacheHitTokens = (base.cacheHitTokens || 0) + (next.cacheHitTokens || 0)
  }
  if (base.cacheMissTokens !== undefined || next.cacheMissTokens !== undefined) {
    merged.cacheMissTokens = (base.cacheMissTokens || 0) + (next.cacheMissTokens || 0)
  }
  return merged
}

/**
 * AI 管道入口：静态系统前缀组装 → 上下文构建 → 模型调用 → 多步工具调用循环 → 保存上下文。
 *
 * Prompt Cache 约定：
 * - 首条 system 仅包含静态规则、低频变化的稳定用户背景与核心记忆索引（位于末尾）
 * - 当前时间只附在最新 user 消息头部，绝不进入 system
 * - 动态相关记忆不再按当前消息注入 system，而由记忆工具结果进入对话尾部
 */
export async function processAIMessage(
  userId: string | number,
  userMessage: string,
  replyType: 'text' | 'voice',
  globalConfig: AIConfig,
): Promise<LLMResponse> {
  // 1. 获取用户自定义 AI 配置
  const userAiConfig = getUserAIConfig(userId)

  // 2. 合并配置（优先级回退）
  const config = userAiConfig ? {
    baseUrl: userAiConfig.base_url || globalConfig.baseUrl,
    apiKey: userAiConfig.api_key || globalConfig.apiKey,
    model: userAiConfig.model || globalConfig.model,
    maxTokens: userAiConfig.max_tokens || globalConfig.maxTokens,
    temperature: userAiConfig.temperature || globalConfig.temperature,
    maxContextRounds: userAiConfig.max_context_rounds || globalConfig.maxContextRounds,
    customSystemPrompt: userAiConfig.custom_system_prompt,
  } : {
    ...globalConfig,
    customSystemPrompt: null,
  }

  // 3. 构建静态基础提示词（用户自定义 > 全局配置 > 默认值）
  const basePrompt = config.customSystemPrompt
    ? { role: 'system' as const, content: config.customSystemPrompt }
    : buildSystemPrompt(replyType, globalConfig.systemPrompt)

  // 4. 使用 Memory Manager 构建上下文：首次进入时初始化 Markdown 记忆并迁移旧 SQLite
  const userIdStr = String(userId)
  try {
    await Promise.resolve(memoryManager.ensureMarkdownMemory?.(userIdStr))
  } catch (err) {
    logger.logSystem('memory.markdown_init_failed', {
      userId: userIdStr,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  const configuredRounds = Number(config.maxContextRounds)
  const maxContextRounds = Number.isFinite(configuredRounds) && configuredRounds > 0
    ? Math.min(100, Math.floor(configuredRounds))
    : 10
  // 不把当前消息传给旧 relatedMemories 搜索，避免每轮动态内容进入 system 破坏缓存
  const memoryContext = memoryManager.buildContext(userIdStr, undefined, maxContextRounds)
  const coreMemoryIndex = memoryContext.coreMemoryIndex?.trim() || '（暂无核心记忆）'

  // 5. 组装静态首条 system：静态规则 + 低频变化背景 + 末尾冻结的核心记忆索引
  const stableMemoryBlock = buildStableMemoryBlock(memoryContext, coreMemoryIndex)
  const systemPrompt: ChatMessage = {
    role: 'system',
    content: [
      basePrompt.content,
      STABLE_CRON_SYSTEM_PROMPT,
      CURRENT_TIME_SYSTEM_RULE,
      MEMORY_SYSTEM_GUIDE,
      stableMemoryBlock,
    ].filter(Boolean).join('\n\n'),
  }

  // 6. 组装消息列表：原样附历史，仅最新 user 消息带当前时间
  const messages: ChatMessage[] = [systemPrompt]
  for (const msg of memoryContext.recentMessages) {
    messages.push({ role: msg.role as 'user' | 'assistant', content: msg.content })
  }
  messages.push({ role: 'user', content: buildCurrentUserTurn(userMessage) })

  // 7. 调用 LLM（带工具定义）
  const llmConfig = {
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: config.model,
    maxTokens: config.maxTokens,
    temperature: config.temperature,
  }
  const tools = [...PROMPT_TOOLS, ...SCHOOL_TOOLS]

  const response = await callLLM({
    messages,
    config: llmConfig,
    tools,
  })

  // 8. 附加提示词元数据
  response.promptMeta = {
    systemPrompt: globalConfig.systemPrompt || '',
    personalPrompt: config.customSystemPrompt || null,
    context: memoryContext.recentMessages.map(m => ({ role: m.role, content: m.content })),
  }

  // 9. 处理工具调用（多步循环）
  // 9.0 首轮文本工具调用恢复，随后进入循环：
  // 工具结果回传 LLM 时绑定与第一轮相同的工具定义，模型可继续发起调用
  // （原生 toolCalls 或经文本恢复的均可），循环直到响应为不含工具调用的
  // 正常文本，或达到 MAX_TOOL_ROUNDS 上限。
  applyTextToolCallRecovery(response)

  // 循环状态：loopMessages 逐轮累积 assistant(tool_calls) + tool(result)；
  // current 为当前轮的 LLM 响应（首轮与 response 为同一对象，之后每轮更新）
  let loopMessages: ChatMessage[] = messages
  let current: LLMResponse = response
  let toolExecCount = 0
  let lastToolResult: { tool: string; success: boolean; message: string } | null = null

  while (
    !current.error
    && current.toolCalls && current.toolCalls.length > 0
    && toolExecCount < MAX_TOOL_ROUNDS
  ) {
    const toolCall = current.toolCalls[0] // 每轮取第一个工具调用执行

    // 特殊处理 reply_in_parts 工具：不执行工具，直接返回 first_response（短路退出循环）
    if (toolCall.function.name === 'reply_in_parts') {
      let args: Record<string, unknown> = {}
      try {
        args = JSON.parse(toolCall.function.arguments)
      } catch { /* 忽略解析错误 */ }
      const firstResponse = args.first_response as string
      if (firstResponse) {
        current.toolResult = {
          tool: 'reply_in_parts',
          success: true,
          message: firstResponse,
        }
        // 标记这是一个分段回复，first_response 在 toolResult.message 中
        current._isSplitReply = true
        current._firstResponse = firstResponse
      }
      break
    }

    let args: Record<string, unknown> = {}
    try {
      args = JSON.parse(toolCall.function.arguments)
    } catch { /* 忽略解析错误 */ }

    // 记录工具调用开始日志
    const toolStartTime = Date.now()
    logger.logTool({
      action: 'tool_call_start',
      userId,
      tool: toolCall.function.name,
      args,
      toolCallId: toolCall.id,
    })

    const toolResult = await executeToolCall(userId, toolCall.function.name, args)
    const toolDuration = Date.now() - toolStartTime

    // 记录工具调用完成日志
    logger.logTool({
      action: 'tool_call_end',
      userId,
      tool: toolCall.function.name,
      args,
      toolCallId: toolCall.id,
      success: toolResult.success,
      resultMessage: toolResult.message,
      duration: toolDuration,
    })

    toolExecCount++
    lastToolResult = {
      tool: toolCall.function.name,
      ...toolResult,
    }
    current.toolResult = lastToolResult

    // OpenAI 格式：assistant(tool_calls) + 每个调用 id 一条 tool 结果消息。
    // 本轮只执行第一个调用（与既有行为一致）；同轮其余调用如实标注未执行，
    // 保证 tool_calls 与 tool 消息一一配对。
    loopMessages = [
      ...loopMessages,
      {
        role: 'assistant',
        content: current.content || '',
        tool_calls: current.toolCalls,
      },
      ...current.toolCalls.map((tc): ChatMessage => ({
        role: 'tool',
        content: tc.id === toolCall.id
          ? toolResult.message
          : '该调用本轮未执行，如需执行请在下一轮重新发起。',
        tool_call_id: tc.id,
      })),
    ]

    // 工具结果回传 LLM：绑定与第一轮相同的工具定义，模型可继续发起调用；
    // 达到轮数上限后的最后一次生成不绑定 tools，并以 system 指令约束只输出自然语言总结。
    const reachedCap = toolExecCount >= MAX_TOOL_ROUNDS
    const nextMessages: ChatMessage[] = reachedCap
      ? [...loopMessages, { role: 'system' as const, content: FINAL_ROUND_SYSTEM_INSTRUCTION }]
      : loopMessages

    current = await callLLM({
      messages: nextMessages,
      config: llmConfig,
      tools: reachedCap ? undefined : tools,
    })

    // usage 按轮累计
    if (current.usage) {
      response.usage = mergeLLMUsage(response.usage, current.usage)
    }

    // 每轮响应同样做文本调用恢复（dots 模型可能在任何一轮以文本形式发起调用）
    applyTextToolCallRecovery(current)
  }

  // 回写最终结果（循环后 current 可能已是新一轮的响应对象；
  // 最后一次执行的工具结果用 lastToolResult 显式跟踪，避免被最终纯文本轮覆盖丢失）
  response.content = current.content || ''
  response.toolResult = lastToolResult ?? current.toolResult ?? response.toolResult
  if (current._isSplitReply) {
    response._isSplitReply = true
    response._firstResponse = current._firstResponse
  }

  // 9.5 空 content 兜底：不再回显工具结果原文，改为一次无工具的自然语言总结调用
  if (!response.error && toolExecCount > 0 && !response.content.trim()) {
    const summaryResponse = await callLLM({
      messages: [...loopMessages, { role: 'system' as const, content: SUMMARY_SYSTEM_INSTRUCTION }],
      config: llmConfig,
    })

    if (summaryResponse.usage) {
      response.usage = mergeLLMUsage(response.usage, summaryResponse.usage)
    }

    if (!summaryResponse.error && summaryResponse.content) {
      // 总结内容同样防泄露：剥离可能的调用块后再采用
      const cleanedSummary = extractTextToolCalls(summaryResponse.content).cleanedContent
      if (cleanedSummary.trim()) {
        response.content = cleanedSummary
      }
    }

    // 总结仍失败/仍为空：按最后一条工具结果成败给一句简短文案，绝不回显工具结果原文
    if (!response.content.trim()) {
      response.content = lastToolResult?.success ? TOOL_SUCCESS_FALLBACK : TOOL_FAILURE_FALLBACK
    }
  }

  // 9.9 兜底剥离：防止最终回复中又混入文本调用块泄露给用户
  if (!response.error && response.content) {
    const finalContent = extractTextToolCalls(response.content)
    if (finalContent.cleanedContent !== response.content) {
      response.content = finalContent.cleanedContent
      // 剥离后正文为空：绝不回显工具结果原文，用一句简短兜底文案
      if (!response.content && response.toolResult) {
        response.content = response.toolResult.success ? TOOL_SUCCESS_FALLBACK : TOOL_FAILURE_FALLBACK
      }
    }
  }

  // 10. 保存对话到 Memory（主流程同步保存，不等待 Worker）
  if (!response.error && response.content) {
    memoryManager.saveConversation(userIdStr, userMessage, response.content)
  }

  return response
}

/**
 * AI 最终失败时的用户友好文案（spec 5.5）
 *
 * rateLimited（429 重试耗尽）→ 限流提示；其他最终错误 → 服务暂不可用提示。
 * 纯函数便于单测（TC-CHAT-001/002）；原始错误仅记日志，不透出给用户。
 */
export function friendlyAIErrorMessage(response: { error?: string; rateLimited?: boolean }): string {
  if (response.rateLimited) {
    return '当前使用人数较多，请稍后再试'
  }
  return 'AI 服务暂时不可用，请稍后再试'
}

/**
 * 构建稳定记忆背景块。注意：核心记忆索引必须位于首条 system 最末尾，
 * 且不包含按当前消息动态召回的 relatedMemories。
 */
function buildStableMemoryBlock(
  context: {
    userProfiles: Record<string, string>
    conversationSummary: string
    coreMemoryIndex?: string
  },
  coreMemoryIndex: string,
): string {
  const parts: string[] = ['以下是关于当前用户的稳定背景信息，仅在相关时参考：']

  const profileEntries = Object.entries(context.userProfiles)
  if (profileEntries.length > 0) {
    parts.push(`【用户画像】\n${profileEntries.map(([k, v]) => `- ${k}: ${v}`).join('\n')}`)
  }

  if (context.conversationSummary) {
    parts.push(`【近期摘要】\n${context.conversationSummary}`)
  }

  parts.push(`【核心记忆索引（MEMORY.md）】\n${coreMemoryIndex}`)
  return parts.join('\n\n')
}

/**
 * 清除用户 AI 上下文（保留兼容）
 */
export function clearUserAIContext(userId: string | number): void {
  memoryManager.clearAll(String(userId))
}

/**
 * 仅清除对话记忆（保留画像和长期记忆）
 */
export function clearUserConversation(userId: string | number): void {
  memoryManager.clearConversation(String(userId))
}

/**
 * 获取 AI 上下文统计
 */
export function getAIContextStats() {
  return memoryManager.getStats?.() || { totalMessages: 0, userCount: 0, cachedUsers: 0 }
}
