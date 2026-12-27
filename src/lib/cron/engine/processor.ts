/**
 * 定时任务引擎 - 执行处理器（v2）
 *
 * 核心约束：
 * - CAS 抢占：pending → running 原子更新
 * - 同一任务 DB 部分唯一索引只允许 1 条 pending/running
 * - markSkipped 仅允许 pending → skipped
 * - 下一次执行基准取 max(lastExec.scheduledAt, now)，宕机恢复直接快进到未来
 * - 失败落库 duration + 结构化 error（JSON 字符串）
 */

import type { Task, TaskExecution, MissedPolicy, ExecutionStatus, ExecutionErrorInfo } from './types'
import { normalizeScheduleAtSeconds } from './units'
import { calculateNextCron } from '../parser'
import { DEFAULT_TIMEZONE } from '../types'
import { db } from '../../db'

// ============ 数据库行类型 ============

export interface TaskExecutionRow {
  id: string
  task_id: string
  user_id: string
  scheduled_at: number
  started_at: number | null
  completed_at: number | null
  status: string
  schedule_type: string
  task_name: string
  prompt: string
  tools: string | null
  output_format: string
  mode?: string | null
  timezone?: string | null
  channel?: string | null
  scene?: string | null
  target_id?: string | null
  silent?: number | null
  result: string | null
  error: string | null
  duration: number | null
  attempts: number
  max_retries: number
  created_at: number
}

// ============ 结构化错误 ============

/** 兼容 mock/驱动返回：真实 changes===0 才算 CAS 未命中 */
function writeSucceeded(result: unknown): boolean {
  const changes = (result as { changes?: number } | undefined)?.changes
  return changes === undefined ? true : changes > 0
}

export function encodeExecutionError(error: string | ExecutionErrorInfo, fallbackCode = 'EXECUTION_FAILED'): string {
  if (typeof error === 'string') {
    return JSON.stringify({ code: fallbackCode, message: error } satisfies ExecutionErrorInfo)
  }
  return JSON.stringify({
    code: error.code || fallbackCode,
    message: error.message || '未知错误',
    ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
    ...(error.rateLimited ? { rateLimited: true } : {}),
    ...(error.channelUnavailable ? { channelUnavailable: true } : {}),
  } satisfies ExecutionErrorInfo)
}

export function decodeExecutionError(value: string | null | undefined): {
  message?: string
  info?: ExecutionErrorInfo
} {
  if (!value) return {}
  try {
    const parsed = JSON.parse(value) as Partial<ExecutionErrorInfo>
    if (parsed && typeof parsed === 'object' && typeof parsed.message === 'string') {
      return {
        message: parsed.message,
        info: {
          code: parsed.code || 'EXECUTION_FAILED',
          message: parsed.message,
          ...(parsed.retryable !== undefined ? { retryable: parsed.retryable } : {}),
          ...(parsed.rateLimited ? { rateLimited: true } : {}),
          ...(parsed.channelUnavailable ? { channelUnavailable: true } : {}),
        },
      }
    }
  } catch { /* 兼容旧纯文本错误 */ }
  return {
    message: value,
    info: { code: 'EXECUTION_FAILED', message: value },
  }
}

// ============ 行 <-> 对象转换 ============

export function rowToExecution(row: TaskExecutionRow): TaskExecution {
  const decoded = decodeExecutionError(row.error)
  return {
    id: row.id,
    taskId: row.task_id,
    userId: row.user_id,
    scheduledAt: row.scheduled_at,
    startedAt: row.started_at || undefined,
    completedAt: row.completed_at || undefined,
    status: row.status as ExecutionStatus,
    scheduleType: row.schedule_type as TaskExecution['scheduleType'],
    taskName: row.task_name,
    prompt: row.prompt,
    tools: row.tools || undefined,
    outputFormat: row.output_format as 'text' | 'voice',
    result: row.result || undefined,
    error: decoded.message,
    errorInfo: decoded.info,
    duration: row.duration ?? undefined,
    attempts: row.attempts,
    maxRetries: row.max_retries,
    mode: row.mode === 'reminder' ? 'reminder' : 'agent',
    timezone: row.timezone || DEFAULT_TIMEZONE,
    channel: row.channel === 'napcat' ? 'napcat' : 'qqbot',
    scene: row.scene === 'group' ? 'group' : 'private',
    targetId: row.target_id || undefined,
    silent: row.silent === 1,
    createdAt: row.created_at,
  }
}

