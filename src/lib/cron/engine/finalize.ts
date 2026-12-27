/**
 * 定时任务引擎 - 执行后收尾流程（v2）
 *
 * 1. 可重试失败：同一 Execution 原子写回 pending + 指数退避，M 次后终态失败
 * 2. 终态写回：success/failed + duration + 结构化 error
 * 3. 同步 cron_tasks：last_run_* / run_count / next_run_at
 * 4. 由 max(lastExec.scheduledAt, now) 快进下一条 Execution
 * 5. oneTime 成功 completed / 失败 expired；interval 到达 endTime expired
 * 6. 终态失败通知：与主通道同通道且通道不可用时明确跳过，不反复撞坏通道
 * 7. manualRun=true 仅同步统计，不改状态/调度/不通知
 */

import type { Task, TaskExecution, ExecutionResult, ExecutionErrorInfo } from './types'
import {
  markSuccess,
  markFailed,
  markRetryPending,
  scheduleNextExecution,
  getExecution,
} from './processor'
import { updateTask, updateTaskRunResult, incrementRunCount } from '../store'
import { rowToEngineTask } from './row-to-task'
import { resolveRouteForTask, resolveRouteForExecution, classifyExecutionError } from './route'
import { db } from '../../db'
import { logger } from '../../logger'
import { sendText } from '../../channel/sender'

export interface FinalizeOptions {
  /** 手动立即执行：仅同步 last_run_* 与 run_count，不改任务状态、不改调度、不推送 */
  manualRun?: boolean
}

const RETRY_BASE_DELAY_MS = 2_000
const RETRY_MAX_DELAY_MS = 60_000

/** 指数退避延迟（第 1 次失败 2s，第 2 次 4s，...，上限 60s） */
export function computeRetryDelayMs(attempts: number): number {
  const exponent = Math.max(0, attempts - 1)
  return Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** exponent)
}

function toErrorInfo(result: ExecutionResult): ExecutionErrorInfo {
  const code = result.status === 'timeout'
    ? 'EXECUTION_TIMEOUT'
    : result.rateLimited
      ? 'RATE_LIMITED'
      : result.retryable
        ? 'RETRYABLE_ERROR'
        : 'EXECUTION_FAILED'
  return {
    code,
    message: result.error || '未知错误',
    ...(result.retryable !== undefined ? { retryable: result.retryable } : {}),
    ...(result.rateLimited ? { rateLimited: true } : {}),
    ...(result.channelUnavailable ? { channelUnavailable: true } : {}),
  }
}

