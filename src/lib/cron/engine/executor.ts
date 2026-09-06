/**
 * 定时任务引擎 - 执行器（新架构）
 *
 * 负责执行 TaskExecution：构建 AI 上下文 → 调用 AI → 发送结果给用户。
 * 支持超时控制、静默标记、消息发送重试。
 *
 * 重试边界（P9 修复）：
 * - LLM 调用重试已收口在 callLLM 内部（首次 + 5 次指数退避），执行器不再套一层
 * - 执行器只保留消息发送层重试（SEND_MAX_RETRIES）
 * - LLM 最终失败直接抛出，本次 Execution 判为失败，由 finalize 统一收尾
 */

import type { TaskExecution, ExecutionResult } from './types'
import { configManager } from '../../config'
import { napcatWS } from '../../napcat-ws'
import { logger } from '../../logger'
import { callLLM } from '../../ai/llm-client'
import { extractTextToolCalls } from '../../ai/tool-call-recovery'
import { getUserAIConfig } from '../../db/queries/ai'
import { textToSpeech } from '../../tts'
import { readFileSync, unlinkSync } from 'fs'

// ============ 常量配置 ============

/** 默认执行超时时间（毫秒） */
const DEFAULT_TIMEOUT = 60_000

/** 消息发送级别最大重试次数 */
const SEND_MAX_RETRIES = 3

/** 重试基础等待时间（毫秒），按 attempt 递增 */
const RETRY_BASE_DELAY = 2_000

/** 静默标记 */
const SILENT_MARKER = '[SILENT]'

/** 可重试的错误关键词 */
const RETRYABLE_ERRORS = [
  'fetch failed',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'socket hang up',
  'network',
  'timeout',
]

// ============ 工具函数 ============

/**
 * 延迟函数
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 判断错误是否可重试（仅用于消息发送层）
 */
function isRetryableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return RETRYABLE_ERRORS.some(keyword =>
    message.toLowerCase().includes(keyword.toLowerCase())
  )
}

/**
 * 消息发送重试包装器
 */
async function withSendRetry<T>(
  fn: () => Promise<T>,
  maxRetries: number,
  name: string,
  context: Record<string, unknown> = {},
): Promise<T> {
  let lastError: unknown

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn()
    } catch (error) {
      lastError = error
      const errorMessage = error instanceof Error ? error.message : String(error)

      const canRetry = isRetryableError(error)

      logger.logSystem(`${name}: attempt_failed`, {
        ...context,
        attempt: attempt + 1,
        maxAttempts: maxRetries + 1,
        error: errorMessage,
        canRetry,
      })

      if (!canRetry || attempt >= maxRetries) {
        throw error
      }

      const delay = RETRY_BASE_DELAY * Math.pow(2, attempt)
      logger.logSystem(`${name}: retrying`, {
        ...context,
        attempt: attempt + 1,
        delay,
      })
      await sleep(delay)
    }
  }

  throw lastError
}

// ============ 主执行函数 ============

/**
 * 执行定时任务（新架构）
 *
 * 流程：
 * 1. 构建 AI 上下文（注入系统时间与任务元信息）
 * 2. 调用 AI（超时控制；重试由 callLLM 内部统一处理）
 * 2.5 剥离文本工具调用块（防泄露；剥离后正文为空视为静默不发送）
 * 3. 检查静默标记
 * 4. 发送结果给用户（带独立重试）
 * 5. 返回执行结果
 *
 * LLM 最终失败（含 429 限流）直接抛出 → 返回 failed 结果，
 * rateLimited 标记随结果传递给 finalize（用于失败通知文案）。
 */