/**
 * 统一 execution API 响应序列化（GET /tasks/:id 与 GET /tasks/:id/logs 共用）。
 *
 * 约束：
 * - 完整保留 SQLite 原始行所有 snake_case 字段及原始 null（如 task_id / started_at / max_retries）
 * - 同时输出新 camelCase 字段（含 mode/timezone/channel/scene/targetId/silent/duration/result/error）
 * - 过滤 rowToExecution 的 undefined，避免其覆盖原始 null 导致 JSON 丢键
 * - camelCase 可空字段（startedAt/completedAt/targetId/duration/result/error）在 DB 为 null 时保持 null
 */
export function serializeExecutionForApi(row: TaskExecutionRow): Record<string, unknown> {
  const camel = rowToExecution(row) as unknown as Record<string, unknown>
  const definedCamel: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(camel)) {
    if (value !== undefined) definedCamel[key] = value
  }

  return {
    ...row,
    ...definedCamel,
    // 同名键以 DB 原始 null 为准，避免 undefined 覆盖后 JSON 丢键
    duration: row.duration,
    result: row.result,
    error: row.error === null ? null : (definedCamel.error ?? row.error),
    // 新 camelCase 可空字段稳定输出 null
    startedAt: row.started_at ?? null,
    completedAt: row.completed_at ?? null,
    targetId: row.target_id ?? null,
    // tools 在旧行是原始 JSON 字符串 / null
    tools: row.tools ?? null,
  }
}

// ============ CAS 抢占 ============

export function casRunning(executionId: string, now: number = Date.now()): boolean {
  const result = db.prepare(`
    UPDATE task_executions
    SET status = 'running', started_at = ?
    WHERE id = ? AND status = 'pending'
  `).run(now, executionId)
  return writeSucceeded(result)
}

// ============ 状态更新 ============

export function markSuccess(
  executionId: string,
  result: string,
  duration: number,
  silent?: boolean,
): boolean {
  const sql = silent === undefined
    ? `UPDATE task_executions
       SET status = 'success', result = ?, error = NULL, duration = ?, completed_at = ?
       WHERE id = ? AND status = 'running'`
    : `UPDATE task_executions
       SET status = 'success', result = ?, error = NULL, duration = ?, completed_at = ?, silent = ?
       WHERE id = ? AND status = 'running'`
  const params = silent === undefined
    ? [result, duration, Date.now(), executionId]
    : [result, duration, Date.now(), silent ? 1 : 0, executionId]
  const res = db.prepare(sql).run(...params)
  return writeSucceeded(res)
}

export function markFailed(
  executionId: string,
  error: string | ExecutionErrorInfo,
  attempts: number,
  duration: number = 0,
  errorCode: string = 'EXECUTION_FAILED',
): boolean {
  const encoded = encodeExecutionError(error, errorCode)
  const res = db.prepare(`
    UPDATE task_executions
    SET status = 'failed', error = ?, duration = ?, attempts = ?, completed_at = ?
    WHERE id = ? AND status = 'running'
  `).run(encoded, Math.max(0, duration), attempts, Date.now(), executionId)
  return writeSucceeded(res)
}

export function markRetryPending(
  executionId: string,
  error: string | ExecutionErrorInfo,
  attempts: number,
  scheduledAt: number,
  duration: number = 0,
  errorCode: string = 'RETRYABLE_ERROR',
): boolean {
  const encoded = encodeExecutionError(error, errorCode)
  const res = db.prepare(`
    UPDATE task_executions
    SET status = 'pending', scheduled_at = ?, started_at = NULL, completed_at = NULL,
        error = ?, duration = ?, attempts = ?
    WHERE id = ? AND status = 'running'
  `).run(scheduledAt, encoded, Math.max(0, duration), attempts, executionId)
  return writeSucceeded(res)
}

export function markCancelled(executionId: string): void {
  db.prepare(`
    UPDATE task_executions
    SET status = 'cancelled', completed_at = ?
    WHERE id = ? AND status IN ('pending', 'running')
  `).run(Date.now(), executionId)
}

/** 重置执行状态为 pending（兼容接口；重试主路径请使用 markRetryPending） */
export function markPending(executionId: string, scheduledAt: number): void {
  db.prepare(`
    UPDATE task_executions
    SET status = 'pending', scheduled_at = ?, started_at = NULL, completed_at = NULL
    WHERE id = ?
  `).run(scheduledAt, executionId)
}

