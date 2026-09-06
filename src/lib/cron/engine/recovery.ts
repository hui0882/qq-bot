/**
 * 定时任务引擎 - 宕机恢复
 *
 * 启动时执行恢复流程：
 * 1. 扫描 status='running' 的记录 → started_at 距今超过执行超时窗口才标 failed
 *    （刚启动的 running 可能是其他活实例正在执行，保留不动）
 * 2. 扫描 status='pending' 且 scheduledAt < now 的记录 → 按策略处理；
 *    宽限窗口内（scheduled_at >= now - graceMs）的 pending 视为即将执行，
 *    保持 pending 原样入堆，不 skip、不回写 expired；
 *    超过窗口的按策略处理（skip 策略下单次任务错过即终局：执行记录标 skipped，
 *    并回写任务 status='expired'，Spec 4.2）
 * 3. 对所有 enabled 任务重新计算下一次执行，填充缓冲
 *
 * 另提供 pushOrphanPendingExecutions：周期性巡检 DB 中未入堆的 pending（长驻实例用）。
 */

import type { Task, TaskExecution, MissedPolicy } from './types'
import {
  findRunningExecutions,
  findMissedExecutions,
  findPendingExecutions,
  markFailed,
  handleMissedExecution,
  createExecution,
  findPendingByTask,
} from './processor'
import { PreFetchBuffer } from './buffer'
import { normalizeScheduleAtSeconds } from './units'
import { updateTask } from '../store'
import { db } from '../../db'
import { logger } from '../../logger'

// ============ 常量 ============

/**
 * 恢复宽限窗口下限（毫秒）
 *
 * 到点但尚未执行的 pending 不一定是"错过"——引擎 tick 间隔（默认 10s）、
 * 进程重启瞬间（recovery 在定时器启动前运行）都会造成短暂延迟。
 * 低于该窗口的 pending 视为即将执行，保持原样入堆，不得误判为 missed。
 */
export const DEFAULT_RECOVERY_GRACE_MS = 30_000

/** running 记录恢复判死的默认超时窗口（毫秒），与引擎 executionTimeout 默认值一致 */
export const DEFAULT_RUNNING_TIMEOUT_MS = 60_000

/**
 * 计算恢复宽限窗口
 *
 * grace = max(30_000, tickInterval * 3)：
 * tick 间隔越大，到点与实际弹出之间的固有延迟越大，窗口随之放大。
 *
 * @param tickIntervalMs - 引擎 tick 间隔（毫秒）
 */
export function computeRecoveryGraceMs(tickIntervalMs: number = 10_000): number {
  return Math.max(DEFAULT_RECOVERY_GRACE_MS, tickIntervalMs * 3)
}

// ============ 恢复选项与结果 ============

/** 恢复选项 */
export interface RecoveryOptions {
  /** 宽限窗口（毫秒）；缺省用 DEFAULT_RECOVERY_GRACE_MS */
  graceMs?: number
  /** running 记录判死超时窗口（毫秒）；缺省用 DEFAULT_RUNNING_TIMEOUT_MS */
  runningTimeoutMs?: number
}

export interface RecoveryResult {
  /** 已恢复的 running 记录数（标记为 failed） */
  recoveredRunning: number
  /** 已处理的错过执行数 */
  handledMissed: number
  /** 已跳过的执行数 */
  skipped: number
  /** 宽限窗口内保留 pending 原样入堆的执行数 */
  graceKept: number
  /** 已填充到缓冲的 Execution 数 */
  buffered: number
  /** 错误信息 */
  errors: string[]
}

// ============ 恢复函数 ============

/**
 * 执行宕机恢复
 *
 * 恢复流程：
 * 1. 将 running 状态的记录按超时窗口处理：started_at 距今超过执行超时才判死
 *    （标记 failed）；刚启动不久的 running 可能是其他活实例正在执行，保留不动
 * 2. 将 pending 且已过期的记录按策略处理；宽限窗口内
 *    （scheduled_at >= now - graceMs）的 pending 视为即将执行，保持 pending
 *    原样入堆，不得 skip、不得回写 expired
 * 3. 构建预取缓冲，填充各任务的下次执行
 *
 * @param buffer - 预取缓冲实例
 * @param enabledTasks - 所有启用的任务列表
 * @param missedPolicy - 错过执行策略
 * @param opts - 恢复选项（宽限窗口 / running 超时窗口）
 * @returns 恢复结果统计
 */
