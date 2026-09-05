/** 课表解析纯逻辑单测：周次展开 / HTML 解析 / 过期检测（不发网络请求） */
import { describe, it, expect } from 'vitest'
import { expandWeeks, parseSchedule, parseTermOptions, sessionExpired, DAY_NAMES } from '@/lib/school/cas/schedule-core'

describe('expandWeeks', () => {
  it('单周展开', () => {
    const r = expandWeeks('1-16(单周)[03-04节]')
    expect(r.parity).toBe('odd')
    expect(r.parity_label).toBe('单周')
    expect(r.weeks).toEqual([1, 3, 5, 7, 9, 11, 13, 15])
    expect(r.week_range).toEqual([1, 15])
  })
  it('双周展开', () => {
    expect(expandWeeks('2-16(双周)').weeks).toEqual([2, 4, 6, 8, 10, 12, 14, 16])
  })
  it('每周全展开', () => {
    expect(expandWeeks('9-16(周)[05-06节]').weeks).toEqual([9, 10, 11, 12, 13, 14, 15, 16])
  })
  it('逗号列表与波浪线变体', () => {
    expect(expandWeeks('1-8,10-16').weeks).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16])
    expect(expandWeeks('1～4周(1-2节)').weeks).toEqual([1, 2, 3, 4])
  })
  it('解析不出 → weeks 空、range null', () => {
    const r = expandWeeks('无周次信息')
    expect(r.weeks).toEqual([])
    expect(r.week_range).toBeNull()
  })
})

describe('parseSchedule', () => {
  const HTML = `<html><body>
  <select name="xnxq01id">
    <option value="2025-2026-2">2025-2026-2</option>
    <option value="2026-2027-1" selected>2026-2027-1</option>
  </select>
  <table id="kbtable">
    <tr><th>节次</th><th>星期一</th><th>星期二</th></tr>
    <tr><th>第一大节 08:00-09:40</th>
      <td><div class="kbcontent" id="1-1">高等数学<font title="老师">张三教授</font><font title="周次(节次)">1-16(单周)[03-04节]</font><font title="教室">A101</font></div></td>
      <td><div class="kbcontent" id="2-1">大学英语<font title="老师">李四</font><font title="周次(节次)">1-16(周)[03-04节]</font><font title="教室">B202</font></div></td></tr>
    <tr><th>备注</th><td colspan="7">软件企业生产实习 黄浩炜 5-8周；毕业实习 1-4周</td></tr>
  </table></body></html>`

  it('解析课程到正确星期/槽位，单双周展开', () => {
    const { days, remark } = parseSchedule(HTML)
    expect(Object.keys(days)).toEqual(DAY_NAMES)
    const mon = days['周一'].sections.find((s) => s.section_no[0] === 3)!
    expect(mon.courses).toHaveLength(1)
    expect(mon.courses[0]).toMatchObject({ name: '高等数学', teacher: '张三教授', classroom: 'A101', parity: 'odd' })
    expect(mon.courses[0].weeks).toEqual([1, 3, 5, 7, 9, 11, 13, 15])
    const tue = days['周二'].sections.find((s) => s.section_no[0] === 3)!
    expect(tue.courses[0].parity).toBe('all')
    expect(tue.courses[0].weeks).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])
  })

  it('备注行按分号拆分', () => {
    const { remark } = parseSchedule(HTML)
    expect(remark).toEqual(['软件企业生产实习 黄浩炜 5-8周', '毕业实习 1-4周'])
  })

  it('七天恒存在、没课槽位 courses 为空数组', () => {
    const { days } = parseSchedule(HTML)
    for (const d of DAY_NAMES) {
      expect(days[d].sections.length).toBeGreaterThanOrEqual(5)
      for (const s of days[d].sections) expect(Array.isArray(s.courses)).toBe(true)
    }
    expect(days['周日'].sections.every((s) => s.courses.length === 0)).toBe(true)
  })

  it('无 #kbtable 抛 FETCH_ERROR', () => {
    expect(() => parseSchedule('<html>err</html>')).toThrow(/kbtable/)
  })
})

describe('parseTermOptions / sessionExpired', () => {
  it('解析学期下拉并识别选中项', () => {
    const terms = parseTermOptions(
      `<select name="xnxq01id"><option value="2025-2026-2"></option><option value="2026-2027-1" selected></option></select>`,
    )
    expect(terms).toEqual([
      { value: '2025-2026-2', selected: false },
      { value: '2026-2027-1', selected: true },
    ])
  })
  it('登录页/出错页判定凭证过期', () => {
    expect(sessionExpired('<html>请输入账号 密码</html>')).toBe(true)
    expect(sessionExpired('<html>用户没有登录</html>')).toBe(true)
    expect(sessionExpired('<html><table id="kbtable">课表</table></html>')).toBe(false)
  })
})
