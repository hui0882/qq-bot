/**
 * 定时任务引擎 - 执行后收尾流程（finalize）
 *
 * 引擎每条 Execution 结束（成功或失败）后统一执行的收尾：
 * 1. markSuccess / markFailed 写 task_executions 终态
 * 2. 同步回 cron_tasks：last_run_at / last_run_status / last_run_error / run_count+1
 * 3. 从 DB 重读任务行；任务已删除 → 只保留 1~2 的结果，跳过后续
 * 4. 计算下一条 Execution（scheduleNextExecution），并把 next_run_at 同步回 cron_tasks
 * 5. 终态判定：oneTime 成功 → completed；oneTime 失败 → expired；interval 无下一条（endTime）→ expired
 * 6. 失败主动告知：给属主发友好消息（429 → 使用人数较多文案），日志 cron.failure_notify，
 *    cron.execution_failed 带 notified 字段
 *
 * 手动"立即执行"（opts.manualRun）只做 1~3：不改任务状态、不改调度、不推送。
 */

import type { Task, TaskExecution, ExecutionResult } from './types'
import { markSuccess, markFailed, scheduleNextExecution, getExecution } from './processor'
import { updateTask, updateTaskRunResult, incrementRunCount } from '../store'
import { rowToEngineTask } from './row-to-task'
import { db } from '../../db'
import { logger } from '../../logger'
import { configManager } from '../../config'
import { sendText } from '../../channel/sender'
import { resolveEffectiveChannel } from '../../channel/policy'

/** 收尾选项 */
export interface FinalizeOptions {
  /**
   * 手动立即执行（run 路由传入）：
   * 仅同步 last_run_* 与 run_count，不改任务状态、不改调度、不推送失败通知
   */
  manualRun?: boolean
}

/**
 * 执行后收尾
 *
 * @param task       - 任务定义（调用方提供的缓存；收尾内部以 DB 重读的最新定义为准）
 * @param exec       - 已执行完的执行记录
 * @param result     - 执行结果
 * @param maxRetries - 下一条 Execution 的最大重试次数
 * @param opts       - 收尾选项（manualRun 语义见上）
 */
export async function finalizeExecution(
  task: Task,
  exec: TaskExecution,
  result: ExecutionResult,
  maxRetries: number = 2,
  opts: FinalizeOptions = {},
): Promise<void> {
  const isFailed = result.status !== 'success'

  // 1. 写执行记录终态（仅 running 记录可写；changes=0 说明终态已被其他实例改写，保留原状）
  const terminalWritten = !isFailed
    ? markSuccess(exec.id, result.result || '', result.duration)
    : markFailed(exec.id, result.error || '未知错误', result.attempts)

  if (!terminalWritten) {
    logger.logSystem('cron.finalize_status_conflict', {
      executionId: exec.id,
      taskId: exec.taskId,
      taskName: exec.taskName,
      expected: 'running',
      outcome: isFailed ? 'failed' : 'success',
    })
  }

  // 2. 同步回 cron_tasks：last_run_* + run_count+1
  updateTaskRunResult(exec.taskId, result.status, result.error)
  incrementRunCount(exec.taskId)

  // 3. 从 DB 重读任务行；任务已删除 → 只保留执行记录，跳过后续
  const row = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(exec.taskId) as
    | Parameters<typeof rowToEngineTask>[0]
    | undefined

  if (!row) {
    logger.logSystem(isFailed ? 'cron.execution_failed' : 'cron.execution_success', {
      executionId: exec.id,
      taskId: exec.taskId,
      taskName: exec.taskName,
      duration: result.duration,
      attempts: result.attempts,
      error: isFailed ? result.error : undefined,
      notified: false,
      taskDeleted: true,
    })
    return
  }

  const latest = rowToEngineTask(row)

  // 4. 计算下一条 Execution 并把 next_run_at 同步回 cron_tasks（手动执行跳过）
  let hasNewNext = false
  if (!opts.manualRun) {
    const nextExecId = scheduleNextExecution(latest, exec, maxRetries)
    const nextRunAt = nextExecId ? (getExecution(nextExecId)?.scheduledAt ?? null) : null
    updateTask(latest.id, { nextRunAt })
    hasNewNext = nextRunAt !== null
  }

  // 5. 终态判定（手动执行跳过）
  if (!opts.manualRun) {
    const isOneTime = latest.schedule.type === 'oneTime'
    if (isOneTime) {
      if (!isFailed) {
        updateTask(latest.id, { status: 'completed' })
        logger.logSystem('cron.task_completed', {
          taskId: latest.id,
          taskName: latest.name,
          userId: latest.userId,
          reason: 'one_time_success',
        })
      } else {
        updateTask(latest.id, { status: 'expired' })
        logger.logSystem('cron.task_expired', {
          taskId: latest.id,
          taskName: latest.name,
          userId: latest.userId,
          reason: 'one_time_failed',
        })
      }
    } else if (latest.schedule.type === 'interval' && !hasNewNext) {
      // interval 无下一条：到达 endTime
      updateTask(latest.id, { status: 'expired' })
      logger.logSystem('cron.task_expired', {
        taskId: latest.id,
        taskName: latest.name,
        userId: latest.userId,
        reason: 'end_time',
      })
    }
    // cron 类型无终态（持续循环）
  }

  // 6. 失败主动告知（手动执行、任务已删除、已暂停时跳过）
  let notified = false
  if (!opts.manualRun && isFailed && latest.enabled) {
    notified = await notifyTaskFailure(latest, exec, result)
  }

  // 7. 执行结果日志（失败带 notified 字段）
  logger.logSystem(isFailed ? 'cron.execution_failed' : 'cron.execution_success', {
    executionId: exec.id,
    taskId: exec.taskId,
    taskName: exec.taskName,
    userId: exec.userId,
    duration: result.duration,
    attempts: result.attempts,
    error: isFailed ? result.error : undefined,
    rateLimited: isFailed ? (result.rateLimited || undefined) : undefined,
    notified,
  })
}

/**
 * 失败主动告知
 *
 * 通过 NapCat 给任务属主发私聊消息：
 * - 429 类失败 → 「当前使用人数较多，请稍后再试」
 * - 其他失败 → 简要原因（错误截断 100 字）
 *
 * 发送成功/失败均记录 cron.failure_notify 日志。
 *
 * @returns 是否发送成功
 */
async function notifyTaskFailure(
  task: Task,
  exec: TaskExecution,
  result: ExecutionResult,
): Promise<boolean> {
  const reason = result.rateLimited
    ? '当前使用人数较多，请稍后再试'
    : truncate(result.error || '未知错误', 100)
  const text = `当前定时任务「${task.name}」执行失败：${reason}`

  const logBase = {
    taskId: task.id,
    taskName: task.name,
    userId: task.userId,
    executionId: exec.id,
    rateLimited: result.rateLimited || undefined,
  }

  try {
    const channel = resolveEffectiveChannel(configManager.getConfig())
    const result = await sendText(channel, { scene: 'private', userId: task.userId }, text)
    const ok = result.ok
    logger.logSystem('cron.failure_notify', {
      ...logBase,
      channel,
      success: ok,
      error: ok ? undefined : result.message,
    })
    return ok
  } catch (err) {
    logger.logSystem('cron.failure_notify', {
      ...logBase,
      success: false,
      error: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

/** 截断字符串，超长时以「...」结尾 */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}...`
}
