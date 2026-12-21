// src/lib/school/tools.ts
// 学业助手 — AI function calling 工具

import { queryHomework } from './service'
import { importSchedule, queryNextClass, queryScheduleDay } from './timetable/service'
import { queryElectricityForUser } from './electricity-service'
import type { ToolDefinition } from '@/lib/ai/types'
import type { ToolResult } from '@/lib/ai/tools'

export const SCHOOL_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'query_homework',
      description: '查询用户当前待提交的作业列表。当用户问"有什么作业"、"作业做完了没"、"查一下作业"、"作业截止时间"时使用。',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'import_schedule',
      description: '导入或刷新用户的大学课表到系统（使用用户已绑定的校园账号）。当用户说"导入课表"、"更新课表"、"同步课表"时使用；用户指定学期时可传 term 参数（如 2026-2027-1，1=秋季上学期，2=春季下学期）。',
      parameters: {
        type: 'object',
        properties: {
          term: { type: 'string', description: '学期码，如 2026-2027-1；不传默认当前学期' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_next_class',
      description: '查询用户的下一节课（含课程、教师、教室、具体时间、距现在多久）。当用户问"下节课是什么"、"下一节什么课"、"接下来有没有课"、"我什么时候上课"时使用。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_schedule',
      description: '查询用户某一天的课表（已按单双周过滤）。当用户问"今天有什么课"、"明天有课吗"、"周三上什么课"时使用；date 不传默认今天。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '查询日期，格式 YYYY-MM-DD；不传默认今天' },
          term: { type: 'string', description: '学期码；不传默认当前关注学期' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_electricity',
      description: '查询用户宿舍的剩余电费电量。首次需要用户提供校区（云塘/金盆岭）、楼栋（如 西苑1栋）、房间号；提供过一次后会记住，之后可免参数直接查。当用户问"电费还剩多少"、"查一下宿舍电费"、"电量不足了吧"时使用。',
      parameters: {
        type: 'object',
        properties: {
          campus: { type: 'string', description: '校区：云塘 或 金盆岭' },
          building: { type: 'string', description: '楼栋名，支持简写，如 西苑1栋 / 西一宿舍' },
          room: { type: 'string', description: '房间号，如 408' },
        },
        required: [],
      },
    },
  },
]

export async function executeSchoolTool(
  userId: string | number,
  toolName: string,
  args: Record<string, unknown> = {},
): Promise<ToolResult> {
  switch (toolName) {
    case 'query_homework': {
      const result = await queryHomework(String(userId), 'ai')
      return { success: result.success, message: result.message }
    }
    case 'import_schedule': {
      const term = typeof args.term === 'string' && args.term.trim() ? args.term.trim() : undefined
      return await importSchedule(String(userId), term)
    }
    case 'query_next_class':
      return await queryNextClass(String(userId))
    case 'query_schedule': {
      const date = typeof args.date === 'string' && args.date.trim() ? args.date.trim() : undefined
      const term = typeof args.term === 'string' && args.term.trim() ? args.term.trim() : undefined
      return await queryScheduleDay(String(userId), date, term)
    }
    case 'query_electricity': {
      const input = {
        campus: typeof args.campus === 'string' ? args.campus : undefined,
        building: typeof args.building === 'string' ? args.building : undefined,
        room: typeof args.room === 'string' ? args.room : undefined,
      }
      return await queryElectricityForUser(String(userId), input)
    }
    default:
      return { success: false, message: `未知工具: ${toolName}` }
  }
}
