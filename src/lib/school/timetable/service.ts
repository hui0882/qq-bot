// src/lib/school/timetable/service.ts
// 课表服务：导入编排（账密→凭证→抓取→入库）与查询（下节课/按天）。
// 凭证懒刷新统一走 sessions.withValidCredential；用户可见文案在此层产出（AI 工具转述）。

import { getCredentials } from '@/lib/school/credentials'
import { checkServiceEnabled } from '@/lib/school/service'
import { fetchSchedule, type ScheduleResult } from '@/lib/school/cas/schedule-core'
import { StageError } from '@/lib/school/cas/errors'
import { withValidCredential } from '@/lib/school/sessions'
import { replaceTimetable, upsertMeta, getMeta, getTimetable, getActiveTerm, type TimetableCourseRow } from './store'
import { findNextClass, getDayCourses, computeTeachingWeek, parseTimeRange } from './next-class'

const SCHOOL = 'csust'

type SvcResult = { success: boolean; message: string }

const NOT_BOUND = '❌ 请先使用 /set-config 绑定统一身份认证账号（学校平台账号），再来导入课表'
const NO_TIMETABLE = '❌ 还没有你的课表，可以对我说「帮我导入课表」，我会用你绑定的账号去拉取'
const WEEK_UNKNOWN = '❌ 学校未返回学期开学日期，暂时无法换算教学周，稍后重新导入课表试试'

function svcError(e: unknown): SvcResult {
  if (e instanceof StageError) {
    if (e.stage === 'CAPTCHA_REQUIRED') {
      return { success: false, message: '⏳ 校园统一身份认证触发验证码要求（登录过多或密码输错后常见），请约 10-30 分钟后再试，期间不要反复尝试' }
    }
    if (e.stage === 'LOGIN_FAILED') {
      return { success: false, message: `❌ 登录失败：${e.message}。若账号密码有变动，请用 /set-config 重新绑定` }
    }
    if (e.stage === 'NETWORK_UNREACHABLE') {
      return { success: false, message: '🌐 网络不可达或请求超时，请稍后再试' }
    }
    return { success: false, message: `❌ 查询失败：${e.message}` }
  }
  return { success: false, message: `❌ 查询失败：${e instanceof Error ? e.message : '未知错误'}` }
}

/** ScheduleResult → 行数组（七天 × 槽位 × 课程平铺） */
export function scheduleToRows(_term: string, result: ScheduleResult): TimetableCourseRow[] {
  const rows: TimetableCourseRow[] = []
  for (const day of Object.values(result.days)) {
    for (const s of day.sections) {
      for (const c of s.courses) {
        rows.push({
          day_of_week: day.index,
          slot: s.slot,
          slot_start: s.section_no[0],
          course_name: c.name,
          teacher: c.teacher || null,
          classroom: c.classroom || null,
          weeks: c.weeks,
          time_range: s.time,
        })
      }
    }
  }
  return rows
}

/** 导入（或刷新）某学期课表；term 不传取教务当前学期。成功后该学期置为 active。 */
export async function importSchedule(userId: string, term?: string): Promise<SvcResult> {
  try {
    checkServiceEnabled(userId, 'ai')
    const creds = getCredentials(userId, SCHOOL)
    if (!creds) return { success: false, message: NOT_BOUND }

    const result = await withValidCredential(userId, SCHOOL, creds, (jar) => fetchSchedule(jar, term))
    const rows = scheduleToRows(result.term, result)
    replaceTimetable(userId, result.term, rows)
    upsertMeta(userId, result.term, result.term_start_date, true)

    const courseCount = rows.length
    const startText = result.term_start_date ? `，第 1 教学周从 ${result.term_start_date}（周一）开始` : ''
    const remarkText = result.remark.length ? `；课表备注 ${result.remark.length} 条` : ''
    return {
      success: true,
      message: `✅ 已导入 ${result.term} 学期课表：共 ${courseCount} 门课程记录${startText}${remarkText}。现在可以问我「下节课是什么」「今天有什么课」`,
    }
  } catch (e) {
    return svcError(e)
  }
}