export async function executeTask(exec: TaskExecution): Promise<ExecutionResult> {
  const startTime = Date.now()

  try {
    logger.logSystem('CronEngine.Executor: start', {
      executionId: exec.id,
      taskId: exec.taskId,
      taskName: exec.taskName,
    })

    // 1. 构建 AI 上下文
    const context = buildAIContext(exec)

    // 2. 调用 AI（重试在 callLLM 内部）
    const timeout = context.timeout || DEFAULT_TIMEOUT
    const response = await callAIWithTimeout(context, timeout)

    // 2.5 剥离文本工具调用块（部分模型把 tool_calls 以 <dots_function_call>
    // 文本形式输出在 content 中；cron 场景不做恢复执行，只保证垃圾文本不出站）
    const { cleanedContent, toolCalls } = extractTextToolCalls(response)

    if (cleanedContent.length === 0) {
      // 剥离后正文为空 → 视为静默：不发送消息，执行仍算成功
      logger.logSystem('CronEngine.Executor: toolcall_only_response', {
        executionId: exec.id,
        taskId: exec.taskId,
        taskName: exec.taskName,
        rawLength: response.length,
        recoveredToolCalls: toolCalls.length,
      })

      const duration = Date.now() - startTime
      logger.logSystem('CronEngine.Executor: success', {
        executionId: exec.id,
        taskId: exec.taskId,
        taskName: exec.taskName,
        attempts: 1,
        duration,
        silent: true,
      })

      return {
        status: 'success',
        result: cleanedContent,
        duration,
        attempts: 1,
      }
    }

    // 3. 检查静默标记并发送结果（带独立重试）
    const silent = isSilentResponse(cleanedContent)
    await sendResultWithRetry(exec, cleanedContent, silent)

    const duration = Date.now() - startTime
    logger.logSystem('CronEngine.Executor: success', {
      executionId: exec.id,
      taskId: exec.taskId,
      taskName: exec.taskName,
      attempts: 1,
      duration,
      silent,
    })

    return {
      status: 'success',
      result: cleanedContent,
      duration,
      attempts: 1,
    }
  } catch (error) {
    const lastError = error instanceof Error ? error.message : String(error)
    const rateLimited = (error as { rateLimited?: boolean } | null)?.rateLimited === true

    const duration = Date.now() - startTime
    logger.logSystem('CronEngine.Executor: failed', {
      executionId: exec.id,
      taskId: exec.taskId,
      taskName: exec.taskName,
      attempts: 1,
      duration,
      error: lastError,
      rateLimited: rateLimited || undefined,
    })

    return {
      status: 'failed',
      error: lastError,
      duration,
      attempts: 1,
      rateLimited: rateLimited || undefined,
    }
  }
}

// ============ AI 调用 ============

/**
 * AI 上下文接口
 */
interface AIContext {
  systemPrompt: string
  userId: string
  tools?: string[]
  timeout?: number
}

/**
 * 构建 AI 上下文
 *
 * 在通用定时任务指令之外注入（P8 修复）：
 * - 当前系统时间：让模型知道"现在几点"，时间计算以此为基准
 * - 任务元信息：任务名、调度类型、计划执行时间
 */
export function buildAIContext(exec: TaskExecution): AIContext {
  const config = configManager.getConfig()
  const globalSystemPrompt = config.ai?.systemPrompt || '你是一个友好、有帮助的 AI 助手。请用中文回复。'

  const systemParts: string[] = [
    globalSystemPrompt,
    '',
    '---',
    '## 定时任务执行',
    '',
    '你正在执行一个定时任务。请根据以下提示词完成任务：',
    '',
    exec.prompt,
    '',
    '---',
    '## 执行规则',
    '',
    '1. 直接执行任务，不要询问用户确认',
    '2. 如果任务需要查询信息但结果为空，正常回复告知未找到结果',
    '3. 如果任务执行成功且无需通知用户（如例行检查无异常），在回复末尾添加 [SILENT] 标记',
    '4. 如果有重要信息需要告知用户，正常回复内容',
  ]

  // 注入系统时间与任务元信息
  const now = new Date()
  systemParts.push(
    '',
    `[系统时间: ${now.toLocaleString('zh-CN')}]`,
    `[任务: ${exec.taskName} | 类型: ${exec.scheduleType} | 计划执行: ${new Date(exec.scheduledAt).toLocaleString('zh-CN')}]`,
  )

  return {
    systemPrompt: systemParts.join('\n'),
    userId: exec.userId,
    tools: exec.tools ? JSON.parse(exec.tools) : undefined,
    timeout: DEFAULT_TIMEOUT,
  }
}

/**
 * 调用 AI（带超时控制）
 *
 * 直接调用 callLLM（重试已在 client 内统一处理）。
 * LLM 最终失败时抛出错误；429 限流时错误对象携带 rateLimited 标记。
 */
