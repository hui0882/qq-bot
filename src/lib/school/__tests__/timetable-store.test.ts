/** school_timetable(_meta) CRUD 单测（内存库） */
import Database from 'better-sqlite3'
import { describe, it, expect, beforeEach } from 'vitest'

;(globalThis as unknown as { __db?: Database.Database }).__db = new Database(':memory:')

import { db, initDatabase } from '@/lib/db'
import {
  replaceTimetable, getTimetable, upsertMeta, getMeta, getActiveTerm,
  type TimetableCourseRow,
} from '@/lib/school/timetable/store'

initDatabase()

const row = (over: Partial<TimetableCourseRow> = {}): TimetableCourseRow => ({
  day_of_week: 1, slot: '1-2节', slot_start: 1, course_name: '高等数学',
  teacher: '张三', classroom: 'A101', weeks: [1, 3, 5], time_range: '08:00-09:40',
  ...over,
})

beforeEach(() => {
  db.exec("DELETE FROM school_timetable; DELETE FROM school_timetable_meta")
})

describe('replaceTimetable / getTimetable', () => {
  it('写入并按星期/节次排序读出，weeks 反序列化', () => {
    replaceTimetable('u1', '2026-2027-1', [
      row({ day_of_week: 2, slot: '3-4节', slot_start: 3, course_name: 'B课' }),
      row(),
    ])
    const rows = getTimetable('u1', '2026-2027-1')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ course_name: '高等数学', day_of_week: 1, weeks: [1, 3, 5] })
    expect(rows[1].course_name).toBe('B课')
  })

  it('重复导入幂等（先清后写，无重复）', () => {
    replaceTimetable('u1', '2026-2027-1', [row(), row({ slot_start: 3, slot: '3-4节', course_name: 'B课' })])
    replaceTimetable('u1', '2026-2027-1', [row()])
    expect(getTimetable('u1', '2026-2027-1')).toHaveLength(1)
  })

  it('同槽多门课（单双周互斥）各占一行', () => {
    replaceTimetable('u1', '2026-2027-1', [
      row({ course_name: '单周课', weeks: [1, 3] }),
      row({ course_name: '双周课', weeks: [2, 4] }),
    ])
    expect(getTimetable('u1', '2026-2027-1')).toHaveLength(2)
  })

  it('用户与学期隔离', () => {
    replaceTimetable('u1', '2026-2027-1', [row()])
    expect(getTimetable('u2', '2026-2027-1')).toHaveLength(0)
    expect(getTimetable('u1', '2025-2026-2')).toHaveLength(0)
  })
})

describe('meta / active 学期', () => {
  it('upsert + active 切换互斥', () => {
    upsertMeta('u1', '2025-2026-2', '2026-02-23', true)
    expect(getActiveTerm('u1')).toBe('2025-2026-2')
    upsertMeta('u1', '2026-2027-1', '2026-09-07', true)
    expect(getActiveTerm('u1')).toBe('2026-2027-1')
    const old = getMeta('u1', '2025-2026-2')!
    expect(old.active).toBe(false)
    expect(old.term_start_date).toBe('2026-02-23')
  })
  it('term_start_date 传 null 不清空已存开学日期（教学历瞬态失败保护）', () => {
    upsertMeta('u1', '2026-2027-1', '2026-09-07', true)
    upsertMeta('u1', '2026-2027-1', null, true)
    expect(getMeta('u1', '2026-2027-1')?.term_start_date).toBe('2026-09-07')
    upsertMeta('u1', '2026-2027-1', '2026-03-02', false)
    expect(getMeta('u1', '2026-2027-1')?.term_start_date).toBe('2026-03-02')
  })
  it('无 active 返回 null', () => {
    expect(getActiveTerm('nobody')).toBeNull()
    expect(getMeta('nobody', 'x')).toBeNull()
  })
})
