/**
 * school_timetable / school_timetable_meta / school_sessions 建表单测
 * 隔离方案：全局单例 __db 指向内存 SQLite（与 db-migration.test.ts 相同模式）
 */
import Database from 'better-sqlite3'
import { describe, it, expect } from 'vitest'

;(globalThis as unknown as { __db?: Database.Database }).__db = new Database(':memory:')

import { db, initDatabase } from '@/lib/db'

function tableNames(): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name)
}

describe('school 新增三表', () => {
  it('initDatabase 后三张新表存在', () => {
    initDatabase()
    const names = tableNames()
    expect(names).toContain('school_timetable')
    expect(names).toContain('school_timetable_meta')
    expect(names).toContain('school_sessions')
  })

  it('重复 initDatabase 幂等', () => {
    expect(() => initDatabase()).not.toThrow()
  })

  it('同天同槽同名课允许两行（同名课拆半学期）', () => {
    const now = Date.now()
    const insert = db.prepare(
      `INSERT INTO school_timetable (user_id, term, day_of_week, slot, slot_start, course_name, teacher, classroom, weeks, time_range, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    insert.run('u1', '2026-2027-1', 1, '1-2节', 1, '高等数学', '张三', 'A101', '[1,3]', '08:00-09:40', now, now)
    insert.run('u1', '2026-2027-1', 1, '1-2节', 1, '高等数学', '李四', 'B202', '[16,18]', '08:00-09:40', now, now)
    const c = db.prepare(
      "SELECT COUNT(*) AS c FROM school_timetable WHERE user_id = 'u1' AND term = '2026-2027-1'",
    ).get() as { c: number }
    expect(c.c).toBe(2)
  })
})
