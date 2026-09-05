// src/lib/school/timetable/next-class.ts
// 下节课/按天课表计算 — 纯函数（now 由调用方注入，便于测试与复用）
// 时区约定：全部使用本地时间；termStartDate 为 'YYYY-MM-DD'，手工解析避免 UTC 偏移。

import type { TimetableCourseRow } from './store'

/** 'YYYY-MM-DD' → 本地零点 Date */
function localMidnight(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(y, m - 1, d)
}

/** 当前教学周（第 1 周从 termStartDate 即周一开始算）；学期开始前返回非正数 */
export function computeTeachingWeek(termStartDate: string, date: Date): number {
  const start = localMidnight(termStartDate).getTime()
  const today = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  return Math.floor((today - start) / (7 * 86400000)) + 1
}

export function parseTimeRange(timeRange: string | null): { start: string; end: string } | null {
  if (!timeRange) return null
  const m = timeRange.trim().match(/^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/)
  return m ? { start: m[1], end: m[2] } : null
}

function hhmmToDate(base: Date, hhmm: string): Date {
  const [h, mi] = hhmm.split(':').map(Number)
  return new Date(base.getFullYear(), base.getMonth(), base.getDate(), h, mi)
}

/** 某周某天该课程的上/下课时间（time_range 缺失时 end 为 null） */
export function classStartEnd(termStartDate: string, course: TimetableCourseRow, week: number): { start: Date; end: Date | null } {
  const dayDate = new Date(localMidnight(termStartDate).getTime() + ((week - 1) * 7 + (course.day_of_week - 1)) * 86400000)
  const tr = parseTimeRange(course.time_range)
  return {
    start: tr ? hhmmToDate(dayDate, tr.start) : dayDate,
    end: tr ? hhmmToDate(dayDate, tr.end) : null,
  }
}

/**
 * 找下一节课：从当前教学周（含）逐周向后扫描，直到数据中最大周次。
 * 当前周内只接受：今天且（结束时间 > now 的课程）或 今天之后的课程。
 * time_range 不可解析的课程在「今天」判断中跳过（明天起正常命中）。
 */
export function findNextClass(
  termStartDate: string,
  courses: TimetableCourseRow[],
  now: Date,
): { course: TimetableCourseRow; week: number; start: Date; end: Date | null } | null {
  if (courses.length === 0) return null
  const maxWeek = Math.max(...courses.flatMap((c) => c.weeks))
  const currentWeek = computeTeachingWeek(termStartDate, now)
  const todayDow = now.getDay() === 0 ? 7 : now.getDay()
  for (let week = Math.max(currentWeek, 1); week <= maxWeek; week++) {
    const isCurrentWeek = week === currentWeek
    const days = isCurrentWeek
      ? Array.from({ length: 7 - todayDow + 1 }, (_, i) => todayDow + i)
      : [1, 2, 3, 4, 5, 6, 7]
    for (const dow of days) {
      const isToday = isCurrentWeek && dow === todayDow
      const candidates = courses
        .filter((c) => c.day_of_week === dow && c.weeks.includes(week))
        .sort((a, b) => a.slot_start - b.slot_start)
      for (const c of candidates) {
        if (isToday) {
          const tr = parseTimeRange(c.time_range)
          if (!tr) continue // 今天的时间未知，跳过
          const end = classStartEnd(termStartDate, c, week).end
          if (end && end.getTime() <= now.getTime()) continue // 已下课
        }
        const { start, end } = classStartEnd(termStartDate, c, week)
        return { course: c, week, start, end }
      }
    }
  }
  return null
}

/** 某日期的课表（按教学周 weeks 过滤，按节次排序） */
export function getDayCourses(termStartDate: string, courses: TimetableCourseRow[], date: Date): TimetableCourseRow[] {
  const week = computeTeachingWeek(termStartDate, date)
  const dow = date.getDay() === 0 ? 7 : date.getDay()
  return courses
    .filter((c) => c.day_of_week === dow && c.weeks.includes(week))
    .sort((a, b) => a.slot_start - b.slot_start)
}
