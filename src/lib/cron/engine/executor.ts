/**
 * 定时任务引擎 - 执行器（v2 双模式）
 *
 * - mode='reminder'：零 LLM，直接按持久化路由发送 prompt
 * - mode='agent'：复用 runToolLoop 真实多步工具调用，按任务声明/默认业务工具解析合法 ToolDefinition[]
 * - 路由来自任务/执行快照（channel/scene/target_id），不再硬编码 private
 * - AbortController 统一超时中止底层 LLM 请求
 * - 失败结果携带 retryable / rateLimited / channelUnavailable 供 finalize 决策
 */

import type { ToolDefinition } from '@/lib/ai/types'
import type { TaskExecution, ExecutionResult } from './types'
import { DEFAULT_TIMEZONE } from '../types'
import { configManager } from '../../config'
import { logger } from '../../logger'
import { sendText, sendVoice } from '../../channel/sender'
import { getUserAIConfig } from '../../db/queries/ai'
import { textToSpeech } from '../../tts'
import { extractTextToolCalls } from '../../ai/tool-call-recovery'
import { runToolLoop, MAX_TOOL_ROUNDS } from '../../ai/tool-loop'
import { SCHOOL_TOOLS, executeSchoolTool } from '../../school/tools'
import { formatZonedDateTime } from '../parser'
import { resolveRouteForExecution, classifyExecutionError } from './route'
import { unlinkSync } from 'fs'

const DEFAULT_TIMEOUT = 60_000
const SILENT_MARKER = '[SILENT]'

export interface AIContext {
  systemPrompt: string
  userId: string
  tools: ToolDefinition[]
  declaredTools?: string[]
  timeout?: number
  timezone: string
}

function parseDeclaredTools(snapshot?: string): string[] | undefined {
  if (!snapshot) return undefined
  try {
    const parsed = JSON.parse(snapshot)
    if (!Array.isArray(parsed)) return undefined
    const names = parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.trim())
    return names.length > 0 ? [...new Set(names)] : undefined
  } catch {
    return undefined
  }
}

/**
 * 解析 agent 模式可用的合法 ToolDefinition[]。
 * 默认业务工具（学校查课表/电费/作业等）；显式声明时取交集；
 * 递归定时任务工具一律不进入任务 Agent 可用集。
 */
export function resolveAgentTools(exec: TaskExecution): { tools: ToolDefinition[]; declaredTools?: string[] } {
  const declaredTools = parseDeclaredTools(exec.tools)
  if (!declaredTools) return { tools: [...SCHOOL_TOOLS] }

  const available = new Map(SCHOOL_TOOLS.map((t) => [t.function.name, t]))
  const allowed = SCHOOL_TOOLS.filter((t) => declaredTools.includes(t.function.name))
  const filtered = declaredTools.filter((name) => !available.has(name))
  if (filtered.length > 0) {
    logger.logSystem('CronEngine.Executor: tools_filtered', {
      executionId: exec.id,
      taskId: exec.taskId,
      requested: declaredTools,
      filtered,
      recursiveCronToolsExcluded: filtered.some((n) => /scheduled_task/.test(n)),
    })
  }
  return { tools: allowed, declaredTools }
}

/**
 * 构建 Agent 模式上下文（系统提示词 + 用户自定义提示词 + 任务元信息 + 合法工具定义）。
 */
export function buildAIContext(exec: TaskExecution): AIContext {
  const config = configManager.getConfig()
  const timezone = exec.timezone || DEFAULT_TIMEZONE
  const globalSystemPrompt = config.ai?.systemPrompt || '你是一个友好、有帮助的 AI 助手。请用中文回复。'
  let userPrompt = ''
  try {
    userPrompt = getUserAIConfig(exec.userId)?.custom_system_prompt?.trim() || ''
  } catch { /* 无用户配置时使用全局提示词 */ }

  const systemParts: string[] = [globalSystemPrompt]
  if (userPrompt) {
    systemParts.push('', '## 用户自定义提示词', userPrompt)
  }
  systemParts.push(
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
    '2. 需要查询信息时必须调用已提供的业务工具，可多步调用，直到得出最终结论',
    '3. 如果任务需要查询信息但结果为空，正常回复告知未找到结果',
    '4. 如果任务执行成功且无需通知用户（如例行检查无异常），在回复末尾添加 [SILENT] 标记',
    '5. 如果有重要信息需要告知用户，正常回复内容',
    '6. 禁止在定时任务执行过程中创建新的定时任务',
  )

  systemParts.push(
    '',
    `[系统时间: ${formatZonedDateTime(Date.now(), timezone)}] [时区: ${timezone}]`,
    `[任务: ${exec.taskName} | 类型: ${exec.scheduleType} | 模式: ${exec.mode || 'agent'} | 计划执行: ${formatZonedDateTime(exec.scheduledAt, timezone)}]`,
  )

  const { tools, declaredTools } = resolveAgentTools(exec)
  return {
    systemPrompt: systemParts.join('\n'),
    userId: exec.userId,
    tools,
    declaredTools,
    timeout: DEFAULT_TIMEOUT,
    timezone,
  }
}

