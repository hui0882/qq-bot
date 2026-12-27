/**
 * 旧库平滑迁移：幂等 ALTER TABLE 补列 + 保留旧数据 + 清理重复 active + 建立部分唯一索引
 */

import Database from 'better-sqlite3'
import { describe, it, expect, beforeAll } from 'vitest'

;(globalThis as unknown as { __db?: Database.Database }).__db = new Database(':memory:')

import { db } from '../../db'
import { initCronTables, rowToTask } from '../store'

beforeAll(() => {
  db.pragma('foreign_keys = OFF')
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
    );
    CREATE TABLE task_executions (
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
      result TEXT,
      error TEXT,
      duration INTEGER,
      attempts INTEGER DEFAULT 0,
      max_retries INTEGER DEFAULT 2,
      created_at INTEGER NOT NULL
    );
  `)
  db.prepare(`
    INSERT INTO cron_tasks (
      id, user_id, name, description, schedule_raw, schedule_type,
      schedule_cron, schedule_interval, schedule_at, prompt, tools,
      output_format, enabled, next_run_at, run_count, silent, retry_count,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0, 0, 0, ?, ?)
  `).run(
    'legacy-task', 'legacy-user', '旧任务', '描述', 'every 10m', 'every',
    null, 600, null, '旧提示词', '["query_homework"]',
    'text', 1234567890, 111, 222,
  )
  // 模拟旧版本并发生成的两条 pending（部分唯一索引建立前）
  const insertExec = db.prepare(`
    INSERT INTO task_executions (
      id, task_id, user_id, scheduled_at, status, schedule_type,
      task_name, prompt, tools, output_format, attempts, max_retries, created_at
    ) VALUES (?, 'legacy-task', 'legacy-user', ?, 'pending', 'interval', '旧任务', '旧提示词', NULL, 'text', 0, 2, ?)
  `)
  insertExec.run('dup-1', 1234567890, 100)
  insertExec.run('dup-2', 1234568890, 200)
})

describe('v2 旧库迁移', () => {
  it('幂等补齐 cron_tasks/task_executions 新列，旧数据零丢失', () => {
    initCronTables()

    const taskCols = (db.pragma('table_info(cron_tasks)') as Array<{ name: string }>).map((c) => c.name)
    for (const col of ['mode', 'timezone', 'channel', 'scene', 'target_id', 'idempotency_key', 'status']) {
      expect(taskCols).toContain(col)
    }
    const execCols = (db.pragma('table_info(task_executions)') as Array<{ name: string }>).map((c) => c.name)
    for (const col of ['mode', 'timezone', 'channel', 'scene', 'target_id', 'silent', 'duration']) {
      expect(execCols).toContain(col)
    }

    const row = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get('legacy-task') as Record<string, any>
    expect(row.name).toBe('旧任务')
    expect(row.prompt).toBe('旧提示词')
    expect(row.mode).toBe('agent')
    expect(row.timezone).toBe('Asia/Shanghai')
    expect(row.channel).toBe('qqbot')
    expect(row.scene).toBe('private')

    const migrated = rowToTask(row as never)
    expect(migrated.tools).toEqual(['query_homework'])
    expect(migrated.mode).toBe('agent')
    expect(migrated.timezone).toBe('Asia/Shanghai')
  })

  it('建立部分唯一索引前清理历史双 pending；索引随后由 SQLite 强制生效', () => {
    const rows = db.prepare(`
      SELECT id, status, error FROM task_executions WHERE task_id = 'legacy-task' ORDER BY created_at ASC
    `).all() as Array<{ id: string; status: string; error: string | null }>
    const active = rows.filter((r) => r.status === 'pending' || r.status === 'running')
    expect(active).toHaveLength(1)
    expect(rows.filter((r) => r.status === 'cancelled')).toHaveLength(1)
    expect(rows.find((r) => r.status === 'cancelled')!.error).toContain('DUPLICATE_ACTIVE_CLEANUP')

    const idx = db.prepare(`
      SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_task_executions_single_active'
    `).get() as { name: string; sql: string } | undefined
    expect(idx).toBeDefined()
    expect(idx!.sql).toContain("WHERE status IN ('pending', 'running')")

    expect(() => {
      db.prepare(`
        INSERT INTO task_executions (
          id, task_id, user_id, scheduled_at, status, schedule_type,
          task_name, prompt, output_format, attempts, max_retries, created_at
        ) VALUES ('dup-3', 'legacy-task', 'legacy-user', ?, 'pending', 'interval', '旧任务', '旧提示词', 'text', 0, 2, ?)
      `).run(Date.now(), Date.now())
    }).toThrow(/UNIQUE/)
  })

  it('重复调用迁移幂等，不抛错且不重复加列', () => {
    expect(() => initCronTables()).not.toThrow()
    expect(() => initCronTables()).not.toThrow()
    const taskCols = db.pragma('table_info(cron_tasks)') as Array<{ name: string }>
    expect(taskCols.filter((c) => c.name === 'mode')).toHaveLength(1)
  })
})