export async function finalizeExecution(
  task: Task,
  exec: TaskExecution,
  result: ExecutionResult,
  maxRetries: number = 2,
  opts: FinalizeOptions = {},
): Promise<void> {
  const isFailed = result.status !== 'success'
  const attempts = result.attempts || Math.max(1, exec.attempts + 1)
  const errorInfo = toErrorInfo(result)

  // 1. 可重试错误：同一执行记录写回 pending 并按退避策略重排
  if (isFailed && !opts.manualRun && result.retryable && !result.channelUnavailable) {
    const retryLimit = exec.maxRetries ?? maxRetries
    if (attempts <= retryLimit) {
      const delay = computeRetryDelayMs(attempts)
      const nextAttemptAt = Date.now() + delay
      const requeued = markRetryPending(
        exec.id,
        errorInfo,
        attempts,
        nextAttemptAt,
        result.duration,
        errorInfo.code,
      )
      if (requeued) {
        updateTaskRunResult(exec.taskId, result.status, result.error)
        updateTask(exec.taskId, { nextRunAt: nextAttemptAt })
        logger.logSystem('cron.retry_scheduled', {
          executionId: exec.id,
          taskId: exec.taskId,
          taskName: exec.taskName,
          attempts,
          maxRetries: retryLimit,
          delay,
          nextAttemptAt,
          error: result.error,
          rateLimited: result.rateLimited || undefined,
        })
        return
      }
      logger.logSystem('cron.finalize_status_conflict', {
        executionId: exec.id,
        taskId: exec.taskId,
        taskName: exec.taskName,
        expected: 'running',
        outcome: 'pending(retry)',
      })
      return
    }
  }

  // 2. 写执行记录终态
  const terminalWritten = !isFailed
    ? markSuccess(exec.id, result.result || '', result.duration, result.silent)
    : markFailed(exec.id, errorInfo, attempts, result.duration, errorInfo.code)

  if (!terminalWritten) {
    logger.logSystem('cron.finalize_status_conflict', {
      executionId: exec.id,
      taskId: exec.taskId,
      taskName: exec.taskName,
      expected: 'running',
      outcome: isFailed ? 'failed' : 'success',
    })
  }

  // 3. 同步 cron_tasks 统计（runCount 只统计最终完成的一次调度）
  updateTaskRunResult(exec.taskId, result.status, result.error)
  incrementRunCount(exec.taskId)

  const row = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(exec.taskId) as
    | Parameters<typeof rowToEngineTask>[0]
    | undefined

  if (!row) {
    logger.logSystem(isFailed ? 'cron.execution_failed' : 'cron.execution_success', {
      executionId: exec.id,
      taskId: exec.taskId,
      taskName: exec.taskName,
      duration: result.duration,
      attempts,
      error: isFailed ? result.error : undefined,
      notified: false,
      taskDeleted: true,
    })
    return
  }

  const latest = rowToEngineTask(row)

  // 4. 计算下一条 Execution（手动执行跳过）
  let hasNewNext = false
  if (!opts.manualRun) {
    const nextMaxRetries = exec.maxRetries ?? maxRetries
    const nextExecId = scheduleNextExecution(latest, exec, nextMaxRetries)
    const nextRunAt = nextExecId ? (getExecution(nextExecId)?.scheduledAt ?? null) : null
    updateTask(latest.id, { nextRunAt })
    hasNewNext = nextRunAt !== null
  }

  // 5. 终态判定（手动执行跳过）
  if (!opts.manualRun) {
    if (latest.schedule.type === 'oneTime') {
      if (!isFailed) {
        updateTask(latest.id, { status: 'completed' })
        logger.logSystem('cron.task_completed', {
          taskId: latest.id,
          taskName: latest.name,
          userId: latest.userId,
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
      updateTask(latest.id, { status: 'expired' })
      logger.logSystem('cron.task_expired', {
        taskId: latest.id,
        taskName: latest.name,
        userId: latest.userId,
        reason: 'end_time',
      })
    }
  }

  // 6. 终态失败通知
  let notified = false
  if (!opts.manualRun && isFailed && latest.enabled) {
    notified = await notifyTaskFailure(latest, exec, result)
  }

  // 7. 结果日志
  logger.logSystem(isFailed ? 'cron.execution_failed' : 'cron.execution_success', {
    executionId: exec.id,
    taskId: exec.taskId,
    taskName: exec.taskName,
    userId: exec.userId,
    duration: result.duration,
    attempts,
    error: isFailed ? result.error : undefined,
    rateLimited: isFailed ? (result.rateLimited || undefined) : undefined,
    mode: result.mode || exec.mode || 'agent',
    silent: result.silent,
    notified,
  })
}

async function notifyTaskFailure(
  task: Task,
  exec: TaskExecution,
  result: ExecutionResult,
): Promise<boolean> {
  const reason = result.rateLimited
    ? '当前使用人数较多，请稍后再试'
    : truncate(result.error || '未知错误', 100)
  const text = `当前定时任务「${task.name}」执行失败：${reason}`
  const mainRoute = resolveRouteForExecution(exec)
  const notifyRoute = resolveRouteForTask(task)

  const logBase = {
    taskId: task.id,
    taskName: task.name,
    userId: task.userId,
    executionId: exec.id,
    rateLimited: result.rateLimited || undefined,
    channel: notifyRoute.channel,
  }

  // 主通道与通知通道一致且已明确不可用：不反复调用损坏通道
  if (result.channelUnavailable && mainRoute.channel === notifyRoute.channel) {
    logger.logSystem('cron.failure_notify', {
      ...logBase,
      success: false,
      skipped: true,
      reason: 'same_channel_disconnected',
    })
    return false
  }

  try {
    const outcome = await sendText(notifyRoute.channel, notifyRoute.target, text)
    logger.logSystem('cron.failure_notify', {
      ...logBase,
      success: outcome.ok,
      error: outcome.ok ? undefined : outcome.message,
      channelUnavailable: outcome.ok ? undefined : classifyExecutionError(outcome.message).channelUnavailable || undefined,
    })
    return outcome.ok
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    logger.logSystem('cron.failure_notify', {
      ...logBase,
      success: false,
      error: message,
      channelUnavailable: classifyExecutionError(message).channelUnavailable || undefined,
    })
    return false
  }
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}...`
}
