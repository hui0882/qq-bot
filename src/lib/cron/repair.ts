/**
 * 定时任务系统 - 启动时数据修复（幂等）
 *
 * 引擎启动时执行一次，修复历史遗留数据（Spec 4.4）：
 *
 * 1. schedule_type 错标修正：从专属字段反推（多字段混杂时优先级 at > every > cron）：
 *    - schedule_at 非空 → 'at'
 *    - 否则 schedule_interval 非空 → 'every'
 *    - 否则 schedule_cron 非空 → 'cron'
 *    - 全空 → 不动 + 告警日志 cron.repair { level:'warn', reason:'no_schedule_fields' }
 *
 * 2. 单次（at）任务终态补标：
 *    - 已过目标时间且存在成功执行记录（task_executions）→ status='completed'
 *    - 已过目标时间且从未执行 → status='expired'
 *
 * 3. 间隔（every）任务：已过 end_time → status='expired'
 *
 * 每条实际修正打日志 cron.repair { taskId, fix }；无修正时静默（除 warn）。
 * 幂等保证：类型修正仅在反推结果 ≠ 当前值时写入；status 已有值（终态）不再补标。
 */

import { db } from '../db'
import { logger } from '../logger'
import { normalizeScheduleAtSeconds } from './engine/units'
import type { CronTaskDbRow } from './engine/row-to-task'

/**
 * 执行启动数据修复（幂等，可安全重复调用）
 *
 * @returns 实际修正条数
 */
export function repairCronTasks(): number {
  const now = Date.now()
  const rows = db.prepare('SELECT * FROM cron_tasks').all() as unknown as CronTaskDbRow[]
  let fixCount = 0

  for (const row of rows) {
    // ---- 1. schedule_type 反推修正 ----
    const derivedType = row.schedule_at
      ? 'at'
      : row.schedule_interval
        ? 'every'
        : row.schedule_cron
          ? 'cron'
          : null

    if (!derivedType) {
      // 专属字段全缺：保持原样 + 告警
      logger.logSystem('cron.repair', {
        taskId: row.id,
        level: 'warn',
        reason: 'no_schedule_fields',
        scheduleType: row.schedule_type,
      })
      continue
    }

    if (derivedType !== row.schedule_type) {
      db.prepare(
        'UPDATE cron_tasks SET schedule_type = ?, updated_at = ? WHERE id = ?',
      ).run(derivedType, Date.now(), row.id)
      logger.logSystem('cron.repair', {
        taskId: row.id,
        fix: `schedule_type: ${row.schedule_type} -> ${derivedType}`,
      })
      fixCount++
      row.schedule_type = derivedType
    }

    // ---- 已终态的任务不再补标（幂等） ----
    if (row.status) continue

    // ---- 2. 单次任务终态补标 ----
    if (row.schedule_type === 'at') {
      const atSec = normalizeScheduleAtSeconds(row.schedule_at)
      if (atSec && atSec * 1000 < now) {
        const successCount = countExecutions(row.id, 'success')
        if (successCount > 0) {
          db.prepare(
            'UPDATE cron_tasks SET status = ?, updated_at = ? WHERE id = ?',
          ).run('completed', Date.now(), row.id)
          logger.logSystem('cron.repair', {
            taskId: row.id,
            fix: 'status: NULL -> completed (one_time_past_with_success)',
          })
          fixCount++
        } else if (countExecutions(row.id) === 0) {
          db.prepare(
            'UPDATE cron_tasks SET status = ?, updated_at = ? WHERE id = ?',
          ).run('expired', Date.now(), row.id)
          logger.logSystem('cron.repair', {
            taskId: row.id,
            fix: 'status: NULL -> expired (one_time_past_never_executed)',
          })
          fixCount++
        }
        // 有执行记录但无成功：跳过补标，由运行链路回写终态——
        // 重试耗尽（failed）由 finalize 回写 expired（reason=one_time_failed）；
        // 宕机遗留的过期 pending 由恢复流程 markSkipped 后回写 expired（reason=missed_skip）。此处不动
      }
      continue
    }

    // ---- 3. 间隔任务 endTime 补标 ----
    if (row.schedule_type === 'every' && row.end_time && row.end_time < now) {
      db.prepare(
        'UPDATE cron_tasks SET status = ?, updated_at = ? WHERE id = ?',
      ).run('expired', Date.now(), row.id)
      logger.logSystem('cron.repair', {
        taskId: row.id,
        fix: 'status: NULL -> expired (interval_past_end_time)',
      })
      fixCount++
    }
  }

  return fixCount
}

/** 统计任务的执行记录数（可按状态过滤） */
function countExecutions(taskId: string, status?: 'success'): number {
  const row = status
    ? (db.prepare(
        "SELECT COUNT(*) AS c FROM task_executions WHERE task_id = ? AND status = 'success'",
      ).get(taskId) as { c: number })
    : (db.prepare(
        'SELECT COUNT(*) AS c FROM task_executions WHERE task_id = ?',
      ).get(taskId) as { c: number })
  return row.c
}
