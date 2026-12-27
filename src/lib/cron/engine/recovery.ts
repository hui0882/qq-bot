/**
 * 定时任务引擎 - 宕机恢复（v2）
 *
 * 启动/接管租约后执行：
 * 1. 超时 running 记录标 failed（保留仍在超时窗口内的 running）
 * 2. 过期 pending 按策略处理：
 *    - skip：条件 pending→skipped，并基于 max(scheduledAt, now) 快进到下一条未来 pending
 *    - latest/catchup：将 pending 的 scheduledAt 置为 now
 * 3. 为没有活跃执行记录的 enabled 任务创建/复用一条 pending 并填充缓冲
 *
 * 18 小时宕机场景最多生成 1 条未来 pending，不会产生 18,150 次补跑。
 */

import type { Task, TaskExecution, MissedPolicy } from './types'
import {
  findRunningExecutions,
  findMissedExecutions,
  findPendingExecutions,
  findPendingByTask,
  markFailed,
  handleMissedExecution,
  createExecution,
  getExecution,
  computeNextExecutionTime,
} from './processor'
import { PreFetchBuffer } from './buffer'
import { updateTask } from '../store'
import { db } from '../../db'
import { logger } from '../../logger'

// ============ 常量 ============

export const DEFAULT_RECOVERY_GRACE_MS = 30_000
export const DEFAULT_RUNNING_TIMEOUT_MS = 60_000

export function computeRecoveryGraceMs(tickIntervalMs: number = 10_000): number {
  return Math.max(DEFAULT_RECOVERY_GRACE_MS, tickIntervalMs * 3)
}

// ============ 恢复选项与结果 ============

export interface RecoveryOptions {
  graceMs?: number
  runningTimeoutMs?: number
}

export interface RecoveryResult {
  recoveredRunning: number
  handledMissed: number
  skipped: number
  graceKept: number
  buffered: number
  errors: string[]
}

// ============ 恢复函数 ============

export function recover(
  buffer: PreFetchBuffer,
  enabledTasks: Task[],
  missedPolicy: MissedPolicy = 'skip',
  opts: RecoveryOptions = {},
): RecoveryResult {
  const result: RecoveryResult = {
    recoveredRunning: 0,
    handledMissed: 0,
    skipped: 0,
    graceKept: 0,
    buffered: 0,
    errors: [],
  }

  const now = Date.now()
  const runningTimeoutMs = opts.runningTimeoutMs ?? DEFAULT_RUNNING_TIMEOUT_MS
  const graceMs = opts.graceMs ?? DEFAULT_RECOVERY_GRACE_MS

  logger.logSystem('CronEngine: recovery_start', {
    enabledTasksCount: enabledTasks.length,
    missedPolicy,
    graceMs,
    runningTimeoutMs,
  })

  // Step 1: 恢复 running（超时窗口保护）
  try {
    const runningExecs = findRunningExecutions()
    for (const exec of runningExecs) {
      if (exec.startedAt && now - exec.startedAt < runningTimeoutMs) {
        logger.logSystem('CronEngine: recovery_running_kept', {
          executionId: exec.id,
          taskId: exec.taskId,
          taskName: exec.taskName,
          startedAt: exec.startedAt,
          runningTimeoutMs,
        })
        continue
      }

      const duration = Math.max(0, now - (exec.startedAt ?? exec.createdAt))
      if (markFailed(
        exec.id,
        { code: 'RECOVERED_RUNNING', message: '引擎宕机导致执行中断', retryable: false },
        exec.attempts,
        duration,
        'RECOVERED_RUNNING',
      )) {
        result.recoveredRunning++
        logger.logSystem('CronEngine: recovered_running', {
          executionId: exec.id,
          taskId: exec.taskId,
          taskName: exec.taskName,
          duration,
        })
      } else {
        logger.logSystem('CronEngine: recovery_running_conflict', {
          executionId: exec.id,
          taskId: exec.taskId,
          taskName: exec.taskName,
          expected: 'running',
          outcome: 'failed',
        })
      }
    }
  } catch (err) {
    const msg = `恢复 running 记录失败: ${err instanceof Error ? err.message : String(err)}`
    result.errors.push(msg)
    logger.logSystem(msg)
  }

  // Step 2: 处理错过 pending（带 grace 窗口保护）
  try {
    const missedExecs = findMissedExecutions(now)
    for (const exec of missedExecs) {
      if (exec.scheduledAt >= now - graceMs) {
        if (!buffer.isFull && !buffer.hasTask(exec.taskId)) {
          if (buffer.push(exec)) result.graceKept++
        }
        logger.logSystem('CronEngine: recovery_grace_kept', {
          executionId: exec.id,
          taskId: exec.taskId,
          taskName: exec.taskName,
          scheduledAt: exec.scheduledAt,
          graceMs,
        })
        continue
      }

      const task = enabledTasks.find((t) => t.id === exec.taskId)
      if (!task) {
        db.prepare(`
          UPDATE task_executions SET status = 'cancelled', completed_at = ?
          WHERE id = ? AND status = 'pending'
        `).run(now, exec.id)
        continue
      }

      const newExecId = handleMissedExecution(exec, missedPolicy, task)
      if (newExecId) {
        result.handledMissed++
      } else {
        result.skipped++
      }

      logger.logSystem('CronEngine: handled_missed', {
        executionId: exec.id,
        taskId: exec.taskId,
        policy: missedPolicy,
        newExecutionId: newExecId,
      })

      if (missedPolicy === 'skip' && !newExecId && task.schedule.type === 'oneTime') {
        updateTask(task.id, { status: 'expired' })
        logger.logSystem('cron.task_expired', {
          taskId: task.id,
          taskName: task.name,
          userId: task.userId,
          reason: 'missed_skip',
        })
      }
    }
  } catch (err) {
    const msg = `处理错过的执行失败: ${err instanceof Error ? err.message : String(err)}`
    result.errors.push(msg)
    logger.logSystem(msg)
  }

  // Step 3: 填充预取缓冲
  try {
    result.buffered = fillBuffer(buffer, enabledTasks)
  } catch (err) {
    const msg = `填充缓冲失败: ${err instanceof Error ? err.message : String(err)}`
    result.errors.push(msg)
    logger.logSystem(msg)
  }

  logger.logSystem('CronEngine: recovery_complete', {
    recoveredRunning: result.recoveredRunning,
    handledMissed: result.handledMissed,
    graceKept: result.graceKept,
    buffered: result.buffered,
    errors: result.errors.length,
  })

  return result
}

