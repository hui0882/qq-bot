/** school AI 工具：定义完整性与路由分发单测（mock 服务层） */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const svcMocks = vi.hoisted(() => ({
  importSchedule: vi.fn(),
  queryNextClass: vi.fn(),
  queryScheduleDay: vi.fn(),
  queryElectricityForUser: vi.fn(),
}))
vi.mock('@/lib/school/timetable/service', () => svcMocks)
vi.mock('@/lib/school/electricity-service', () => svcMocks)
// 屏蔽既有 queryHomework 的依赖链（service.ts → db），本测试不触达作业查询
vi.mock('@/lib/school/service', () => ({ queryHomework: vi.fn() }))

import { SCHOOL_TOOLS, executeSchoolTool } from '@/lib/school/tools'
import type { ToolResult } from '@/lib/ai/tools'

const U = 10001
const ok: ToolResult = { success: true, message: 'ok' }

beforeEach(() => {
  Object.values(svcMocks).forEach((m) => m.mockReset().mockResolvedValue(ok))
})

describe('工具定义', () => {
  it('包含 4 个新工具且参数 schema 正确', () => {
    const names = SCHOOL_TOOLS.map((t) => t.function.name)
    for (const n of ['import_schedule', 'query_next_class', 'query_schedule', 'query_electricity']) {
      expect(names).toContain(n)
    }
    const importDef = SCHOOL_TOOLS.find((t) => t.function.name === 'import_schedule')!
    expect(importDef.function.parameters.properties.term?.type).toBe('string')
    expect(importDef.function.parameters.required).toEqual([])
    const elecDef = SCHOOL_TOOLS.find((t) => t.function.name === 'query_electricity')!
    expect(Object.keys(elecDef.function.parameters.properties)).toEqual(['campus', 'building', 'room'])
    const schedDef = SCHOOL_TOOLS.find((t) => t.function.name === 'query_schedule')!
    expect(Object.keys(schedDef.function.parameters.properties)).toEqual(['date', 'term'])
  })

  it('保留既有 query_homework', () => {
    expect(SCHOOL_TOOLS.map((t) => t.function.name)).toContain('query_homework')
  })
})

describe('executeSchoolTool 路由', () => {
  it('import_schedule 传 term', async () => {
    await executeSchoolTool(U, 'import_schedule', { term: '2025-2026-2' })
    expect(svcMocks.importSchedule).toHaveBeenCalledWith('10001', '2025-2026-2')
  })
  it('query_next_class 无参', async () => {
    await executeSchoolTool(U, 'query_next_class')
    expect(svcMocks.queryNextClass).toHaveBeenCalledWith('10001')
  })
  it('query_schedule 传 date/term', async () => {
    await executeSchoolTool(U, 'query_schedule', { date: '2026-09-08', term: '2026-2027-1' })
    expect(svcMocks.queryScheduleDay).toHaveBeenCalledWith('10001', '2026-09-08', '2026-2027-1')
  })
  it('query_electricity 传三项', async () => {
    await executeSchoolTool(U, 'query_electricity', { campus: '金盆岭', building: '西苑1栋', room: '408' })
    expect(svcMocks.queryElectricityForUser).toHaveBeenCalledWith('10001', { campus: '金盆岭', building: '西苑1栋', room: '408' })
  })
  it('args 缺省不抛错', async () => {
    await expect(executeSchoolTool(U, 'query_next_class')).resolves.toEqual(ok)
  })
})
