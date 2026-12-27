/**
 * 定时任务引擎 - 数据库行转任务定义（共享）
 *
 * cron_tasks 行 → engine Task 的统一转换，供引擎调度器、finalize 收尾、
 * API 路由共用，避免多处拷贝产生行为漂移。
 *
 * 单位约定：
 * - Task.schedule.at / row.schedule_at：秒（引擎内部）
 * - Task.scheduleAt / Task.nextRunAt / Task.lastRunAt / row.end_time：毫秒（前端消费）
 */

import type { Task, ScheduleConfig } from './types'
import { normalizeScheduleAtSeconds } from './units'
import { DEFAULT_TIMEZONE } from '../types'

/** cron_tasks 表行结构（SELECT * 的 snake_case 形状） */
export interface CronTaskDbRow {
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
  mode?: string | null
  timezone?: string | null
  channel?: string | null
  scene?: string | null
  target_id?: string | null
  idempotency_key?: string | null
  created_at: number
  updated_at: number
}

/**
 * 数据库行转 Task
 *
 * 同时携带引擎调度用的 ScheduleConfig 与前端消费的旧格式字段，
 * 调用方按需取用。
 */
export function rowToEngineTask(row: CronTaskDbRow): Task {
  const scheduleAtSeconds = normalizeScheduleAtSeconds(row.schedule_at)

  let schedule: ScheduleConfig

  switch (row.schedule_type) {
    case 'at':
      schedule = { type: 'oneTime', at: scheduleAtSeconds }
      break
    case 'every':
      schedule = { type: 'interval', interval: row.schedule_interval || undefined }
      break
    case 'cron':
    default:
      schedule = { type: 'cron', expression: row.schedule_cron || row.schedule_raw }
      break
  }

  let tools: string[] | undefined
  if (row.tools) {
    try {
      const parsed = JSON.parse(row.tools)
      if (Array.isArray(parsed)) tools = parsed.map(String)
    } catch { /* 旧脏数据忽略，不阻塞任务读取 */ }
  }

  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    description: row.description || undefined,
    schedule,
    scheduleRaw: row.schedule_raw,
    prompt: row.prompt,
    tools,
    outputFormat: (row.output_format as 'text' | 'voice') || 'text',
    enabled: row.enabled === 1,
    status: (row.status as 'completed' | 'expired') || undefined,
    endTime: row.end_time || undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // ===== 旧格式字段（前端消费，时间戳一律毫秒） =====
    scheduleType: row.schedule_type as 'at' | 'every' | 'cron',
    scheduleCron: row.schedule_cron || undefined,
    scheduleInterval: row.schedule_interval || undefined,
    scheduleAt: scheduleAtSeconds ? scheduleAtSeconds * 1000 : undefined,
    nextRunAt: row.next_run_at || undefined,
    lastRunAt: row.last_run_at || undefined,
    lastRunStatus: row.last_run_status || undefined,
    lastRunError: row.last_run_error || undefined,
    runCount: row.run_count || 0,
    silent: row.silent === 1,
    mode: row.mode === 'reminder' ? 'reminder' : 'agent',
    timezone: row.timezone || DEFAULT_TIMEZONE,
    channel: row.channel === 'napcat' ? 'napcat' : 'qqbot',
    scene: row.scene === 'group' ? 'group' : 'private',
    targetId: row.target_id || undefined,
  }
}