async function callAIWithTimeout(
  context: AIContext,
  timeout: number,
): Promise<string> {
  const config = configManager.getConfig()

  if (!config.ai?.enabled) {
    throw new Error('AI 未启用，请在配置中启用 AI')
  }

  const userIdNum = Number(context.userId)
  const userAiConfig = !isNaN(userIdNum) ? getUserAIConfig(userIdNum) : null

  const baseUrl = userAiConfig?.base_url || config.ai.baseUrl
  const apiKey = userAiConfig?.api_key || config.ai.apiKey
  const model = userAiConfig?.model || config.ai.model

  if (!baseUrl || !apiKey || !model) {
    throw new Error('AI 配置不完整，请检查 baseUrl、apiKey、model')
  }

  const messages = [
    { role: 'system' as const, content: context.systemPrompt },
    { role: 'user' as const, content: '请执行定时任务。' },
  ]

  const result = await withTimeout(
    callLLM({
      messages,
      config: {
        baseUrl,
        apiKey,
        model,
        maxTokens: userAiConfig?.max_tokens || config.ai.maxTokens || 2048,
        temperature: userAiConfig?.temperature || config.ai.temperature || 0.7,
      },
      tools: context.tools?.length ? context.tools as any : undefined,
    }),
    timeout,
    'AI 调用超时',
  )

  if (result.error) {
    const err = new Error(result.error)
    if (result.rateLimited) {
      (err as Error & { rateLimited?: boolean }).rateLimited = true
    }
    throw err
  }

  if (!result.content) {
    throw new Error('AI 返回空响应')
  }

  return result.content
}

/**
 * 为 Promise 添加超时控制
 */
async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  const timeoutPromise = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error(message)), timeoutMs)
  })
  return Promise.race([promise, timeoutPromise])
}

// ============ 消息发送 ============

/**
 * 发送结果给用户（带独立重试）
 */
async function sendResultWithRetry(
  exec: TaskExecution,
  response: string,
  silent: boolean,
): Promise<void> {
  const content = silent
    ? `✅ 定时任务「${exec.taskName}」已执行完成`
    : response

  return withSendRetry(
    () => sendToUser(exec.userId, content, exec.outputFormat),
    SEND_MAX_RETRIES,
    'CronSend',
    { executionId: exec.id, taskId: exec.taskId, taskName: exec.taskName, userId: exec.userId, format: exec.outputFormat },
  )
}

/**
 * 发送消息给用户
 *
 * 通过 WebSocket 发送私聊消息。
 * 支持纯文本和语音两种输出格式。
 */
async function sendToUser(
  userId: string,
  content: string,
  outputFormat: 'text' | 'voice' = 'text',
): Promise<void> {
  // 语音输出：先 TTS 转语音
  if (outputFormat === 'voice') {
    const ttsResult = await textToSpeech(content)
    if (ttsResult.success && ttsResult.audioPath) {
      try {
        const audioBuffer = readFileSync(ttsResult.audioPath)
        const base64Audio = audioBuffer.toString('base64')
        const config = configManager.getConfig()
        const format = config.tts?.format || 'wav'
        const mimeType = format === 'mp3' ? 'audio/mpeg' : `audio/${format}`

        const result = await napcatWS.sendAction('send_private_msg', {
          user_id: Number(userId),
          message: [
            {
              type: 'record',
              data: { file: `data:${mimeType};base64,${base64Audio}` },
            },
          ],
        })

        if (result.status !== 'ok') {
          throw new Error(`发送语音消息失败: ${result.message}`)
        }
        return
      } catch (err) {
        logger.logSystem('CronEngine.Executor: voice_fallback', {
          userId,
          error: err instanceof Error ? err.message : String(err),
        })
        // TTS 或发送失败时回退到文本
      } finally {
        try { unlinkSync(ttsResult.audioPath) } catch { /* ignore */ }
      }
    }
  }

  // 默认：文本输出
  const result = await napcatWS.sendAction('send_private_msg', {
    user_id: Number(userId),
    message: [
      {
        type: 'text',
        data: { text: content },
      },
    ],
  })

  if (result.status !== 'ok') {
    throw new Error(`发送消息失败: ${result.message}`)
  }
}

// ============ 工具函数 ============

/**
 * 检查静默标记
 */
function isSilentResponse(response: string): boolean {
  return response.includes(SILENT_MARKER)
}