const WEEKDAYS_CN = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日']

function fmtDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function fmtHm(d: Date | null): string {
  if (!d) return '时间未知'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 距离现在的人类可读时长 */
function untilText(start: Date, now: Date): string {
  const ms = start.getTime() - now.getTime()
  if (ms <= 0) return '就是现在'
  const minutes = Math.floor(ms / 60000)
  if (minutes < 60) return `约 ${minutes} 分钟后`
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return m ? `约 ${h} 小时 ${m} 分钟后` : `约 ${h} 小时后`
}

/** 下节课查询（active 学期） */
export async function queryNextClass(userId: string): Promise<SvcResult> {
  try {
    checkServiceEnabled(userId, 'ai')
    const term = getActiveTerm(userId)
    const meta = term ? getMeta(userId, term) : null
    if (!term || !meta) return { success: false, message: NO_TIMETABLE }
    if (!meta.term_start_date) return { success: false, message: WEEK_UNKNOWN }
    const courses = getTimetable(userId, term)
    const now = new Date()
    const hit = findNextClass(meta.term_start_date, courses, now)
    if (!hit) return { success: true, message: '🎉 本学期的课程已经全部结束了' }
    const c = hit.course
    const tr = parseTimeRange(c.time_range)
    const when = `${fmtDate(hit.start)} ${WEEKDAYS_CN[c.day_of_week]} ${tr ? `${tr.start}-${tr.end}` : '时间未知'}`
    const parts = [
      `📖 下一节课：${c.course_name}`,
      `👨‍🏫 教师：${c.teacher ?? '未知'}`,
      `🏫 教室：${c.classroom || '无教室信息'}`,
      `📅 时间：${when}（第 ${hit.week} 周 · ${WEEKDAYS_CN[c.day_of_week]}）`,
      `⏳ 距现在：${untilText(hit.start, now)}`,
    ]
    return { success: true, message: parts.join('\n') }
  } catch (e) {
    return svcError(e)
  }
}

/** 按天查询课表（默认今天；term 不传用 active） */
export async function queryScheduleDay(userId: string, date?: string, term?: string): Promise<SvcResult> {
  try {
    checkServiceEnabled(userId, 'ai')
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return { success: false, message: '日期格式应为 YYYY-MM-DD，例如 2026-09-08' }
    }
    const targetTerm = term || getActiveTerm(userId)
    const meta = targetTerm ? getMeta(userId, targetTerm) : null
    if (!targetTerm || !meta) return { success: false, message: NO_TIMETABLE }
    if (!meta.term_start_date) return { success: false, message: WEEK_UNKNOWN }
    const day: Date = date
      ? (() => { const [y, m, d] = date.split('-').map(Number); return new Date(y, m - 1, d) })()
      : new Date()
    const courses = getDayCourses(meta.term_start_date, getTimetable(userId, targetTerm), day)
    const week = computeTeachingWeek(meta.term_start_date, day)
    const dow = day.getDay() === 0 ? 7 : day.getDay()
    if (courses.length === 0) {
      return { success: true, message: `🎉 ${fmtDate(day)}（${WEEKDAYS_CN[dow]}，第 ${week} 教学周）没有课` }
    }
    const lines = courses.map((c) => {
      const tr = parseTimeRange(c.time_range)
      return `• ${tr ? tr.start : '时间未知'}-${tr ? tr.end : ''} ${c.course_name}${c.teacher ? `（${c.teacher}）` : ''}${c.classroom ? ` @${c.classroom}` : ''}`
    })
    return {
      success: true,
      message: `📚 ${fmtDate(day)}（${WEEKDAYS_CN[dow]}，第 ${week} 教学周）共 ${courses.length} 门课：\n${lines.join('\n')}`,
    }
  } catch (e) {
    return svcError(e)
  }
}