export async function executeTask(exec: TaskExecution): Promise<ExecutionResult> {
  const mode = exec.mode || 'agent'
  return mode === 'reminder'
    ? executeReminderTask(exec)
    : executeAgentTask(exec)
}

async function executeReminderTask(exec: TaskExecution): Promise<ExecutionResult> {
  const startedAt = Date.now()
  const attempts = Math.max(1, (exec.attempts || 0) + 1)
  logger.logSystem('CronEngine.Executor: start', {
    executionId: exec.id,
    taskId: exec.taskId,
    taskName: exec.taskName,
    mode: 'reminder',
  })

  try {
    const silent = exec.silent === true
    const content = silent
      ? `✅ 定时任务「${exec.taskName}」已执行完成`
      : exec.prompt
    if (!content.trim()) throw new Error('提醒内容为空')

    await sendToRoute(exec, content, exec.outputFormat)
    const duration = Date.now() - startedAt
    logger.logSystem('CronEngine.Executor: success', {
      executionId: exec.id,
      taskId: exec.taskId,
      taskName: exec.taskName,
      mode: 'reminder',
      attempts,
      duration,
      silent,
    })
    return {
      status: 'success',
      result: exec.prompt,
      duration,
      attempts,
      silent,
      mode: 'reminder',
    }
  } catch (error) {
    return buildFailedResult(exec, error, startedAt, attempts, 'reminder')
  }
}

async function executeAgentTask(exec: TaskExecution): Promise<ExecutionResult> {
  const startedAt = Date.now()
  const attempts = Math.max(1, (exec.attempts || 0) + 1)
  logger.logSystem('CronEngine.Executor: start', {
    executionId: exec.id,
    taskId: exec.taskId,
    taskName: exec.taskName,
    mode: 'agent',
  })

  let timedOut = false
  const controller = new AbortController()
  const timeoutMs = DEFAULT_TIMEOUT
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  try {
    const config = configManager.getConfig()
    if (!config.ai?.enabled) {
      throw Object.assign(new Error('AI 未启用，请在配置中启用 AI'), { nonRetryable: true })
    }

    const context = buildAIContext(exec)
    const userAiConfig = getUserAIConfig(exec.userId)
    const baseUrl = userAiConfig?.base_url || config.ai.baseUrl
    const apiKey = userAiConfig?.api_key || config.ai.apiKey
    const model = userAiConfig?.model || config.ai.model
    if (!baseUrl || !apiKey || !model) {
      throw Object.assign(new Error('AI 配置不完整，请检查 baseUrl、apiKey、model'), { nonRetryable: true })
    }

    const llmConfig = {
      baseUrl,
      apiKey,
      model,
      maxTokens: userAiConfig?.max_tokens || config.ai.maxTokens || 2048,
      temperature: userAiConfig?.temperature ?? config.ai.temperature ?? 0.7,
    }
    const allowedNames = new Set(context.tools.map((t) => t.function.name))
    const abortPromise = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error('__EXECUTION_ABORTED__')), { once: true })
    })

    const loopResult = await Promise.race([
      runToolLoop({
        userId: exec.userId,
        messages: [
          { role: 'system', content: context.systemPrompt },
          { role: 'user', content: '请执行定时任务。' },
        ],
        llmConfig,
        tools: context.tools,
        maxRounds: MAX_TOOL_ROUNDS,
        signal: controller.signal,
        executeTool: async (userId, toolName, args) => {
          if (!allowedNames.has(toolName)) {
            return {
              success: false,
              status: 'error',
              message: `工具 ${toolName} 未授权用于本定时任务（禁止递归创建定时任务）`,
            }
          }
          return executeSchoolTool(userId, toolName, args)
        },
      }),
      abortPromise,
    ])

    if (controller.signal.aborted || timedOut) {
      throw new Error(`执行超时（${timeoutMs}ms）`)
    }

    const finalResponse = loopResult.response
    if (finalResponse.error) {
      const err = Object.assign(
        new Error(finalResponse.aborted ? `执行超时（${timeoutMs}ms）` : finalResponse.error),
        {
          rateLimited: finalResponse.rateLimited === true,
          aborted: finalResponse.aborted === true,
        },
      )
      throw err
    }

    const stripped = extractTextToolCalls(finalResponse.content || '').cleanedContent
    if (stripped.length === 0) {
      const duration = Date.now() - startedAt
      logger.logSystem('CronEngine.Executor: toolcall_only_response', {
        executionId: exec.id,
        taskId: exec.taskId,
        taskName: exec.taskName,
        rawLength: finalResponse.content?.length || 0,
        toolExecCount: loopResult.toolExecCount,
      })
      logger.logSystem('CronEngine.Executor: success', {
        executionId: exec.id,
        taskId: exec.taskId,
        taskName: exec.taskName,
        mode: 'agent',
        attempts,
        duration,
        silent: true,
      })
      return {
        status: 'success',
        result: '',
        duration,
        attempts,
        silent: true,
        mode: 'agent',
      }
    }

    const silent = exec.silent === true || isSilentResponse(stripped)
    const outbound = silent
      ? `✅ 定时任务「${exec.taskName}」已执行完成`
      : stripped
    await sendToRoute(exec, outbound, exec.outputFormat)

    const duration = Date.now() - startedAt
    logger.logSystem('CronEngine.Executor: success', {
      executionId: exec.id,
      taskId: exec.taskId,
      taskName: exec.taskName,
      mode: 'agent',
      attempts,
      duration,
      silent,
      toolExecCount: loopResult.toolExecCount,
    })
    return {
      status: 'success',
      result: stripped,
      duration,
      attempts,
      silent,
      mode: 'agent',
    }
  } catch (error) {
    if (controller.signal.aborted || timedOut) {
      return buildFailedResult(
        exec,
        Object.assign(new Error(`执行超时（${timeoutMs}ms）`), { timeout: true }),
        startedAt,
        attempts,
        'agent',
      )
    }
    return buildFailedResult(exec, error, startedAt, attempts, 'agent')
  } finally {
    clearTimeout(timer)
  }
}

