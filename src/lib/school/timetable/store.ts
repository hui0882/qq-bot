// src/lib/school/timetable/store.ts
// 课表存储 — school_timetable(_meta) CRUD（规范化行存储，weeks 为 JSON 数组文本）

import { db } from '@/lib/db'

export interface TimetableCourseRow {
  day_of_week: number
  slot: string
  slot_start: number
  course_name: string
  teacher: string | null
  classroom: string | null
  weeks: number[]
  time_range: string | null
}

export interface TimetableMeta {
  term: string
  term_start_date: string | null
  active: boolean
}

const now = () => Date.now()

/** 事务内先清后写（幂等导入） */
export function replaceTimetable(userId: string, term: string, rows: TimetableCourseRow[]): void {
  const insert = db.prepare(
    `INSERT INTO school_timetable (user_id, term, day_of_week, slot, slot_start, course_name, teacher, classroom, weeks, time_range, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const clear = db.prepare('DELETE FROM school_timetable WHERE user_id = ? AND term = ?')
  db.transaction(() => {
    clear.run(userId, term)
    const ts = now()
    for (const r of rows) {
      insert.run(userId, term, r.day_of_week, r.slot, r.slot_start, r.course_name,
        r.teacher, r.classroom, JSON.stringify(r.weeks), r.time_range, ts, ts)
    }
  })()
}

export function getTimetable(userId: string, term: string): TimetableCourseRow[] {
  const rows = db.prepare(
    'SELECT day_of_week, slot, slot_start, course_name, teacher, classroom, weeks, time_range FROM school_timetable WHERE user_id = ? AND term = ? ORDER BY day_of_week, slot_start',
  ).all(userId, term) as { day_of_week: number; slot: string; slot_start: number; course_name: string; teacher: string | null; classroom: string | null; weeks: string; time_range: string | null }[]
  return rows.map((r) => ({ ...r, weeks: JSON.parse(r.weeks) as number[] }))
}

export function upsertMeta(userId: string, term: string, termStartDate: string | null, active: boolean): void {
  db.transaction(() => {
    db.prepare(
      `INSERT INTO school_timetable_meta (user_id, term, term_start_date, active, imported_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id, term) DO UPDATE SET term_start_date = COALESCE(?, term_start_date), active = ?, imported_at = ?`,
    ).run(userId, term, termStartDate, active ? 1 : 0, now(), termStartDate, active ? 1 : 0, now())
    if (active) {
      db.prepare('UPDATE school_timetable_meta SET active = 0 WHERE user_id = ? AND term != ?').run(userId, term)
    }
  })()
}

export function getMeta(userId: string, term: string): TimetableMeta | null {
  const r = db.prepare('SELECT term, term_start_date, active FROM school_timetable_meta WHERE user_id = ? AND term = ?')
    .get(userId, term) as { term: string; term_start_date: string | null; active: number } | undefined
  return r ? { term: r.term, term_start_date: r.term_start_date, active: r.active === 1 } : null
}

export function getActiveTerm(userId: string): string | null {
  const r = db.prepare('SELECT term FROM school_timetable_meta WHERE user_id = ? AND active = 1').get(userId) as { term: string } | undefined
  return r?.term ?? null
}
