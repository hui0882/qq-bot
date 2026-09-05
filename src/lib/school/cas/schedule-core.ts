// src/lib/school/cas/schedule-core.ts
// 课程表模块: 学期列表、课表抓取、HTML 解析、按周一~周日/节次汇总。
//
// 后续单双周/按周视图等迭代都在本模块内进行，入口脚本无需改动。
// 当前已处理: 单双周/每周标记 → parity + parity_label；周次串展开为具体 weeks 数组；
// 同一槽位多门课并存；七天与全部节次槽位恒存在（没课 courses 为空数组）。
//
// 移植自 docs/script/csust/lib/schedule-core.js，行为保持等价。

import * as cheerio from 'cheerio'

import { CookieJar, request, textOf } from './http'
import { StageError } from './errors'
import { XK_VPN, isEduLoginPage, isCasLoginPage, isEduErrorPage } from './auth'

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** 单双周标记: odd=单周 / even=双周 / all=每周 */
export type ScheduleParity = 'odd' | 'even' | 'all'

/** 单元格内一门课（同一槽位多门课并存） */
export interface ScheduleCourse {
  name: string
  teacher: string
  classroom: string
  /** 上课小节，如 "3-4" */
  section: string
  /** 「周次(节次)」原始串，供上游兜底展示 */
  weeks_spec: string
  parity: ScheduleParity
  parity_label: string
  weeks: number[]
  week_range: [number, number] | null
}

/** 某个星期下的一个节次槽位（含该槽位上的全部课程） */
export interface ScheduleSlot {
  /** 如 "3-4节" */
  slot: string
  section_no: [number, number]
  /** 大节名称，如 "第一大节"；无则 null */
  label: string | null
  /** 如 "08:00-09:40"；无则 null */
  time: string | null
  courses: ScheduleCourse[]
}

/** fetchSchedule 高层入口返回结构 */
export interface ScheduleResult {
  term: string
  term_start_date: string | null
  /** key 为 DAY_NAMES 中文星期（周一..周日） */
  days: Record<string, { index: number; sections: ScheduleSlot[] }>
  remark: string[]
}

/** expandWeeks 的返回结构 */
type WeekExpansion = {
  parity: ScheduleParity
  parity_label: string
  weeks: number[]
  week_range: [number, number] | null
}

/** 表格解析出的裸槽位（未挂课程，内部用） */
interface SlotRow {
  slot: string
  section_no: [number, number]
  label: string | null
  time: string | null
}

/** 解析过程中的课程（带 weekday 落位用，输出时剔除） */
type ParsedCourse = ScheduleCourse & { weekday: string }

// ---------------------------------------------------------------------------
// 纯解析逻辑
// ---------------------------------------------------------------------------

/** 校验响应是否仍是登录页/出错页（凭证失效） */
export function sessionExpired(html: string): boolean {
  return (
    isEduLoginPage(html) ||
    isEduErrorPage(html) ||
    isCasLoginPage(html) ||
    (html.includes('用户登录') && !html.includes('kbtable'))
  )
}

/** 从课表页面解析学期下拉（value → 是否选中） */
export function parseTermOptions(html: string): { value: string; selected: boolean }[] {
  const $ = cheerio.load(html)
  const sel = $('select[name="xnxq01id"]')
  const terms: { value: string; selected: boolean }[] = []
  sel.find('option').each((_, opt) => {
    const v = $(opt).attr('value')
    if (v && /^\d{4}-\d{4}-\d$/.test(v)) terms.push({ value: v, selected: $(opt).attr('selected') !== undefined })
  })
  return terms
}

/**
 * 把「周次(节次)」原始串展开:
 *   "1-16(单周)[03-04节]" → parity=odd, weeks=[1,3,...,15], week_range=[1,15]
 *   "9-16(周)[05-06节]"   → parity=all, weeks=[9..16]
 * 兼容无括号变体（"1-16周(1-2节)"）与逗号/顿号列表（"1-8,10-16"）。
 * 解析不出周次时 weeks=[]、week_range=null（保留原始串供上游兜底）。
 */
