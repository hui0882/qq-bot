/**
 * 定时任务系统 - 数据库存储层（v2）
 *
 * 职责：
 * - 平滑迁移 cron_tasks / task_executions 旧表（幂等 ALTER TABLE）
 * - SQLite 部分唯一索引：同一任务只允许一条 pending/running active 记录
 * - 事务内幂等创建 + 首条 Execution 原子落库
 * - 持久化 mode / timezone / channel / scene / target_id / idempotency_key
 * - cron_leases 租约表由 engine/lease.ts 维护（此处也确保建表）
 */

import { db } from '../db'
import { normalizeScheduleAtSeconds } from './engine/units'
import {
  DEFAULT_TIMEZONE,
  type CronTask,
  type CronLog,
  type CreateTaskParams,
  type TaskStatus,
  type OutputFormat,
  type ScheduleType,
  type ExecutionMode,
  type TaskChannel,
  type TaskScene,
} from './types'

// ============ 数据库行类型（snake_case） ============

export interface CronTaskRow {
  id: string
  user_id: string
  name: string
  description: string | null
  schedule_raw: string
  schedule_type: string
  schedule_cron: string | null
  schedule_interval: number | null
  schedule_at: number | null
  end_time: number | null
  prompt: string
  tools: string | null
  output_format: string
  enabled: number
  status?: string | null
  next_run_at?: number | null
  last_run_at?: number | null
  last_run_status?: string | null
  last_run_error?: string | null
  run_count?: number
  silent?: number | null
  retry_count?: number
  mode?: string | null
  timezone?: string | null
  channel?: string | null
  scene?: string | null
  target_id?: string | null
  idempotency_key?: string | null
  created_at: number
  updated_at: number
}

interface CronLogRow {
  id: number
  task_id: string
  user_id: string
  status: string
  result: string | null
  error: string | null
  duration: number | null
  attempts: number
  executed_at: number
}

// ============ 行 <-> 对象转换 ============

function safeJsonArray(value: string | null | undefined): string[] | undefined {
  if (!value) return undefined
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.map(String) : undefined
  } catch {
    return undefined
  }
}

function decodeStoredError(value: string | null | undefined): string | undefined {
  if (!value) return undefined
  try {
    const parsed = JSON.parse(value) as { message?: string }
    if (parsed && typeof parsed === 'object' && typeof parsed.message === 'string') {
      return parsed.message
    }
  } catch { /* plain text legacy value */ }
  return value
}

