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

/**
 * AI 管道入口：上下文构建 → 系统提示词 → 模型调用 → 工具调用 → 保存上下文。
 *
 * 使用 Memory Manager 构建上下文（用户画像 + 摘要 + 最近消息 + 相关记忆）
 */
export async function processAIMessage(
  userId: number,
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

  let response = await callLLM({
    messages,
    config: llmConfig,
    tools: [...PROMPT_TOOLS, ...SCHOOL_TOOLS],
  })

  // 8. 附加提示词元数据
  response.promptMeta = {
    systemPrompt: globalConfig.systemPrompt || '',
    personalPrompt: config.customSystemPrompt || null,
    context: memoryContext.recentMessages.map(m => ({ role: m.role, content: m.content })),
  }

  // 9. 处理工具调用
  // 9.0 文本工具调用恢复：部分模型（如 dots3-note-prev）不返回原生 tool_calls，
  // 而是把调用以 <dots_function_call> 文本块输出在 content 中。
  // 从 content 恢复出 toolCalls 后走下方原生的工具调用路径，防止调用文本泄露给用户。
  if (!response.error && !(response.toolCalls && response.toolCalls.length > 0) && response.content) {
    const recovery = extractTextToolCalls(response.content)
    if (recovery.toolCalls.length > 0) {
      response.content = recovery.cleanedContent
      response.toolCalls = recovery.toolCalls.map(tc => ({
        id: tc.id,
        type: 'function' as const,
        function: {
          name: tc.name,
          arguments: JSON.stringify(tc.arguments),
        },
      }))
    } else if (recovery.cleanedContent !== response.content) {
      // 只有解析失败的调用块：剥不掉执行，但绝不能把原始调用文本发给用户
      response.content = recovery.cleanedContent
    }
  }

  if (!response.error && response.toolCalls && response.toolCalls.length > 0) {
    const toolCall = response.toolCalls[0] // 取第一个工具调用
    let args: Record<string, unknown> = {}
    try {
      args = JSON.parse(toolCall.function.arguments)
    } catch { /* 忽略解析错误 */ }

    // 特殊处理 reply_in_parts 工具：不执行工具，直接返回 first_response
    if (toolCall.function.name === 'reply_in_parts') {
      const firstResponse = args.first_response as string
      if (firstResponse) {
        response.toolResult = {
          tool: 'reply_in_parts',
          success: true,
          message: firstResponse,
        }
        // 标记这是一个分段回复，first_response 在 toolResult.message 中
        response._isSplitReply = true
        response._firstResponse = firstResponse
      }
    } else {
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

      response.toolResult = {
        tool: toolCall.function.name,
        ...toolResult,
      }

      // 将工具调用结果发送回 LLM 获取最终回复
      const toolMessages: ChatMessage[] = [
        ...messages,
        {
          role: 'assistant',
          content: response.content || '',
          tool_calls: response.toolCalls,
        },
        {
          role: 'tool',
          content: toolResult.message,
          tool_call_id: toolCall.id,
        },
      ]

      const finalResponse = await callLLM({
        messages: toolMessages,
        config: llmConfig,
      })

      if (!finalResponse.error && finalResponse.content) {
        response.content = finalResponse.content
        if (finalResponse.usage) {
          response.usage = {
            prompt: (response.usage?.prompt || 0) + finalResponse.usage.prompt,
            completion: (response.usage?.completion || 0) + finalResponse.usage.completion,
          }
        }
      } else {
        // 如果最终回复失败，直接用工具结果
        response.content = toolResult.message
      }
    }
  }

  // 9.9 兜底剥离：防止二次生成的最终回复中又混入文本调用块泄露给用户
  if (!response.error && response.content) {
    const finalContent = extractTextToolCalls(response.content)
    if (finalContent.cleanedContent !== response.content) {
      response.content = finalContent.cleanedContent
      // 剥离后正文为空时回退工具结果（宁可不回复也不能发调用文本）
      if (!response.content && response.toolResult) {
        response.content = response.toolResult.message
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
export function clearUserAIContext(userId: number): void {
  memoryManager.clearAll(String(userId))
}

/**
 * 仅清除对话记忆（保留画像和长期记忆）
 */
export function clearUserConversation(userId: number): void {
  memoryManager.clearConversation(String(userId))
}

/**
 * 获取 AI 上下文统计
 */
export function getAIContextStats() {
  return memoryManager.getStats?.() || { totalMessages: 0, userCount: 0, cachedUsers: 0 }
}
