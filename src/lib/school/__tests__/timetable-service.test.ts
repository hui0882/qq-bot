/** 导入/下节课/按天查询服务单测（mock cas 层 + 内存库） */
import Database from 'better-sqlite3'
import { describe, it, expect, vi, beforeEach } from 'vitest'

;(globalThis as unknown as { __db?: Database.Database }).__db = new Database(':memory:')

import { initDatabase, db } from '@/lib/db'
import { StageError } from '@/lib/school/cas/errors'

initDatabase()

// ---- mock cas 层（auth.login / schedule-core.fetchSchedule）+ 屏蔽 config 门 ----
const loginMock = vi.hoisted(() => vi.fn())
const fetchScheduleMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/school/cas/auth', () => ({ login: loginMock }))
vi.mock('@/lib/school/cas/schedule-core', () => ({ fetchSchedule: fetchScheduleMock }))
vi.mock('@/lib/school/service', () => ({ checkServiceEnabled: () => {} }))

import { saveCredentials } from '@/lib/school/credentials'
import type { ScheduleResult } from '@/lib/school/cas/schedule-core'
import { importSchedule, queryNextClass, queryScheduleDay, scheduleToRows } from '@/lib/school/timetable/service'
import { getTimetable, getMeta, getActiveTerm } from '@/lib/school/timetable/store'

const U = '10001'
const TERM = '2026-2027-1'
const START = '2026-09-07'

// 课表结果：周一 1-2节 高数（每周），周二 3-4节 英语（单周）
const schedResult = (term = TERM): ScheduleResult => ({
  term,
  term_start_date: START,
  remark: ['实习备注'],
  days: {
    周一: { index: 1, sections: [{ slot: '1-2节', section_no: [1, 2], label: null, time: '08:00-09:40', courses: [{ name: '高等数学', teacher: '张三', classroom: 'A101', section: '1-2', weeks_spec: '1-16(周)', parity: 'all', parity_label: '每周', weeks: [1, 2], week_range: [1, 2] }] }] },
    周二: { index: 2, sections: [{ slot: '3-4节', section_no: [3, 4], label: null, time: '10:00-11:40', courses: [{ name: '大学英语', teacher: '李四', classroom: 'B202', section: '3-4', weeks_spec: '1-16(单周)', parity: 'odd', parity_label: '单周', weeks: [1, 3], week_range: [1, 3] }] }] },
    周三: { index: 3, sections: [] }, 周四: { index: 4, sections: [] }, 周五: { index: 5, sections: [] },
    周六: { index: 6, sections: [] }, 周日: { index: 7, sections: [] },
  },
})

beforeEach(() => {
  loginMock.mockReset().mockRejectedValue(new StageError('LOGIN_FAILED', '不应登录'))
  fetchScheduleMock.mockReset()
  db.exec("DELETE FROM school_timetable; DELETE FROM school_timetable_meta; DELETE FROM school_sessions; DELETE FROM school_credentials")
})

describe('scheduleToRows', () => {
  it('ScheduleResult → 行数组（星期/节次/weeks 平铺）', () => {
    const rows = scheduleToRows(TERM, schedResult())
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ day_of_week: 1, slot: '1-2节', slot_start: 1, course_name: '高等数学', weeks: [1, 2], time_range: '08:00-09:40' })
    expect(rows[1]).toMatchObject({ day_of_week: 2, course_name: '大学英语', weeks: [1, 3] })
  })
})