export function rowToTask(row: CronTaskRow): CronTask {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    description: row.description || undefined,
    scheduleRaw: row.schedule_raw,
    scheduleType: row.schedule_type as ScheduleType,
    scheduleCron: row.schedule_cron || undefined,
    scheduleInterval: row.schedule_interval || undefined,
    scheduleAt: normalizeScheduleAtSeconds(row.schedule_at) ?? undefined,
    endTime: row.end_time || undefined,
    prompt: row.prompt,
    tools: safeJsonArray(row.tools),
    outputFormat: (row.output_format as OutputFormat) || 'text',
    mode: row.mode === 'reminder' ? 'reminder' : 'agent',
    timezone: row.timezone || DEFAULT_TIMEZONE,
    channel: row.channel === 'napcat' ? 'napcat' : 'qqbot',
    scene: row.scene === 'group' ? 'group' : 'private',
    targetId: row.target_id || undefined,
    idempotencyKey: row.idempotency_key || undefined,
    enabled: row.enabled === 1,
    status: (row.status as 'completed' | 'expired') || undefined,
    nextRunAt: row.next_run_at || undefined,
    lastRunAt: row.last_run_at || undefined,
    lastRunStatus: (row.last_run_status as TaskStatus) || undefined,
    lastRunError: decodeStoredError(row.last_run_error),
    runCount: row.run_count || 0,
    silent: row.silent === 1,
    retryCount: row.retry_count || 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function rowToLog(row: CronLogRow): CronLog {
  return {
    id: row.id,
    taskId: row.task_id,
    userId: row.user_id,
    status: row.status as TaskStatus,
    result: row.result || undefined,
    error: decodeStoredError(row.error),
    duration: row.duration ?? undefined,
    attempts: row.attempts,
    executedAt: row.executed_at,
  }
}

// ============ 表初始化与旧库迁移 ============

export function initCronTables(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cron_tasks (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      schedule_raw TEXT NOT NULL,
      schedule_type TEXT NOT NULL,
      schedule_cron TEXT,
      schedule_interval INTEGER,
      schedule_at INTEGER,
      end_time INTEGER,
      prompt TEXT NOT NULL,
      tools TEXT,
      output_format TEXT DEFAULT 'text',
      enabled INTEGER DEFAULT 1,
      status TEXT,
      next_run_at INTEGER,
      last_run_at INTEGER,
      last_run_status TEXT,
      last_run_error TEXT,
      run_count INTEGER DEFAULT 0,
      silent INTEGER DEFAULT 0,
      retry_count INTEGER DEFAULT 0,
      mode TEXT DEFAULT 'agent',
      timezone TEXT DEFAULT 'Asia/Shanghai',
      channel TEXT DEFAULT 'qqbot',
      scene TEXT DEFAULT 'private',
      target_id TEXT,
      idempotency_key TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cron_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      error TEXT,
      duration INTEGER,
      attempts INTEGER DEFAULT 1,
      executed_at INTEGER NOT NULL,
      FOREIGN KEY (task_id) REFERENCES cron_tasks(id)
    );

    CREATE TABLE IF NOT EXISTS cron_leases (
      name TEXT PRIMARY KEY,
      owner_id TEXT,
      expires_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_cron_tasks_user_id ON cron_tasks(user_id);
    CREATE INDEX IF NOT EXISTS idx_cron_tasks_next_run ON cron_tasks(next_run_at);
    CREATE INDEX IF NOT EXISTS idx_cron_tasks_enabled ON cron_tasks(enabled);
    CREATE INDEX IF NOT EXISTS idx_cron_tasks_user_name ON cron_tasks(user_id, name);
    CREATE INDEX IF NOT EXISTS idx_cron_logs_task_id ON cron_logs(task_id);
    CREATE INDEX IF NOT EXISTS idx_cron_logs_user_id ON cron_logs(user_id);
  `)

  migrateCronTasksColumns()
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_cron_tasks_idempotency ON cron_tasks(user_id, idempotency_key)',
  )
  initTaskExecutionsTable()
}

/** cron_tasks 可安全 ALTER TABLE 补齐的列 */
const CRON_TASK_MIGRATION_COLUMNS: Array<{ name: string; ddl: string }> = [
  { name: 'description', ddl: 'TEXT' },
  { name: 'schedule_cron', ddl: 'TEXT' },
  { name: 'schedule_interval', ddl: 'INTEGER' },
  { name: 'schedule_at', ddl: 'INTEGER' },
  { name: 'end_time', ddl: 'INTEGER' },
  { name: 'output_format', ddl: "TEXT DEFAULT 'text'" },
  { name: 'status', ddl: 'TEXT' },
  { name: 'next_run_at', ddl: 'INTEGER' },
  { name: 'last_run_at', ddl: 'INTEGER' },
  { name: 'last_run_status', ddl: 'TEXT' },
  { name: 'last_run_error', ddl: 'TEXT' },
  { name: 'run_count', ddl: 'INTEGER DEFAULT 0' },
  { name: 'silent', ddl: 'INTEGER DEFAULT 0' },
  { name: 'retry_count', ddl: 'INTEGER DEFAULT 0' },
  { name: 'mode', ddl: "TEXT DEFAULT 'agent'" },
  { name: 'timezone', ddl: "TEXT DEFAULT 'Asia/Shanghai'" },
  { name: 'channel', ddl: "TEXT DEFAULT 'qqbot'" },
  { name: 'scene', ddl: "TEXT DEFAULT 'private'" },
  { name: 'target_id', ddl: 'TEXT' },
  { name: 'idempotency_key', ddl: 'TEXT' },
]

function migrateCronTasksColumns(): void {
  const columns = db.pragma('table_info(cron_tasks)') as Array<{ name: string }>
  const existing = new Set(columns.map((col) => col.name))

  for (const col of CRON_TASK_MIGRATION_COLUMNS) {
    if (!existing.has(col.name)) {
      db.exec(`ALTER TABLE cron_tasks ADD COLUMN ${col.name} ${col.ddl}`)
      console.log(`[Cron Store] cron_tasks 新增列: ${col.name}`)
    }
  }
}

// ============ CRUD 操作 ============

/**
 * 创建定时任务（低层兼容接口；new create 流程请使用 createTaskWithExecution）
 */
export function createTask(params: CreateTaskParams): CronTask {
  const now = Date.now()
  const id = crypto.randomUUID()
  const scheduleType = (params.scheduleType as ScheduleType | undefined) || 'cron'
  const scheduleCron = params.scheduleCron !== undefined ? params.scheduleCron : null
  const scheduleInterval = params.scheduleInterval !== undefined ? params.scheduleInterval : null
  const scheduleAt = params.scheduleAt !== undefined ? params.scheduleAt : null

  db.prepare(`
    INSERT INTO cron_tasks (
      id, user_id, name, description, schedule_raw, schedule_type,
      schedule_cron, schedule_interval, schedule_at, end_time,
      prompt, tools, output_format, enabled, next_run_at,
      silent, retry_count, mode, timezone, channel, scene, target_id,
      idempotency_key, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    params.userId,
    params.name,
    params.description || null,
    params.schedule,
    scheduleType,
    scheduleCron,
    scheduleInterval,
    scheduleAt,
    params.endTime ?? null,
    params.prompt,
    params.tools ? JSON.stringify(params.tools) : null,
    params.outputFormat || 'text',
    params.nextRunAt ?? null,
    params.silent ? 1 : 0,
    params.mode || 'agent',
    params.timezone || DEFAULT_TIMEZONE,
    params.channel || 'qqbot',
    params.scene || 'private',
    params.targetId ?? null,
    params.idempotencyKey ?? null,
    now,
    now,
  )

  const task = getTask(id)
  if (!task) throw new Error('Failed to create task')
  return task
}

export interface CreateTaskAtomicParams extends Omit<
  CreateTaskParams,
  'scheduleType' | 'scheduleCron' | 'scheduleInterval' | 'scheduleAt' | 'nextRunAt'
> {
  scheduleType: ScheduleType
  scheduleCron?: string | null
  scheduleInterval?: number | null
  scheduleAt?: number | null
  nextRunAt: number
  mode: ExecutionMode
  timezone: string
  channel: TaskChannel
  scene: TaskScene
  targetId: string
  maxRetries?: number
  /** 首条 Execution 的计划时间（毫秒）；null 表示不创建 */
  firstExecutionAt?: number | null
  /** 活跃任务额度上限 */
  maxTasks?: number
  /** 同名同规则幂等去重窗口（毫秒，默认 5 分钟） */
  dedupeWindowMs?: number
}

export interface CreateTaskAtomicResult {
  task: CronTask | null
  created: boolean
  quotaExceeded?: boolean
  activeCount?: number
  duplicateType?: 'idempotency_key' | 'same_schedule'
  duplicateOf?: string
}

const DEFAULT_IDEMPOTENCY_WINDOW_MS = 5 * 60 * 1000

/**
 * 原子创建任务 + 首条 pending Execution，并在事务内执行幂等去重与额度检查。
 */
export function createTaskWithExecution(
  params: CreateTaskAtomicParams,
  now: number = Date.now(),
): CreateTaskAtomicResult {
  const id = crypto.randomUUID()
  const windowMs = params.dedupeWindowMs ?? DEFAULT_IDEMPOTENCY_WINDOW_MS
  const idempotencyKey = params.idempotencyKey?.trim() || null
  const scheduleCron = params.scheduleCron ?? null
  const scheduleInterval = params.scheduleInterval ?? null
  const scheduleAt = params.scheduleAt != null ? normalizeScheduleAtSeconds(params.scheduleAt) ?? null : null
  const firstAt = params.firstExecutionAt ?? null
  const maxRetries = params.maxRetries ?? 2

  type TxResult =
    | { kind: 'created'; id: string }
    | { kind: 'duplicate'; id: string; type: 'idempotency_key' | 'same_schedule' }
    | { kind: 'quota'; activeCount: number }

  const work = (): TxResult => {
    // 1. 显式幂等键（跨用户隔离）优先
    if (idempotencyKey) {
      const existing = db.prepare(`
        SELECT id FROM cron_tasks
        WHERE user_id = ? AND idempotency_key = ?
        ORDER BY created_at ASC
        LIMIT 1
      `).get(params.userId, idempotencyKey) as { id: string } | undefined
      if (existing) return { kind: 'duplicate', id: existing.id, type: 'idempotency_key' }
    }

    // 2. 短窗口内同用户 + 同名 + 同规范化调度规则的活跃任务
    if (windowMs > 0) {
      const existing = db.prepare(`
        SELECT id FROM cron_tasks
        WHERE user_id = ?
          AND name = ?
          AND schedule_type = ?
          AND COALESCE(schedule_raw, '') = ?
          AND COALESCE(schedule_cron, '') = ?
          AND COALESCE(schedule_interval, 0) = ?
          AND COALESCE(schedule_at, 0) = ?
          AND created_at >= ?
          AND (status IS NULL OR status NOT IN ('completed', 'expired'))
        ORDER BY created_at ASC
        LIMIT 1
      `).get(
        params.userId,
        params.name,
        params.scheduleType,
        params.schedule,
        scheduleCron ?? '',
        scheduleInterval ?? 0,
        scheduleAt ?? 0,
        now - windowMs,
      ) as { id: string } | undefined
      if (existing) return { kind: 'duplicate', id: existing.id, type: 'same_schedule' }
    }

    // 3. 活跃额度（仅非 completed/expired 计入）
    if (params.maxTasks != null) {
      const countRow = db.prepare(`
        SELECT COUNT(*) AS c FROM cron_tasks
        WHERE user_id = ? AND (status IS NULL OR status NOT IN ('completed', 'expired'))
      `).get(params.userId) as { c: number }
      if (countRow.c >= params.maxTasks) return { kind: 'quota', activeCount: countRow.c }
    }

    // 4. 任务
    db.prepare(`
      INSERT INTO cron_tasks (
        id, user_id, name, description, schedule_raw, schedule_type,
        schedule_cron, schedule_interval, schedule_at, end_time,
        prompt, tools, output_format, enabled, next_run_at,
        silent, retry_count, mode, timezone, channel, scene, target_id,
        idempotency_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      params.userId,
      params.name,
      params.description || null,
      params.schedule,
      params.scheduleType,
      scheduleCron,
      scheduleInterval,
      scheduleAt,
      params.endTime ?? null,
      params.prompt,
      params.tools ? JSON.stringify(params.tools) : null,
      params.outputFormat || 'text',
      params.nextRunAt,
      params.silent ? 1 : 0,
      params.mode,
      params.timezone,
      params.channel,
      params.scene,
      params.targetId,
      idempotencyKey,
      now,
      now,
    )

    // 5. 首条 Execution 与任务同事务落库，避免半成品
    if (firstAt != null) {
      const execId = crypto.randomUUID()
      db.prepare(`
        INSERT OR IGNORE INTO task_executions (
          id, task_id, user_id, scheduled_at, started_at, completed_at,
          status, schedule_type, task_name, prompt, tools, output_format,
          mode, timezone, channel, scene, target_id, silent,
          result, error, duration, attempts, max_retries, created_at
        ) VALUES (?, ?, ?, ?, NULL, NULL, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?, ?)
      `).run(
        execId,
        id,
        params.userId,
        firstAt,
        params.scheduleType,
        params.name,
        params.prompt,
        params.tools ? JSON.stringify(params.tools) : null,
        params.outputFormat || 'text',
        params.mode,
        params.timezone,
        params.channel,
        params.scene,
        params.targetId,
        params.silent ? 1 : 0,
        maxRetries,
        now,
      )
    }

    return { kind: 'created', id }
  }

  const tx = db.transaction(work) as unknown as ((...args: unknown[]) => TxResult) & {
    immediate: (...args: unknown[]) => TxResult
  }
  const result = tx.immediate()

  if (result.kind === 'created') {
    return { task: getTask(result.id), created: true }
  }
  if (result.kind === 'quota') {
    return { task: null, created: false, quotaExceeded: true, activeCount: result.activeCount }
  }
  return {
    task: getTask(result.id),
    created: false,
    duplicateType: result.type,
    duplicateOf: result.id,
  }
}

/**
 * 获取单个任务
 */
export function getTask(id: string): CronTask | null {
  const row = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(id) as CronTaskRow | undefined
  return row ? rowToTask(row) : null
}

/** 获取用户所有任务 */
export function getUserTasks(userId: string): CronTask[] {
  const rows = db.prepare(
    'SELECT * FROM cron_tasks WHERE user_id = ? ORDER BY created_at DESC',
  ).all(userId) as CronTaskRow[]
  return rows.map(rowToTask)
}

/** 获取所有任务（不限用户） */
export function getAllTasks(): CronTask[] {
  const rows = db.prepare('SELECT * FROM cron_tasks ORDER BY created_at DESC').all() as CronTaskRow[]
  return rows.map(rowToTask)
}

/**
 * 更新任务参数（三态语义）
 * - undefined：不动
 * - null：清空对应可空列（用于切换调度类型清理旧列）
 */
export interface UpdateTaskParams extends Partial<Omit<
  CronTask,
  | 'status'
  | 'nextRunAt'
  | 'scheduleCron'
  | 'scheduleInterval'
  | 'scheduleAt'
  | 'endTime'
  | 'targetId'
  | 'idempotencyKey'
>> {
  status?: 'completed' | 'expired' | null
  nextRunAt?: number | null
  scheduleCron?: string | null
  scheduleInterval?: number | null
  scheduleAt?: number | null
  endTime?: number | null
  targetId?: string | null
  idempotencyKey?: string | null
}

export function updateTask(id: string, updates: UpdateTaskParams): void {
  const fields: string[] = []
  const values: (string | number | null)[] = []
  const set = (column: string, value: string | number | null) => {
    fields.push(`${column} = ?`)
    values.push(value)
  }

  if (updates.name !== undefined) set('name', updates.name)
  if (updates.description !== undefined) set('description', updates.description || null)
  if (updates.scheduleRaw !== undefined) set('schedule_raw', updates.scheduleRaw)
  if (updates.scheduleType !== undefined) set('schedule_type', updates.scheduleType)
  if (updates.scheduleCron !== undefined) set('schedule_cron', updates.scheduleCron || null)
  if (updates.scheduleInterval !== undefined) set('schedule_interval', updates.scheduleInterval ?? null)
  if (updates.scheduleAt !== undefined) set('schedule_at', updates.scheduleAt != null ? (normalizeScheduleAtSeconds(updates.scheduleAt) ?? null) : null)
  if (updates.prompt !== undefined) set('prompt', updates.prompt)
  if (updates.tools !== undefined) set('tools', updates.tools ? JSON.stringify(updates.tools) : null)
  if (updates.outputFormat !== undefined) set('output_format', updates.outputFormat)
  if (updates.mode !== undefined) set('mode', updates.mode)
  if (updates.timezone !== undefined) set('timezone', updates.timezone)
  if (updates.channel !== undefined) set('channel', updates.channel)
  if (updates.scene !== undefined) set('scene', updates.scene)
  if (updates.targetId !== undefined) set('target_id', updates.targetId || null)
  if (updates.idempotencyKey !== undefined) set('idempotency_key', updates.idempotencyKey || null)
  if (updates.enabled !== undefined) set('enabled', updates.enabled ? 1 : 0)
  if (updates.status !== undefined) set('status', updates.status)
  if (updates.endTime !== undefined) set('end_time', updates.endTime ?? null)
  if (updates.nextRunAt !== undefined) set('next_run_at', updates.nextRunAt ?? null)
  if (updates.lastRunAt !== undefined) set('last_run_at', updates.lastRunAt ?? null)
  if (updates.lastRunStatus !== undefined) set('last_run_status', updates.lastRunStatus || null)
  if (updates.lastRunError !== undefined) set('last_run_error', updates.lastRunError || null)
  if (updates.runCount !== undefined) set('run_count', updates.runCount)
  if (updates.silent !== undefined) set('silent', updates.silent ? 1 : 0)
  if (updates.retryCount !== undefined) set('retry_count', updates.retryCount)

  if (fields.length === 0) return

  set('updated_at', Date.now())
  values.push(id)
  db.prepare(`UPDATE cron_tasks SET ${fields.join(', ')} WHERE id = ?`).run(...values)
}

/** 删除任务（同时删除关联日志/执行记录） */
export function deleteTask(id: string): void {
  db.prepare('DELETE FROM task_executions WHERE task_id = ?').run(id)
  db.prepare('DELETE FROM cron_logs WHERE task_id = ?').run(id)
  db.prepare('DELETE FROM cron_tasks WHERE id = ?').run(id)
}

// ============ 调度相关查询 ============

export function findDueTasks(now: number): CronTask[] {
  const rows = db.prepare(
    `SELECT * FROM cron_tasks
     WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
       AND (status IS NULL OR status NOT IN ('completed', 'expired'))`,
  ).all(now) as CronTaskRow[]
  return rows.map(rowToTask)
}

export function updateTaskRunResult(id: string, status: string, error?: string): void {
  const now = Date.now()
  db.prepare(`
    UPDATE cron_tasks SET
      last_run_at = ?,
      last_run_status = ?,
      last_run_error = ?,
      updated_at = ?
    WHERE id = ?
  `).run(now, status, error || null, now, id)
}

export function incrementRunCount(id: string): void {
  db.prepare('UPDATE cron_tasks SET run_count = run_count + 1 WHERE id = ?').run(id)
}

/** @deprecated 使用 updateTaskRunResult + incrementRunCount 代替 */
export function updateTaskRunInfo(id: string, status: string, error?: string): void {
  updateTaskRunResult(id, status, error)
  incrementRunCount(id)
}

/**
 * 活跃任务数量：仅统计 status 为 NULL（或非终态）的任务，
 * completed/expired 不再占用户额度。
 */
export function getUserTaskCount(userId: string): number {
  const result = db.prepare(`
    SELECT COUNT(*) AS count FROM cron_tasks
    WHERE user_id = ? AND (status IS NULL OR status NOT IN ('completed', 'expired'))
  `).get(userId) as { count: number }
  return result.count
}

// ============ 旧日志兼容 ============

export function addTaskLog(log: Omit<CronLog, 'id'>): void {
  db.prepare(`
    INSERT INTO cron_logs (task_id, user_id, status, result, error, duration, attempts, executed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    log.taskId,
    log.userId,
    log.status,
    log.result || null,
    log.error || null,
    log.duration || null,
    log.attempts,
    log.executedAt,
  )
}

/** 读取执行记录（新架构），保持 CronLog[] 形状 */
export function getTaskLogs(taskId: string, limit: number = 20): CronLog[] {
  const rows = db.prepare(`
    SELECT id, task_id, user_id, status, result, error, duration, attempts,
           COALESCE(completed_at, started_at, created_at) AS executed_at
    FROM task_executions
    WHERE task_id = ?
    ORDER BY executed_at DESC
    LIMIT ?
  `).all(taskId, limit) as CronLogRow[]
  return rows.map(rowToLog)
}

// ============ task_executions 表（新架构） ============

const TASK_EXECUTION_MIGRATION_COLUMNS: Array<{ name: string; ddl: string }> = [
  { name: 'started_at', ddl: 'INTEGER' },
  { name: 'completed_at', ddl: 'INTEGER' },
  { name: 'tools', ddl: 'TEXT' },
  { name: 'output_format', ddl: "TEXT DEFAULT 'text'" },
  { name: 'result', ddl: 'TEXT' },
  { name: 'error', ddl: 'TEXT' },
  { name: 'duration', ddl: 'INTEGER' },
  { name: 'attempts', ddl: 'INTEGER DEFAULT 0' },
  { name: 'max_retries', ddl: 'INTEGER DEFAULT 2' },
  { name: 'mode', ddl: "TEXT DEFAULT 'agent'" },
  { name: 'timezone', ddl: "TEXT DEFAULT 'Asia/Shanghai'" },
  { name: 'channel', ddl: "TEXT DEFAULT 'qqbot'" },
  { name: 'scene', ddl: "TEXT DEFAULT 'private'" },
  { name: 'target_id', ddl: 'TEXT' },
  { name: 'silent', ddl: 'INTEGER DEFAULT 0' },
]

export function initTaskExecutionsTable(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_executions (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      scheduled_at INTEGER NOT NULL,
      started_at INTEGER,
      completed_at INTEGER,
      status TEXT NOT NULL DEFAULT 'pending',
      schedule_type TEXT NOT NULL,
      task_name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      tools TEXT,
      output_format TEXT DEFAULT 'text',
      mode TEXT DEFAULT 'agent',
      timezone TEXT DEFAULT 'Asia/Shanghai',
      channel TEXT DEFAULT 'qqbot',
      scene TEXT DEFAULT 'private',
      target_id TEXT,
      silent INTEGER DEFAULT 0,
      result TEXT,
      error TEXT,
      duration INTEGER,
      attempts INTEGER DEFAULT 0,
      max_retries INTEGER DEFAULT 2,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (task_id) REFERENCES cron_tasks(id)
    );

    CREATE INDEX IF NOT EXISTS idx_task_executions_task_id ON task_executions(task_id);
    CREATE INDEX IF NOT EXISTS idx_task_executions_status ON task_executions(status);
    CREATE INDEX IF NOT EXISTS idx_task_executions_scheduled_at ON task_executions(scheduled_at);
    CREATE INDEX IF NOT EXISTS idx_task_executions_task_status ON task_executions(task_id, status);
  `)

  // 旧库补列后再建部分唯一索引
  const columns = db.pragma('table_info(task_executions)') as Array<{ name: string }>
  const existing = new Set(columns.map((col) => col.name))
  for (const col of TASK_EXECUTION_MIGRATION_COLUMNS) {
    if (!existing.has(col.name)) {
      db.exec(`ALTER TABLE task_executions ADD COLUMN ${col.name} ${col.ddl}`)
      console.log(`[Cron Store] task_executions 新增列: ${col.name}`)
    }
  }

  cleanupDuplicateActiveExecutions()

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_task_executions_single_active
      ON task_executions(task_id)
      WHERE status IN ('pending', 'running');
  `)

  console.log('[Cron Store] task_executions table initialized')
}

/** 在建立部分唯一索引前清理历史双 pending / 双 active 脏数据（幂等） */
export function cleanupDuplicateActiveExecutions(): number {
  const rawRows = db.prepare(`
    SELECT id, task_id, status, scheduled_at, created_at
    FROM task_executions
    WHERE status IN ('pending', 'running')
    ORDER BY task_id ASC,
             CASE status WHEN 'running' THEN 0 ELSE 1 END ASC,
             scheduled_at ASC,
             created_at ASC
  `).all() as Array<{
    id: string; task_id: string; status: string; scheduled_at: number; created_at: number
  }> | undefined
  if (!Array.isArray(rawRows)) return 0
  const rows = rawRows

  const kept = new Set<string>()
  let cancelled = 0
  const now = Date.now()
  for (const row of rows) {
    if (!kept.has(row.task_id)) {
      kept.add(row.task_id)
      continue
    }
    db.prepare(`
      UPDATE task_executions
      SET status = 'cancelled', completed_at = ?, error = ?
      WHERE id = ? AND status IN ('pending', 'running')
    `).run(now, JSON.stringify({ code: 'DUPLICATE_ACTIVE_CLEANUP', message: '迁移清理重复活跃执行' }), row.id)
    cancelled++
  }
  return cancelled
}

// ============ 执行记录快照刷新 ============

/**
 * 非调度字段更新后，把最新内容/路由快照刷到当前 pending 记录，避免旧快照执行。
 */
export function refreshPendingExecutionSnapshot(task: CronTask): number {
  const result = db.prepare(`
    UPDATE task_executions SET
      task_name = ?,
      prompt = ?,
      tools = ?,
      output_format = ?,
      mode = ?,
      timezone = ?,
      channel = ?,
      scene = ?,
      target_id = ?,
      silent = ?
    WHERE task_id = ? AND status = 'pending'
  `).run(
    task.name,
    task.prompt,
    task.tools ? JSON.stringify(task.tools) : null,
    task.outputFormat,
    task.mode,
    task.timezone,
    task.channel,
    task.scene,
    task.targetId ?? null,
    task.silent ? 1 : 0,
    task.id,
  )
  return result.changes
}
