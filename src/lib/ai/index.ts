// src/lib/ai/index.ts
import type { AIConfig } from '@/types/napcat'
import type { ChatMessage, LLMResponse } from './types'
import { callLLM } from './llm-client'
import { getUserAIConfig } from '@/lib/db/queries/ai'
import { buildSystemPrompt } from './prompt'
import { PROMPT_TOOLS, executeToolCall } from './tools'
import { extractTextToolCalls } from './tool-call-recovery'
import { CRON_SYSTEM_PROMPT } from '@/lib/cron/tools'
import { SCHOOL_TOOLS } from '@/lib/school/tools'
import { logger } from '@/lib/logger'
import { memoryManager } from '@/lib/memory'

export type { LLMResponse }

/** 多步工具调用的执行轮数上限（总计最多 3 次 executeToolCall） */
const MAX_TOOL_ROUNDS = 3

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

/**
 * AI 管道入口：上下文构建 → 系统提示词 → 模型调用 → 多步工具调用循环（带上限）→ 保存上下文。
 *
 * 使用 Memory Manager 构建上下文（用户画像 + 摘要 + 最近消息 + 相关记忆）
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

  // 3. 构建系统提示词（用户自定义 > 全局配置 > 默认值）
  const basePrompt = config.customSystemPrompt
    ? { role: 'system' as const, content: config.customSystemPrompt }
    : buildSystemPrompt(replyType, globalConfig.systemPrompt)

  // 注入当前系统时间到 system prompt（保持 [系统时间] 在最前、定时任务规则在其后）
  const systemPrompt = {
    ...basePrompt,
    content: basePrompt.content
      + `\n\n[系统时间: ${new Date().toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })}]`
      + `\n\n${CRON_SYSTEM_PROMPT}`,
  }

  // 4. 使用 Memory Manager 构建上下文
  const userIdStr = String(userId)
  const memoryContext = memoryManager.buildContext(userIdStr, userMessage, 3)

  // 5. 构建 Memory 上下文提示词
  const memoryPrompt = buildMemoryPrompt(memoryContext)

  // 6. 组装消息列表
  const messages: ChatMessage[] = [
    systemPrompt,
  ]

  // 添加 Memory 上下文（如果有的话）
  if (memoryPrompt) {
    messages.push({ role: 'system', content: memoryPrompt })
  }

  // 添加最近消息作为对话上下文
  for (const msg of memoryContext.recentMessages) {
    messages.push({ role: msg.role as 'user' | 'assistant', content: msg.content })
  }

  // 添加当前用户消息
  messages.push({ role: 'user', content: userMessage })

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
      response.usage = {
        prompt: (response.usage?.prompt || 0) + current.usage.prompt,
        completion: (response.usage?.completion || 0) + current.usage.completion,
      }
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
      response.usage = {
        prompt: (response.usage?.prompt || 0) + summaryResponse.usage.prompt,
        completion: (response.usage?.completion || 0) + summaryResponse.usage.completion,
      }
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
 * 构建 Memory 上下文提示词
 */
function buildMemoryPrompt(context: {
  userProfiles: Record<string, string>
  conversationSummary: string
  relatedMemories: string[]
}): string | null {
  const parts: string[] = []

  // 用户画像
  const profileEntries = Object.entries(context.userProfiles)
  if (profileEntries.length > 0) {
    parts.push(`【用户画像】\n${profileEntries.map(([k, v]) => `- ${k}: ${v}`).join('\n')}`)
  }

  // 对话摘要
  if (context.conversationSummary) {
    parts.push(`【近期摘要】\n${context.conversationSummary}`)
  }

  // 相关记忆
  if (context.relatedMemories.length > 0) {
    parts.push(`【相关记忆】\n${context.relatedMemories.map(m => `- ${m}`).join('\n')}`)
  }

  if (parts.length === 0) return null

  return `以下是关于当前用户的背景信息，请在回复时参考：\n\n${parts.join('\n\n')}`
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