function buildFailedResult(
  exec: TaskExecution,
  error: unknown,
  startedAt: number,
  attempts: number,
  mode: 'agent' | 'reminder',
): ExecutionResult {
  const isTimeout = (error as { timeout?: boolean } | null)?.timeout === true
  const isAborted = (error as { aborted?: boolean } | null)?.aborted === true
  const message = isTimeout || isAborted
    ? `执行超时（${DEFAULT_TIMEOUT}ms）`
    : error instanceof Error
      ? error.message
      : String(error)
  const classification = classifyExecutionError(message)
  const nonRetryable = (error as { nonRetryable?: boolean } | null)?.nonRetryable === true
  const rateLimited = (error as { rateLimited?: boolean } | null)?.rateLimited === true || classification.rateLimited
  const duration = Date.now() - startedAt

  logger.logSystem('CronEngine.Executor: failed', {
    executionId: exec.id,
    taskId: exec.taskId,
    taskName: exec.taskName,
    mode,
    attempts,
    duration,
    error: message,
    retryable: !nonRetryable && (isTimeout || classification.retryable),
    rateLimited: rateLimited || undefined,
    channelUnavailable: classification.channelUnavailable || undefined,
  })

  return {
    status: isTimeout || isAborted ? 'timeout' : 'failed',
    error: message,
    duration,
    attempts,
    rateLimited: rateLimited || undefined,
    retryable: !nonRetryable && (isTimeout || classification.retryable),
    channelUnavailable: classification.channelUnavailable || undefined,
    mode,
  }
}

async function sendToRoute(
  exec: TaskExecution,
  content: string,
  outputFormat: 'text' | 'voice' = 'text',
): Promise<void> {
  const route = resolveRouteForExecution(exec)

  if (outputFormat === 'voice') {
    try {
      const ttsResult = await textToSpeech(content)
      if (ttsResult?.success && ttsResult.audioPath) {
        try {
          const result = await sendVoice(route.channel, route.target, ttsResult.audioPath, { transcript: content })
          if (!result.ok) throw new Error(`发送语音消息失败: ${result.message}`)
          return
        } finally {
          try { unlinkSync(ttsResult.audioPath) } catch { /* ignore */ }
        }
      }
      logger.logSystem('CronEngine.Executor: voice_fallback', {
        executionId: exec.id,
        taskId: exec.taskId,
        channel: route.channel,
        error: 'TTS 未成功，回退文本发送',
      })
    } catch (err) {
      logger.logSystem('CronEngine.Executor: voice_fallback', {
        executionId: exec.id,
        taskId: exec.taskId,
        userId: exec.userId,
        channel: route.channel,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const result = await sendText(route.channel, route.target, content)
  if (!result.ok) {
    throw new Error(`发送消息失败: ${result.message || '未知原因'}`)
  }
}

function isSilentResponse(response: string): boolean {
  return response.includes(SILENT_MARKER)
}