describe('importSchedule', () => {
  it('未绑定账号 → 提示 /set-config', async () => {
    const r = await importSchedule(U)
    expect(r.success).toBe(false)
    expect(r.message).toContain('/set-config')
    expect(fetchScheduleMock).not.toHaveBeenCalled()
  })

  it('有账密无凭证 → 登录 → 导入成功 → active 学期生效', async () => {
    saveCredentials(U, 'csust', '202301150520', 'pw')
    loginMock.mockImplementation(async () => {
      const { CookieJar } = await import('@/lib/school/cas/http')
      const jar = new CookieJar()
      jar.map.set('vpn.csust.edu.cn|access_token', 't1')
      return jar
    })
    fetchScheduleMock.mockResolvedValue(schedResult())
    const r = await importSchedule(U)
    expect(r.success).toBe(true)
    expect(r.message).toContain(TERM)
    expect(getTimetable(U, TERM)).toHaveLength(2)
    expect(getMeta(U, TERM)?.term_start_date).toBe(START)
    expect(getActiveTerm(U)).toBe(TERM)
  })

  it('凭证过期 → 重登 → 重放一次成功', async () => {
    saveCredentials(U, 'csust', 'u', 'pw')
    loginMock.mockImplementation(async () => {
      const { CookieJar } = await import('@/lib/school/cas/http')
      const jar = new CookieJar()
      jar.map.set('k', 'v')
      return jar
    })
    fetchScheduleMock.mockRejectedValueOnce(new StageError('CREDENTIAL_EXPIRED', '过期'))
      .mockResolvedValueOnce(schedResult())
    const r = await importSchedule(U)
    expect(r.success).toBe(true)
    expect(fetchScheduleMock).toHaveBeenCalledTimes(2)
  })

  it('CAPTCHA_REQUIRED → 友好提示，不重试', async () => {
    saveCredentials(U, 'csust', 'u', 'pw')
    loginMock.mockRejectedValue(new StageError('CAPTCHA_REQUIRED', '风控'))
    const r = await importSchedule(U)
    expect(r.success).toBe(false)
    expect(r.message).toContain('验证码')
    expect(fetchScheduleMock).not.toHaveBeenCalled()
  })

  it('指定历史学期 → 按参数导入', async () => {
    saveCredentials(U, 'csust', 'u', 'pw')
    loginMock.mockImplementation(async () => {
      const { CookieJar } = await import('@/lib/school/cas/http')
      const jar = new CookieJar()
      jar.map.set('k', 'v')
      return jar
    })
    fetchScheduleMock.mockResolvedValue(schedResult('2025-2026-2'))
    const r = await importSchedule(U, '2025-2026-2')
    expect(r.success).toBe(true)
    expect(fetchScheduleMock).toHaveBeenCalledWith(expect.anything(), '2025-2026-2')
    expect(getActiveTerm(U)).toBe('2025-2026-2')
  })
})

describe('queryNextClass / queryScheduleDay', () => {
  it('未导入课表 → 引导导入', async () => {
    const r = await queryNextClass(U)
    expect(r.success).toBe(false)
    expect(r.message).toContain('导入课表')
  })

  it('命中下节课：课程/日期/时间/周次/距现在', async () => {
    saveCredentials(U, 'csust', 'u', 'pw')
    loginMock.mockImplementation(async () => {
      const { CookieJar } = await import('@/lib/school/cas/http')
      const jar = new CookieJar()
      jar.map.set('k', 'v')
      return jar
    })
    fetchScheduleMock.mockResolvedValue(schedResult())
    await importSchedule(U)
    // 第 1 周周一 09:50 → 下节 = 周二? 不，周一只有 1-2 节已过 → 本周只剩周二单周英语（第 1 周命中）
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 8, 7, 9, 50))
    const r = await queryNextClass(U)
    vi.useRealTimers()
    expect(r.success).toBe(true)
    expect(r.message).toContain('大学英语')
    expect(r.message).toContain('10:00')
    expect(r.message).toContain('第 1 周')
  })

  it('term_start_date 缺失 → 无法确定教学周提示', async () => {
    saveCredentials(U, 'csust', 'u', 'pw')
    loginMock.mockImplementation(async () => {
      const { CookieJar } = await import('@/lib/school/cas/http')
      const jar = new CookieJar()
      jar.map.set('k', 'v')
      return jar
    })
    fetchScheduleMock.mockResolvedValue({ ...schedResult(), term_start_date: null })
    await importSchedule(U)
    const r = await queryNextClass(U)
    expect(r.success).toBe(false)
    expect(r.message).toContain('教学周')
  })

  it('queryScheduleDay 默认今天，单双周过滤', async () => {
    saveCredentials(U, 'csust', 'u', 'pw')
    loginMock.mockImplementation(async () => {
      const { CookieJar } = await import('@/lib/school/cas/http')
      const jar = new CookieJar()
      jar.map.set('k', 'v')
      return jar
    })
    fetchScheduleMock.mockResolvedValue(schedResult())
    await importSchedule(U)
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 8, 7)) // 第 1 周周一
    const mon = await queryScheduleDay(U)
    expect(mon.message).toContain('高等数学')
    // 9/14 第 2 周周一：高数（每周）仍在，周二英语（单周）不在
    vi.setSystemTime(new Date(2026, 8, 14))
    const mon2 = await queryScheduleDay(U)
    expect(mon2.message).toContain('高等数学')
    vi.setSystemTime(new Date(2026, 8, 8)) // 第 1 周周二：单周英语命中
    const tue = await queryScheduleDay(U)
    expect(tue.message).toContain('大学英语')
    vi.setSystemTime(new Date(2026, 8, 15)) // 第 2 周周二：双周，无英语
    const tue2 = await queryScheduleDay(U)
    expect(tue2.message).toContain('没有')
    vi.useRealTimers()
  })

  it('非法 date 格式 → 参数错误提示', async () => {
    const r = await queryScheduleDay(U, '2026/09/07')
    expect(r.success).toBe(false)
    expect(r.message).toContain('YYYY-MM-DD')
  })
})
