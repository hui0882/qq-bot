/** 下节课/教学周算法边界单测（now 注入，全部本地时区） */
import { describe, it, expect } from 'vitest'
import { computeTeachingWeek, findNextClass, getDayCourses } from '@/lib/school/timetable/next-class'
import type { TimetableCourseRow } from '@/lib/school/timetable/store'

// 2026-09-07 是周一（第 1 教学周）
const START = '2026-09-07'

const course = (over: Partial<TimetableCourseRow> = {}): TimetableCourseRow => ({
  day_of_week: 1, slot: '1-2节', slot_start: 1, course_name: '高数',
  teacher: '张三', classroom: 'A101', weeks: [1], time_range: '08:00-09:40', ...over,
})

// 本地时区 Date 构造：new Date(2026, 8, 7, 10, 0) = 2026-09-07 10:00
const at = (m: number, d: number, hh = 0, mm = 0) => new Date(2026, m - 1, d, hh, mm)

describe('computeTeachingWeek', () => {
  it('第 1 周周一为第 1 周，周日仍第 1 周，下周一第 2 周', () => {
    expect(computeTeachingWeek(START, at(9, 7))).toBe(1)
    expect(computeTeachingWeek(START, at(9, 13))).toBe(1)
    expect(computeTeachingWeek(START, at(9, 14))).toBe(2)
  })
  it('学期开始前为非正数（由调用方兜底）', () => {
    expect(computeTeachingWeek(START, at(8, 30))).toBeLessThanOrEqual(0)
  })
})

describe('findNextClass', () => {
  it('当天未上课的下一节', () => {
    const courses = [
      course({ course_name: '已结束', time_range: '08:00-09:40' }),
      course({ course_name: '下一节', slot: '3-4节', slot_start: 3, time_range: '10:00-11:40' }),
    ]
    const r = findNextClass(START, courses, at(9, 7, 9, 50))!
    expect(r.course.course_name).toBe('下一节')
    expect(r.week).toBe(1)
    expect(r.start).toEqual(at(9, 7, 10, 0))
    expect(r.end).toEqual(at(9, 7, 11, 40))
  })

  it('当天课上完 → 明天第一节', () => {
    const courses = [
      course({ course_name: '周一课' }),
      course({ course_name: '周二课', day_of_week: 2, weeks: [1] }),
    ]
    const r = findNextClass(START, courses, at(9, 7, 20, 0))!
    expect(r.course.course_name).toBe('周二课')
    expect(r.start).toEqual(at(9, 8, 8, 0))
  })

  it('本周无课 → 下一周（跨周扫描）', () => {
    const courses = [course({ course_name: '第二周课', weeks: [2] })]
    const r = findNextClass(START, courses, at(9, 9, 20, 0))! // 第1周周三晚
    expect(r.course.course_name).toBe('第二周课')
    expect(r.week).toBe(2)
    expect(r.start).toEqual(at(9, 14, 8, 0))
  })

  it('单双周：第 1 周查不到双周课，第 2 周命中', () => {
    const odd = course({ course_name: '单周课', weeks: [1, 3] })
    const even = course({ course_name: '双周课', weeks: [2, 4], slot: '3-4节', slot_start: 3, time_range: '10:00-11:40' })
    // 第1周周一上午：单周课当天未开始（08:00 之前看，先命中当天第 1 节？——now 在 00:10，两节都在未来，取 slot 小的）
    const r1 = findNextClass(START, [odd, even], at(9, 7, 0, 10))!
    expect(r1.course.course_name).toBe('单周课')
    // 第1周周一 12:00（单周课已结束，双周课本周不存在）→ 第 2 周双周课
    const r2 = findNextClass(START, [odd, even], at(9, 7, 12, 0))!
    expect(r2.course.course_name).toBe('双周课')
    expect(r2.week).toBe(2)
    expect(r2.start).toEqual(at(9, 14, 10, 0))
  })

  it('学期课程全部结束 → null', () => {
    const r = findNextClass(START, [course()], at(9, 15, 12, 0)) // 第 2 周周二，课只在第 1 周
    expect(r).toBeNull()
  })

  it('time_range 不可解析的课程今天被跳过，明天正常命中', () => {
    const unknown = course({ course_name: '时间未知课', time_range: null })
    const tomorrow = course({ course_name: '明天课', day_of_week: 2 })
    const r = findNextClass(START, [unknown, tomorrow], at(9, 7, 9, 0))!
    expect(r.course.course_name).toBe('明天课')
    const r2 = findNextClass(START, [unknown, course({ course_name: '后天课', day_of_week: 3 })], at(9, 8, 9, 0))!
    expect(r2.course.course_name).toBe('后天课')
  })
})

describe('getDayCourses', () => {
  it('按日期过滤星期与周次（单双周生效）', () => {
    const courses = [
      course({ course_name: '单周课', weeks: [1] }),
      course({ course_name: '双周课', weeks: [2], slot: '3-4节', slot_start: 3 }),
    ]
    // 9/7 第 1 周周一
    const d1 = getDayCourses(START, courses, at(9, 7))
    expect(d1.map((c) => c.course_name)).toEqual(['单周课'])
    // 9/14 第 2 周周一
    const d2 = getDayCourses(START, courses, at(9, 14))
    expect(d2.map((c) => c.course_name)).toEqual(['双周课'])
  })
})