/** pending → skipped（带 SQL 原子条件，绝不覆盖 running/终态） */
export function markSkipped(executionId: string, reason: string = 'missed_skip'): boolean {
  const res = db.prepare(`
    UPDATE task_executions
    SET status = 'skipped', completed_at = ?, error = ?
    WHERE id = ? AND status = 'pending'
  `).run(Date.now(), encodeExecutionError({ code: 'SKIPPED', message: reason }), executionId)
  return writeSucceeded(res)
}

// ============ 执行记录 CRUD ============

/**
 * 创建执行记录。
 *
 * 使用 INSERT OR IGNORE + 部分唯一索引：同一 task_id 已有 pending/running 时，
 * 不再插入第二条，而是返回已有活跃记录 ID（跨进程幂等）。
 */
export function createExecution(execution: Omit<TaskExecution, 'id' | 'createdAt'>): string {
  const id = crypto.randomUUID()
  const now = Date.now()
  const encodedError = execution.error !== undefined
    ? encodeExecutionError({
        code: execution.errorInfo?.code || 'EXECUTION_FAILED',
        message: execution.error,
        retryable: execution.errorInfo?.retryable,
        rateLimited: execution.errorInfo?.rateLimited,
        channelUnavailable: execution.errorInfo?.channelUnavailable,
      })
    : execution.errorInfo
      ? encodeExecutionError(execution.errorInfo)
      : null

  const result = db.prepare(`
    INSERT OR IGNORE INTO task_executions (
      id, task_id, user_id, scheduled_at, started_at, completed_at,
      status, schedule_type, task_name, prompt, tools, output_format,
      mode, timezone, channel, scene, target_id, silent,
      result, error, duration, attempts, max_retries, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    execution.taskId,
    execution.userId,
    execution.scheduledAt,
    execution.startedAt ?? null,
    execution.completedAt ?? null,
    execution.status,
    execution.scheduleType,
    execution.taskName,
    execution.prompt,
    execution.tools || null,
    execution.outputFormat,
    execution.mode || 'agent',
    execution.timezone || DEFAULT_TIMEZONE,
    execution.channel || 'qqbot',
    execution.scene || 'private',
    execution.targetId ?? null,
    execution.silent ? 1 : 0,
    execution.result ?? null,
    encodedError,
    execution.duration ?? null,
    execution.attempts,
    execution.maxRetries,
    now,
  )

  const changes = (result as { changes?: number } | undefined)?.changes
  if (changes === 0) {
    const active = db.prepare(`
      SELECT id FROM task_executions
      WHERE task_id = ? AND status IN ('pending', 'running')
      ORDER BY created_at ASC
      LIMIT 1
    `).get(execution.taskId) as { id: string } | undefined
    if (active) return active.id
  }
  return id
}

export function getExecution(executionId: string): TaskExecution | null {
  const row = db.prepare('SELECT * FROM task_executions WHERE id = ?').get(executionId) as TaskExecutionRow | undefined
  return row ? rowToExecution(row) : null
}

// ============ 计算下次执行时间 ============

/**
 * 计算任务在 afterTime 之后的下一次执行时间（毫秒）；无下一次返回 null。
 */
export function computeNextExecutionTime(task: Task, afterTime: number): number | null {
  const afterSec = Math.floor(afterTime / 1000)

  switch (task.schedule.type) {
    case 'oneTime': {
      const atSec = normalizeScheduleAtSeconds(task.schedule.at)
      if (atSec && atSec * 1000 > afterTime) return atSec * 1000
      return null
    }

    case 'interval': {
      if (!task.schedule.interval || task.schedule.interval < 60) return null
      const nextTime = (afterSec + task.schedule.interval) * 1000
      if (task.endTime && nextTime > task.endTime) return null
      return nextTime
    }

    case 'cron': {
      if (!task.schedule.expression) return null
      try {
        const nextSec = calculateNextCron(
          task.schedule.expression,
          afterSec,
          task.timezone || DEFAULT_TIMEZONE,
        )
        return nextSec * 1000
      } catch {
        return null
      }
    }

    default:
      return null
  }
}

// ============ 创建下一条 Execution ============

/**
 * 计算并创建任务下一条 Execution。
 *
 * 关键修复：基准时间取 max(lastExec.scheduledAt, now)。宕机 18 小时后，
 * 周期任务直接快进到未来最近一次计划时刻，不再链式复制过期 pending。
 */
export function scheduleNextExecution(
  task: Task,
  lastExec: TaskExecution,
  maxRetries: number = 2,
): string | null {
  const baseTime = Math.max(lastExec.scheduledAt, Date.now())
  const nextTime = computeNextExecutionTime(task, baseTime)
  if (!nextTime) return null

  return createExecution({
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
    timezone: task.timezone || DEFAULT_TIMEZONE,
    channel: task.channel || 'qqbot',
    scene: task.scene || 'private',
    targetId: task.targetId,
    silent: task.silent === true,
    attempts: 0,
    maxRetries,
  })
}

// ============ 处理错过的执行 ============

export function handleMissedExecution(
  exec: TaskExecution,
  policy: MissedPolicy,
  task: Task,
): string | null {
  const now = Date.now()

  switch (policy) {
    case 'skip': {
      if (!markSkipped(exec.id)) return null
      return scheduleNextExecution(task, exec)
    }

    case 'latest':
    case 'catchup': {
      const result = db.prepare(`
        UPDATE task_executions
        SET scheduled_at = ?
        WHERE id = ? AND status = 'pending'
      `).run(now, exec.id)
      return writeSucceeded(result) ? exec.id : null
    }

    default:
      return null
  }
}

// ============ 查询方法 ============

export function findMissedExecutions(now: number = Date.now()): TaskExecution[] {
  const rows = db.prepare(`
    SELECT * FROM task_executions
    WHERE status = 'pending' AND scheduled_at < ?
    ORDER BY scheduled_at ASC
  `).all(now) as TaskExecutionRow[]
  return rows.map(rowToExecution)
}

export function findRunningExecutions(): TaskExecution[] {
  const rows = db.prepare(`
    SELECT * FROM task_executions
    WHERE status = 'running'
    ORDER BY started_at ASC
  `).all() as TaskExecutionRow[]
  return rows.map(rowToExecution)
}

export function findPendingExecutions(): TaskExecution[] {
  const rows = db.prepare(`
    SELECT * FROM task_executions
    WHERE status = 'pending'
    ORDER BY scheduled_at ASC
  `).all() as TaskExecutionRow[]
  return rows.map(rowToExecution)
}

export function findPendingByTask(taskId: string): TaskExecution | null {
  const row = db.prepare(`
    SELECT * FROM task_executions
    WHERE task_id = ? AND status = 'pending'
    ORDER BY scheduled_at ASC
    LIMIT 1
  `).get(taskId) as TaskExecutionRow | undefined
  return row ? rowToExecution(row) : null
}

export function findActiveByTask(taskId: string): TaskExecution | null {
  const row = db.prepare(`
    SELECT * FROM task_executions
    WHERE task_id = ? AND status IN ('pending', 'running')
    ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, scheduled_at ASC
    LIMIT 1
  `).get(taskId) as TaskExecutionRow | undefined
  return row ? rowToExecution(row) : null
}

export function deleteExecutionsByTask(taskId: string): void {
  db.prepare('DELETE FROM task_executions WHERE task_id = ?').run(taskId)
}

export function cancelPendingByTask(taskId: string): void {
  db.prepare(`
    UPDATE task_executions
    SET status = 'cancelled', completed_at = ?
    WHERE task_id = ? AND status = 'pending'
  `).run(Date.now(), taskId)
}

/**
 * 把任务的最新非调度配置刷到 pending 快照（prompt/route/mode/outputFormat）。
 */
export function refreshPendingExecutionSnapshots(task: Task): number {
  const res = db.prepare(`
    UPDATE task_executions SET
      task_name = ?, prompt = ?, tools = ?, output_format = ?,
      mode = ?, timezone = ?, channel = ?, scene = ?, target_id = ?, silent = ?
    WHERE task_id = ? AND status = 'pending'
  `).run(
    task.name,
    task.prompt,
    task.tools ? JSON.stringify(task.tools) : null,
    task.outputFormat,
    task.mode || 'agent',
    task.timezone || DEFAULT_TIMEZONE,
    task.channel || 'qqbot',
    task.scene || 'private',
    task.targetId ?? null,
    task.silent ? 1 : 0,
    task.id,
  )
  return (res as { changes?: number } | undefined)?.changes ?? 0
}