export function expandWeeks(weeksRaw: string): WeekExpansion {
  const spec = (weeksRaw || '').trim()
  const parity: ScheduleParity = /单周/.test(spec) ? 'odd' : /双周/.test(spec) ? 'even' : 'all'
  const parity_label = parity === 'odd' ? '单周' : parity === 'even' ? '双周' : '每周'

  const head = (spec.split(/[(（\[]/)[0] || '')
    .replace(/周/g, '')
    .replace(/[~~～—–]/g, '-')
    .replace(/，|、/g, ',')
    .trim()
  const weeks: number[] = []
  if (head && /^[\d,\-]+$/.test(head)) {
    for (const token of head.split(',')) {
      const t = token.trim()
      if (!t) continue
      const m = t.match(/^(\d+)-(\d+)$/)
      if (m) {
        let a = parseInt(m[1], 10)
        let b = parseInt(m[2], 10)
        if (a > b) [a, b] = [b, a]
        for (let w = a; w <= b; w++) weeks.push(w)
      } else if (/^\d+$/.test(t)) {
        weeks.push(parseInt(t, 10))
      }
    }
  }
  const filtered = parity === 'all' ? weeks : weeks.filter((w) => (parity === 'odd' ? w % 2 === 1 : w % 2 === 0))
  const uniq = [...new Set(filtered)].sort((a, b) => a - b)
  return { parity, parity_label, weeks: uniq, week_range: uniq.length ? [uniq[0], uniq[uniq.length - 1]] : null }
}

// 输出结构的固定星期键（1=周一..7=周日）；表格缺行时用标准大节兜底
export const DAY_NAMES: string[] = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
const STANDARD_SLOTS: [number, number][] = [
  [1, 2],
  [3, 4],
  [5, 6],
  [7, 8],
  [9, 10],
]

/**
 * 解析课表 HTML，汇总成按星期/节次组织的结构:
 * - #kbtable 逐行（大节行）逐列（星期列）取 div.kbcontent（隐藏完整版）
 * - 单元格内多门课以 --------------------- 分隔
 * - 课程名 = 块首行文本；font[title=老师|周次(节次)|教室]
 * - 星期: 优先 div id 倒数第二段（1=周一..7=周日），并以表头+列位置校验
 * 返回 { days, remark }；七天与全部槽位恒存在，槽位无课时 courses 为空数组。
 */
export function parseSchedule(html: string): {
  days: Record<string, { index: number; sections: ScheduleSlot[] }>
  remark: string[]
} {
  const $ = cheerio.load(html)
  const kbtable = $('#kbtable')
  if (kbtable.length === 0) throw new StageError('FETCH_ERROR', '响应中没有 #kbtable')

  const remarkList: string[] = []
  const courses: ParsedCourse[] = []
  const tableSlots: SlotRow[] = []

  const dayHeaderMap: { col: number; weekday: string }[] = []
  kbtable.find('tr').first().find('th').each((_, th) => {
    const t = $(th).text().replace(/\s+/g, '')
    const m = t.match(/^星期([日一二三四五六])$/)
    if (m) dayHeaderMap.push({ col: dayHeaderMap.length, weekday: String('日一二三四五六'.indexOf(m[1])) })
  })
  const weekdayByCol = new Map(dayHeaderMap.map((d) => [d.col, d.weekday]))
  const displayWeekday = (n: string): string => (n === '0' ? '7' : n)

  let sectionRowIndex = 0
  kbtable.find('tr').each((_, tr) => {
    const $tr = $(tr)
    const thText = $tr.find('th').first().text().replace(/\s+/g, '')
    if (thText.startsWith('备注')) {
      const remarkText = $tr.find('td').first().text().replace(/\s+/g, ' ').trim()
      if (remarkText) {
        for (const piece of remarkText.split(/;|；/)) {
          const p = piece.trim()
          if (p) remarkList.push(p)
        }
      }
      return
    }
    const thHasTime = /\d{2}:\d{2}-\d{2}:\d{2}/.test(thText)
    const hasContent = $tr.find('div.kbcontent').length > 0
    if (!thHasTime && !hasContent) return // 跳过表头行
    if (thHasTime || hasContent) sectionRowIndex += 1
    const secA = sectionRowIndex * 2 - 1
    const secB = sectionRowIndex * 2
    const rowSections = `${secA}-${secB}`

    if (!tableSlots.some((s) => s.section_no[0] === secA && s.section_no[1] === secB)) {
      const timeM = thText.match(/(\d{2}:\d{2})-(\d{2}:\d{2})/)
      const label = thText.replace(/\d{2}:\d{2}-\d{2}:\d{2}/g, '').trim()
      tableSlots.push({
        slot: rowSections + '节',
        section_no: [secA, secB],
        label: label && label !== rowSections ? label : null,
        time: timeM ? `${timeM[1]}-${timeM[2]}` : null,
      })
    }

    $tr.find('td').each((colIdx, td) => {
      const $td = $(td)
      const div = $td.find('div.kbcontent').first().length
        ? $td.find('div.kbcontent').first()
        : $td.find('div.kbcontent1').first()
      if (div.length === 0) return
      const rawHtml = div.html() || ''
      const idSeg = (div.attr('id') || '').split('-')
      const weekdayFromId = idSeg.length >= 2 ? idSeg[idSeg.length - 2] : null
      const weekdayFromCol = weekdayByCol.has(colIdx) ? weekdayByCol.get(colIdx) : null
      if (!rawHtml.replace(/&nbsp;|\s|<br\s*\/?>/gi, '')) return // 空单元格

      const blocks = rawHtml.split(/-{15,}/)
      for (const blockHtml of blocks) {
        const $block = cheerio.load(`<div>${blockHtml}</div>`)('div').first().clone()
        const name =
          ($block.contents().filter((_, n) => n.type === 'text').text() || '').replace(/\s+/g, ' ').trim() ||
          $block.clone().children().remove().end().text().replace(/\s+/g, ' ').trim()
        if (!name) continue
        const teacher = $block.find("font[title='老师']").first().text().replace(/\s+/g, ' ').trim()
        const weeksSpec = $block.find("font[title='周次(节次)']").first().text().replace(/\s+/g, ' ').trim()
        const classroom = $block.find("font[title='教室']").first().text().replace(/\s+/g, ' ').trim()

        const secMatch = weeksSpec.match(/\[?(\d{1,2})-(\d{1,2})节\]?/)
        const section = secMatch ? `${parseInt(secMatch[1], 10)}-${parseInt(secMatch[2], 10)}` : rowSections
        const weekday = weekdayFromId || (weekdayFromCol != null ? displayWeekday(weekdayFromCol) : '')

        courses.push({ name, teacher, classroom, section, weeks_spec: weeksSpec, ...expandWeeks(weeksSpec), weekday })
      }
    })
  })

  const slots: SlotRow[] = [...tableSlots]
  for (const [a, b] of STANDARD_SLOTS) {
    if (!slots.some((s) => s.section_no[0] === a && s.section_no[1] === b)) {
      slots.push({ slot: `${a}-${b}节`, section_no: [a, b], label: null, time: null })
    }
  }
  slots.sort((x, y) => x.section_no[0] - y.section_no[0])

  const days: Record<string, { index: number; sections: ScheduleSlot[] }> = {}
  for (let d = 1; d <= 7; d++) {
    days[DAY_NAMES[d - 1]] = {
      index: d,
      sections: slots.map((s) => ({
        slot: s.slot,
        section_no: [s.section_no[0], s.section_no[1]],
        label: s.label,
        time: s.time,
        courses: [],
      })),
    }
  }

  for (const course of courses) {
    const d = parseInt(course.weekday, 10)
    if (!(d >= 1 && d <= 7)) {
      console.warn(`[warn] 课程「${course.name}」星期值异常(${course.weekday})，已跳过落位`)
      continue
    }
    const day = days[DAY_NAMES[d - 1]]
    const start = parseInt((course.section || '').split('-')[0], 10)
    let target = day.sections.find((s) => start >= s.section_no[0] && start <= s.section_no[1])
    if (!target) {
      const end = parseInt((course.section || '').split('-')[1], 10) || start
      target = { slot: course.section + '节', section_no: [start, end], label: null, time: null, courses: [] }
      day.sections.push(target)
      day.sections.sort((x, y) => x.section_no[0] - y.section_no[0])
    }
    const { weekday: _wd, ...rest } = course
    target.courses.push(rest)
  }

  return { days, remark: remarkList }
}

// ---------------------------------------------------------------------------
// 网络抓取
// ---------------------------------------------------------------------------

/** 拉取课表 HTML（zc="" 整学期）。凭证失效一律报 CREDENTIAL_EXPIRED（查询不做自动重登）。 */
async function fetchScheduleHtml(jar: CookieJar, term: string): Promise<string> {
  const page = await request(jar, 'xskb-page', XK_VPN('/jsxsd/xskb/xskb_list.do'), {
    headers: { Referer: XK_VPN('/jsxsd/framework/xsMain.jsp') },
  })
  let html = await textOf(page.res)
  if (sessionExpired(html)) throw new StageError('CREDENTIAL_EXPIRED', '登录凭证已过期（课表页返回登录页），请重新执行 login')

  const post = await request(jar, 'xskb-post', XK_VPN('/jsxsd/xskb/xskb_list.do'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: 'https://vpn.csust.edu.cn',
      Referer: XK_VPN('/jsxsd/xskb/xskb_list.do'),
    },
    body: new URLSearchParams({ zc: '', xnxq01id: term }).toString(),
  })
  html = await textOf(post.res)
  if (sessionExpired(html)) throw new StageError('CREDENTIAL_EXPIRED', '登录凭证已过期（课表查询返回登录页），请重新执行 login')
  if (!html.includes('kbtable')) throw new StageError('FETCH_ERROR', '课表页缺少 #kbtable（响应异常）')
  return html
}

/**
 * 尽力获取学期开学日期（教学历 jxzl_query）。
 * 页面结构: #kbtable 首行为列头（空, 星期日..星期六），其后每行一个教学周（首列为周次），
 * 单元格文本为「2026年09月07」。取「周次=1 行 × 星期一列」。失败返回 null。
 */
async function fetchTermStartDate(jar: CookieJar, term: string): Promise<string | null> {
  try {
    const post = await request(jar, 'jxzl-query', XK_VPN('/jsxsd/jxzl/jxzl_query'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://vpn.csust.edu.cn',
        Referer: XK_VPN('/jsxsd/framework/xsMain.jsp'),
      },
      body: new URLSearchParams({ xnxq01id: term }).toString(),
    })
    const html = await textOf(post.res)
    if (sessionExpired(html)) return null
    const $ = cheerio.load(html)
    const rows = $('#kbtable tr')
    if (rows.length < 2) return null
    let monCol = -1
    $(rows[0]).find('th,td').each((i, c) => {
      if ($(c).text().replace(/\s+/g, '').includes('星期一')) monCol = i
    })
    const week1Row = rows
      .filter((_, tr) => $(tr).find('th,td').first().text().replace(/\s+/g, '') === '1')
      .first()
    if (monCol < 0 || week1Row.length === 0) return null
    const cell = $(week1Row).find('th,td').eq(monCol)
    const m = ((cell.attr('title') || '') + ' ' + cell.text()).match(/(\d{4})年(\d{1,2})月(\d{1,2})/)
    if (!m) return null
    return `${m[1]}-${String(parseInt(m[2], 10)).padStart(2, '0')}-${String(parseInt(m[3], 10)).padStart(2, '0')}`
  } catch {
    return null
  }
}

