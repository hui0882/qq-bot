/**
 * cron_tasks status 终态列 —— store 层单元测试
 *
 * 覆盖（Spec 第 8 章 TC-STATE / TC-REPAIR 的 store 层断言）：
 * - updateTask 支持 status: 'completed' | 'expired' | null（null 清空）/ undefined（不动）
 * - rowToTask 正确映射 status
 * - initCronTables 在旧库（无 status 列）上可补列
 *
 * 隔离方案：全局单例 __db 指向内存 SQLite，真实执行建表/迁移/CRUD。
 */

import Database from 'better-sqlite3'
import { describe, it, expect } from 'vitest'

// 必须在任何 db 访问前设置内存数据库单例
;(globalThis as unknown as { __db?: Database.Database }).__db = new Database(':memory:')

import { db } from '../../db'
import { initCronTables, createTask, getTask, updateTask } from '../store'
import type { CronTask } from '../types'

// 建表（含迁移）
initCronTables()

/** 创建一个任务并返回 */
function createTestTask(name: string): CronTask {
  return createTask({
    userId: '10001',
    name,
    schedule: 'every 1h',
    prompt: '测试提示词',
  })
}

describe('cron_tasks status 终态列（store 层）', () => {
  it('TC-STATE-001: updateTask(id, {status:"completed"}) 后 getTask 返回 status="completed"', () => {
    const task = createTestTask('单次任务')
    updateTask(task.id, { status: 'completed' })

    const updated = getTask(task.id)
    expect(updated).not.toBeNull()
    expect(updated!.status).toBe('completed')
  })

  it('updateTask(id, {status:"expired"}) 后 getTask 返回 status="expired"', () => {
    const task = createTestTask('过期任务')
    updateTask(task.id, { status: 'expired' })

    const updated = getTask(task.id)
    expect(updated).not.toBeNull()
    expect(updated!.status).toBe('expired')
  })

  it('updateTask(id, {status:null}) 清空 status（重新激活语义，TC-STATE-007 store 层）', () => {
    const task = createTestTask('已完成任务')
    updateTask(task.id, { status: 'completed' })
    expect(getTask(task.id)!.status).toBe('completed')

    // 传 null：清空列
    updateTask(task.id, { status: null })
    expect(getTask(task.id)!.status).toBeUndefined()
  })

  it('TC-STATE-007: 修改已完成任务的调度 → status 清空重新激活（真实 DB 全字段重建流）', () => {
    // 模拟 updateScheduledTask 改调度时的重建写入：新调度字段 + status:null + nextRunAt 重算
    const task = createTestTask('已完成待重新激活')
    updateTask(task.id, { status: 'completed' })
    expect(getTask(task.id)!.status).toBe('completed')

    const newNextRunSec = Math.floor(Date.now() / 1000) + 3600
    updateTask(task.id, {
      scheduleRaw: 'at 2026-09-06T10:00',
      scheduleType: 'at',
      scheduleAt: newNextRunSec,
      scheduleCron: undefined,
      scheduleInterval: undefined,
      nextRunAt: newNextRunSec * 1000,
      status: null, // 清空终态（completed/expired → 重新激活）
    })

    const reactivated = getTask(task.id)!
    expect(reactivated.status).toBeUndefined() // 终态已清空
    expect(reactivated.scheduleType).toBe('at')
    expect(reactivated.scheduleAt).toBe(newNextRunSec)
    expect(reactivated.scheduleCron).toBeUndefined()
    expect(reactivated.scheduleInterval).toBeUndefined()
    expect(reactivated.nextRunAt).toBe(newNextRunSec * 1000)
  })

  it('updateTask 不传 status（undefined）时不改动现有 status', () => {
    const task = createTestTask('不受影响任务')
    updateTask(task.id, { status: 'completed' })

    // 更新其他字段，status 为 undefined（不动）
    updateTask(task.id, { name: '改名后的任务' })

    const updated = getTask(task.id)
    expect(updated!.name).toBe('改名后的任务')
    expect(updated!.status).toBe('completed')
  })

  it('rowToTask 正确映射 status 列（completed / expired / NULL）', () => {
    const completed = createTestTask('映射completed')
    updateTask(completed.id, { status: 'completed' })
    expect(getTask(completed.id)!.status).toBe('completed')

    const expired = createTestTask('映射expired')
    updateTask(expired.id, { status: 'expired' })
    expect(getTask(expired.id)!.status).toBe('expired')

    const active = createTestTask('映射NULL')
    expect(getTask(active.id)!.status).toBeUndefined()
  })

  it('迁移：旧库（无 status 列）调用 initCronTables 后补列且数据保留', () => {
    // 模拟上一版本的 cron_tasks 表结构（仅缺 status 列，其余列齐全——生产旧库实际形态）
    db.exec('DROP TABLE cron_tasks')
    db.exec(`
      CREATE TABLE cron_tasks (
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
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_run_status TEXT,
        last_run_error TEXT,
        run_count INTEGER DEFAULT 0,
        silent INTEGER DEFAULT 0,
        retry_count INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `)
    db.prepare(`
      INSERT INTO cron_tasks (id, user_id, name, schedule_raw, schedule_type, prompt, enabled, run_count, silent, retry_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, 0, 0, 0, ?, ?)
    `).run('legacy-task', '10001', '旧库任务', 'every 1h', 'every', '提示词', 111, 222)

    // 触发迁移
    initCronTables()

    const columns = db.pragma('table_info(cron_tasks)') as Array<{ name: string }>
    expect(columns.some((col) => col.name === 'status')).toBe(true)

    // 旧数据保留且 status 为 NULL（进行中）
    const row = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get('legacy-task') as {
      id: string
      status: string | null
    }
    expect(row.id).toBe('legacy-task')
    expect(row.status).toBeNull()
  })

  it('迁移幂等：重复调用 initCronTables 不抛错且 status 列存在', () => {
    expect(() => initCronTables()).not.toThrow()
    expect(() => initCronTables()).not.toThrow()

    const columns = db.pragma('table_info(cron_tasks)') as Array<{ name: string }>
    expect(columns.filter((col) => col.name === 'status').length).toBe(1)
  })
})