export function recover(
  buffer: PreFetchBuffer,
  enabledTasks: Task[],
  missedPolicy: MissedPolicy = 'skip',
  opts: RecoveryOptions = {}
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

  // Step 1: 恢复 running 状态的记录（带超时窗口保护）
  try {
    const runningExecs = findRunningExecutions()
    for (const exec of runningExecs) {
      // 刚启动的 running（< 超时窗口）可能是其他活实例正在执行，保留不动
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

      // markFailed 仅允许 running → failed；changes=0 说明状态已被其他实例改写，保留原状
      if (markFailed(exec.id, '引擎宕机导致执行中断', exec.attempts)) {
        result.recoveredRunning++

        logger.logSystem('CronEngine: recovered_running', {
          executionId: exec.id,
          taskId: exec.taskId,
          taskName: exec.taskName,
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

  // Step 2: 处理错过的 pending 记录（带宽限窗口保护）
  try {
    const missedExecs = findMissedExecutions(now)
    for (const exec of missedExecs) {
      // 宽限窗口内的 pending 视为即将执行：保持 pending 原样入堆，
      // 不 skip、不回写 expired（修复重启瞬间到点任务被误杀，P0-2）
      if (exec.scheduledAt >= now - graceMs) {
        if (!buffer.isFull && !buffer.hasTask(exec.taskId)) {
          if (buffer.push(exec)) {
            result.graceKept++
          }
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

      // 查找关联的任务
      const task = enabledTasks.find(t => t.id === exec.taskId)
      if (!task) {
        // 任务不存在或已禁用，直接取消
        db.prepare(`
          UPDATE task_executions SET status = 'cancelled' WHERE id = ?
        `).run(exec.id)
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

      // 单次任务错过即终局（Spec 4.2）：skip 后未生成新执行 → 回写任务 status='expired'。
      // interval/cron 任务跳过后仍有下一次，不回写终态。
      // （skip 策略下 newExecId 为空即执行记录已被 markSkipped 且无后续排期）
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

/**
 * 填充预取缓冲
 *
 * 对每个 enabled 任务：
 * 1. 检查是否已有 pending 的 Execution
 * 2. 如果没有，创建一条新的 Execution
 * 3. 推入缓冲
 *
 * @param buffer - 预取缓冲
 * @param tasks - 启用的任务列表
 * @returns 填充的 Execution 数量
 */
export function fillBuffer(buffer: PreFetchBuffer, tasks: Task[]): number {
  let count = 0

  for (const task of tasks) {
    if (buffer.isFull) break
    if (buffer.hasTask(task.id)) continue

    if (pushTaskToBuffer(buffer, task)) {
      count++
    }
  }

  return count
}

/**
 * 复查任务在 DB 中是否仍存在且可调度
 *
 * 内存缓存仅作加速；入堆前以 DB 为准（P1-B）：
 * 任务行不存在（已删除）、enabled=0 或 status 为终态（completed/expired）时不可调度。
 * 已删除/终态的任务不允许再被 refill/push 复活。
 *
 * @param taskId - 任务 ID
 * @returns 是否活跃可调度
 */
export function isTaskActiveInDb(taskId: string): boolean {
  const row = db.prepare(
    `SELECT enabled, COALESCE(status, '') AS status FROM cron_tasks WHERE id = ?`
  ).get(taskId) as { enabled: number; status: string } | undefined

  if (!row) return false
  if (row.enabled !== 1) return false
  if (row.status === 'completed' || row.status === 'expired') return false
  return true
}

/**
 * 为单个任务填充缓冲（注册/更新/手动触发时调用）
 *
 * 与 fillBuffer 的单任务版：
 * 1. 任务已启用且缓冲未满、该任务不在缓冲中
 * 2. DB 复查任务仍存在且可调度（防已删除/终态任务复活，P1-B）
 * 3. 查找该任务最早的 pending Execution，存在则直接入堆
 * 4. 不存在则按调度配置计算下次执行时间并创建 Execution 再入堆
 *
 * @param buffer - 预取缓冲
 * @param task - 任务定义
 * @returns 是否成功入堆
 */
export function pushTaskToBuffer(buffer: PreFetchBuffer, task: Task): boolean {
  if (!task.enabled) return false
  if (buffer.isFull || buffer.hasTask(task.id)) return false

  // DB 复查：内存缓存可能过期（任务已被删除/禁用/进入终态）
  if (!isTaskActiveInDb(task.id)) return false

  // 查找是否已有 pending 的 Execution
  let pending = findPendingByTask(task.id)

  if (!pending) {
    // 创建新的 Execution
    const nextTime = computeNextTimeForRecovery(task, Date.now())
    if (!nextTime) return false

    const execId = createExecutionFromTask(task, nextTime)
    pending = getExecutionById(execId)
  }

  return !!pending && buffer.push(pending)
}

/**
 * 巡检 DB 中"无主 pending"并推入缓冲（P0-1 放大器修复）
 *
 * finalize 为 interval/cron 任务创建的下一条 pending 写入了 DB，
 * 但长驻实例的堆顶可能是远期任务，仅在缓冲为空时 refill 会永远捡不到它。
 * 此函数周期性扫描 task_executions 中所有 pending 记录，
 * 把尚未入堆且任务仍活跃（DB 复查）的记录推入缓冲。
 *
 * @param buffer - 预取缓冲
 * @returns 成功推入的数量
 */
export function pushOrphanPendingExecutions(buffer: PreFetchBuffer): number {
  let count = 0
  const pendings = findPendingExecutions()

  for (const exec of pendings) {
    // 保持缓冲容量上限
    if (buffer.isFull) break
    // 去重：该任务已有 Execution 在缓冲中
    if (buffer.hasTask(exec.taskId)) continue
    // DB 复查任务仍存在且可调度（已删除/禁用/终态的跳过，不复活）
    if (!isTaskActiveInDb(exec.taskId)) continue

    if (buffer.push(exec)) {
      count++
    }
  }

  return count
}

/**
 * 计算任务的下次执行时间（恢复用）
 */
function computeNextTimeForRecovery(task: Task, now: number): number | null {
  const nowSec = Math.floor(now / 1000)

  switch (task.schedule.type) {
    case 'oneTime': {
      // 任务定义的 at 为秒级（DB schedule_at 一律秒），统一转毫秒与 now（毫秒）比较
      const atSec = normalizeScheduleAtSeconds(task.schedule.at)
      if (atSec && atSec * 1000 > now) {
        return atSec * 1000
      }
      return null
    }

    case 'interval':
      if (!task.schedule.interval || task.schedule.interval <= 0) return null
      return (nowSec + task.schedule.interval) * 1000

    case 'cron':
      if (!task.schedule.expression) return null
      try {
        const nextSec = calculateNextCronTime(task.schedule.expression, nowSec)
        return nextSec * 1000
      } catch {
        return null
      }

    default:
      return null
  }
}

/**
 * 创建任务的执行记录
 */
function createExecutionFromTask(task: Task, scheduledAt: number): string {
  const id = crypto.randomUUID()
  const now = Date.now()

  db.prepare(`
    INSERT INTO task_executions (
      id, task_id, user_id, scheduled_at, status,
      schedule_type, task_name, prompt, tools, output_format,
      attempts, max_retries, created_at
    ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, 0, 2, ?)
  `).run(
    id,
    task.id,
    task.userId,
    scheduledAt,
    task.schedule.type,
    task.name,
    task.prompt,
    task.tools ? JSON.stringify(task.tools) : null,
    task.outputFormat,
    now,
  )

  return id
}

/**
 * 通过 ID 获取执行记录
 */
function getExecutionById(executionId: string): TaskExecution | null {
  const row = db.prepare(
    'SELECT * FROM task_executions WHERE id = ?'
  ).get(executionId) as {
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
    result: string | null
    error: string | null
    duration: number | null
    attempts: number
    max_retries: number
    created_at: number
  } | undefined

  if (!row) return null

  return {
    id: row.id,
    taskId: row.task_id,
    userId: row.user_id,
    scheduledAt: row.scheduled_at,
    startedAt: row.started_at || undefined,
    completedAt: row.completed_at || undefined,
    status: row.status as TaskExecution['status'],
    scheduleType: row.schedule_type as TaskExecution['scheduleType'],
    taskName: row.task_name,
    prompt: row.prompt,
    tools: row.tools || undefined,
    outputFormat: row.output_format as 'text' | 'voice',
    result: row.result || undefined,
    error: row.error || undefined,
    duration: row.duration || undefined,
    attempts: row.attempts,
    maxRetries: row.max_retries,
    createdAt: row.created_at,
  }
}

// ============ Cron 计算辅助 ============

/**
 * 计算 Cron 表达式的下次执行时间
 */
function calculateNextCronTime(expression: string, afterSec: number): number {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) {
    throw new Error(`无效的 cron 表达式: "${expression}"`)
  }

  const [minuteF, hourF, domF, monthF, dowF] = fields

  // 先对齐到下一个整分钟再逐分搜索（抹掉秒级尾差，P2）
  let candidate = afterSec - (afterSec % 60) + 60
  const maxSearch = afterSec + 366 * 86400 // 最多搜索一年

  while (candidate < maxSearch) {
    const date = new Date(candidate * 1000)
    const minute = date.getMinutes()
    const hour = date.getHours()
    const dom = date.getDate()
    const month = date.getMonth() + 1
    const dow = date.getDay()

    if (
      matchCronField(minuteF, minute, 0, 59) &&
      matchCronField(hourF, hour, 0, 23) &&
      matchCronField(domF, dom, 1, 31) &&
      matchCronField(monthF, month, 1, 12) &&
      matchCronField(dowF, dow, 0, 7)
    ) {
      return candidate
    }

    candidate += 60
  }

  throw new Error(`无法计算下次执行时间: "${expression}"`)
}

/**
 * 检查值是否匹配 cron 字段
 */
function matchCronField(field: string, value: number, min: number, max: number): boolean {
  if (field === '*') return true

  const parts = field.split(',')
  for (const part of parts) {
    const stepMatch = part.match(/^\*\/(\d+)$/)
    if (stepMatch) {
      const step = parseInt(stepMatch[1], 10)
      if ((value - min) % step === 0) return true
      continue
    }

    const rangeMatch = part.match(/^(\d+)-(\d+)$/)
    if (rangeMatch) {
      const start = parseInt(rangeMatch[1], 10)
      const end = parseInt(rangeMatch[2], 10)
      if (value >= start && value <= end) return true
      continue
    }

    const num = parseInt(part, 10)
    if (!isNaN(num)) {
      if (max === 7 && num === 7 && value === 0) return true
      if (num === value) return true
    }
  }

  return false
}