/** 高层入口: 查询并汇总一个学期的课表。返回 { term, term_start_date, days, remark } */
export async function fetchSchedule(jar: CookieJar, termArg?: string): Promise<ScheduleResult> {
  const page = await request(jar, 'xskb-page', XK_VPN('/jsxsd/xskb/xskb_list.do'), {
    headers: { Referer: XK_VPN('/jsxsd/framework/xsMain.jsp') },
  })
  const pageHtml = await textOf(page.res)
  if (sessionExpired(pageHtml)) throw new StageError('CREDENTIAL_EXPIRED', '登录凭证已过期（教务返回登录页），请重新执行 login')

  const terms = parseTermOptions(pageHtml)
  if (terms.length === 0) throw new StageError('FETCH_ERROR', '未解析到学期列表')
  let term = termArg || (terms.find((t) => t.selected) || terms[0]).value
  if (termArg && !terms.some((t) => t.value === termArg)) {
    console.warn(`[warn] 学期 ${termArg} 不在下拉列表中（列表: ${terms.map((t) => t.value).join(', ')}），仍按参数尝试`)
    term = termArg
  }

  const html = await fetchScheduleHtml(jar, term)
  const parsed = parseSchedule(html)
  const termStartDate = await fetchTermStartDate(jar, term)
  if (!termStartDate) console.warn('[warn] 学期开学日期获取失败（不影响课表数据）')
  return { term, term_start_date: termStartDate, days: parsed.days, remark: parsed.remark }
}
