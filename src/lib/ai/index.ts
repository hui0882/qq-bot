// src/lib/ai/index.ts
import type { AIConfig } from '@/types/napcat'
import type { ChatMessage, LLMResponse } from './types'
import { callLLM } from './llm-client'
import { getUserAIConfig } from '@/lib/db/queries/ai'
import { buildSystemPrompt } from './prompt'
import { PROMPT_TOOLS, executeToolCall } from './tools'
import { extractTextToolCalls } from './tool-call-recovery'
import { runToolLoop } from './tool-loop'
import { CRON_SYSTEM_PROMPT } from '@/lib/cron/tools'
import { SCHOOL_TOOLS } from '@/lib/school/tools'
import { logger } from '@/lib/logger'
import { memoryManager } from '@/lib/memory'

export type { LLMResponse }

/** 空 content 兜底总结调用（无工具）的 system 指令 */
const SUMMARY_SYSTEM_INSTRUCTION =
  '请用一两句话向用户总结刚才的工具执行结果，不要输出任何函数调用或 XML 格式文本。'

/** 总结调用仍失败/为空时的简短兜底文案（按最后一条工具结果成败区分） */
const TOOL_SUCCESS_FALLBACK = '操作已完成。'
const TOOL_FAILURE_FALLBACK = '操作未能完成，请稍后再试。'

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
  // 抽离为可复用 runToolLoop：同一轮多个 toolCalls 顺序全执行、坏 JSON 明确报错、
  // 告警/部分失败附结构化状态；聊天与 cron agent 执行器共用同一实现。
  const loopResult = await runToolLoop({
    userId,
    messages,
    llmConfig,
    tools,
    executeTool: executeToolCall,
    initialResponse: response,
  })

  const toolExecCount = loopResult.toolExecCount
  const lastToolResult = loopResult.lastToolResult
  const loopMessages = loopResult.messages

  // 保留首轮错误字段语义：后续补轮失败时仍按最后一次工具结果给用户兜底文案
  response.content = loopResult.response.content || ''
  response.usage = loopResult.usage
  response.toolResult = lastToolResult ?? loopResult.response.toolResult ?? response.toolResult
  if (loopResult.isSplitReply) {
    response._isSplitReply = true
    response._firstResponse = loopResult.firstResponse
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