// ============ 缓冲填充 ============

export function fillBuffer(buffer: PreFetchBuffer, tasks: Task[]): number {
  let count = 0
  for (const task of tasks) {
    if (buffer.isFull) break
    if (buffer.hasTask(task.id)) continue
    if (pushTaskToBuffer(buffer, task)) count++
  }
  return count
}

export function isTaskActiveInDb(taskId: string): boolean {
  const row = db.prepare(
    `SELECT enabled, COALESCE(status, '') AS status FROM cron_tasks WHERE id = ?`,
  ).get(taskId) as { enabled: number; status: string } | undefined
  if (!row) return false
  if (row.enabled !== 1) return false
  if (row.status === 'completed' || row.status === 'expired') return false
  return true
}

export function pushTaskToBuffer(buffer: PreFetchBuffer, task: Task): boolean {
  if (!task.enabled) return false
  if (buffer.isFull || buffer.hasTask(task.id)) return false
  if (!isTaskActiveInDb(task.id)) return false

  let pending = findPendingByTask(task.id)

  if (!pending) {
    // 无 pending 时尝试创建；若已有 running，createExecution 的部分唯一索引会幂等返回
    // 那条 running 记录，下面检查 status 后拒绝入堆，绝不创建第二条 active。
    const nextTime = computeNextExecutionTime(task, Date.now())
    if (!nextTime) return false

    const execId = createExecution({
      taskId: task.id,
      userId: task.userId,
      scheduledAt: nextTime,
      status: 'pending',
      scheduleType: task.schedule.type,
      taskName: task.name,
      prompt: task.prompt,
      tools: task.tools ? JSON.stringify(task.tools) : undefined,
      outputFormat: task.outputFormat,
      mode: task.mode || 'agent',
      timezone: task.timezone,
      channel: task.channel || 'qqbot',
      scene: task.scene || 'private',
      targetId: task.targetId,
      silent: task.silent === true,
      attempts: 0,
      maxRetries: 2,
    })
    pending = getExecution(execId)
    if (pending?.status !== 'pending') return false
  }

  return !!pending && buffer.push(pending)
}

export function pushOrphanPendingExecutions(buffer: PreFetchBuffer): number {
  let count = 0
  const pendings = findPendingExecutions()
  for (const exec of pendings) {
    if (buffer.isFull) break
    if (buffer.hasTask(exec.taskId)) continue
    if (!isTaskActiveInDb(exec.taskId)) continue
    if (buffer.push(exec)) count++
  }
  return count
}
