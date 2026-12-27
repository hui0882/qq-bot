/**
 * 手动立即执行任务的共享实现（API run 路由与 /cron run 命令共用）
 *
 * 关键约束：
 * - 复用/取消当前 pending，再以同一条 Execution 立即执行，避免同一任务双 active
 * - finalizeExecution 必传 { manualRun: true }，不改终态/调度/不发送失败通知
 * - 若任务原本有未来排期（或循环任务），执行后恢复一条未来 pending，保证既不多建也不丢排期
 */

import { db } from '../../db'
import { rowToEngineTask } from './row-to-task'
import {
  createExecution,
  findPendingByTask,
  computeNextExecutionTime,
  casRunning,
  getExecution,
} from './processor'
import { executeTask } from './executor'
import { finalizeExecution } from './finalize'
import { getCronEngine } from './scheduler'
import { updateTask } from '../store'
import type { ExecutionResult, Task } from './types'
import type { TaskChannel, TaskScene } from '../types'

export interface ManualRunResult {
  executionId: string
  status: ExecutionResult['status']
  result?: string
  error?: string
  duration: number
  mode?: 'agent' | 'reminder'
  silent?: boolean
  nextExecutionAt: number | null
}

function buildPendingExecution(task: Task, scheduledAt: number) {
  return {
    taskId: task.id,
    userId: task.userId,
    scheduledAt,
    status: 'pending' as const,
    scheduleType: task.schedule.type,
    taskName: task.name,
    prompt: task.prompt,
    tools: task.tools ? JSON.stringify(task.tools) : undefined,
    outputFormat: task.outputFormat,
    mode: task.mode,
    timezone: task.timezone,
    channel: task.channel as TaskChannel | undefined,
    scene: task.scene as TaskScene | undefined,
    targetId: task.targetId,
    silent: task.silent === true,
    attempts: 0,
    maxRetries: 2,
  }
}

export async function runTaskNow(taskId: string): Promise<ManualRunResult> {
  const row = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(taskId) as
    | Parameters<typeof rowToEngineTask>[0]
    | undefined
  if (!row) throw new Error('任务不存在')

  const task = rowToEngineTask(row)
  const now = Date.now()
  const existingPending = findPendingByTask(taskId)
  const originalScheduledAt = existingPending?.scheduledAt ?? null

  let executionId: string
  if (existingPending) {
    // 复用现有 pending，确保部分唯一索引下不存在双 active
    db.prepare(`
      UPDATE task_executions
      SET scheduled_at = ?, started_at = NULL, completed_at = NULL
      WHERE id = ? AND status = 'pending'
    `).run(now, existingPending.id)
    executionId = existingPending.id
  } else {
    executionId = createExecution(buildPendingExecution(task, now))
  }

  if (!casRunning(executionId, now)) {
    throw new Error('任务执行记录抢占失败，请稍后重试')
  }
  const exec = getExecution(executionId)
  if (!exec) throw new Error('执行记录创建失败')

  const result = await executeTask(exec)
  await finalizeExecution(task, exec, result, exec.maxRetries, { manualRun: true })

  // 恢复一条未来 pending（若原本有未来排期，原样保留；循环任务推进到下一个未来点）
  let nextExecutionAt: number | null = null
  const stillPending = findPendingByTask(taskId)
  if (stillPending) {
    nextExecutionAt = stillPending.scheduledAt
  } else {
    const latestRow = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(taskId) as
      | Parameters<typeof rowToEngineTask>[0]
      | undefined
    if (latestRow) {
      const latest = rowToEngineTask(latestRow)
      let targetAt: number | null = null
      if (originalScheduledAt && originalScheduledAt > now) {
        targetAt = originalScheduledAt
      } else {
        targetAt = computeNextExecutionTime(latest, now)
      }
      if (targetAt) {
        createExecution(buildPendingExecution(latest, targetAt))
        updateTask(taskId, { nextRunAt: targetAt })
        nextExecutionAt = targetAt
        getCronEngine().registerTask(latest)
      } else if (latest.schedule.type === 'oneTime' && (latest.nextRunAt ?? 0) <= now) {
        updateTask(taskId, { nextRunAt: null })
      }
    }
  }

  return {
    executionId,
    status: result.status,
    result: result.result,
    error: result.error,
    duration: result.duration,
    mode: result.mode,
    silent: result.silent,
    nextExecutionAt,
  }
}
