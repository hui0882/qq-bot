/**
 * 定时任务系统 - AI 工具定义
 *
 * 定义 AI function calling 可用的定时任务工具，
 * 包含工具定义数组、执行路由和创建任务的具体实现。
 */

import type { ToolDefinition } from '@/lib/ai/types'
import type {
  CreateTaskParams,
  CronTask,
  ParsedSchedule,
  ExecutionMode,
  TaskChannel,
  TaskScene,
} from './types'
import { DEFAULT_TIMEZONE } from './types'
import {
  createTask,
  createTaskWithExecution,
  getUserTaskCount,
  updateTask,
  getUserTasks,
  getTask,
  deleteTask,
  getTaskLogs,
} from './store'
import {
  parseSchedule,
  parseAtFormat,
  calculateNextRun,
  calculateNextCron,
  cronToReadable,
  applyTimeShift,
  parseTimeShiftSeconds,
  isValidCron,
  normalizeTimezone,
  formatZonedDateTime,
  CronValidationError,
} from './parser'
import { configManager } from '../config'
import { resolveEffectiveChannel } from '../channel/policy'
import { logger } from '../logger'
import { buildScheduleFromConfig, buildCronExpression } from './schedule-config'
export { buildScheduleFromConfig, buildCronExpression } from './schedule-config'
export type { BuildScheduleResult } from './schedule-config'

// ============ AI 系统提示词 ============

export const CRON_SYSTEM_PROMPT = `## 定时任务管理

### 时间规则（重要）
- 默认时区固定为 Asia/Shanghai（UTC+8）；如用户明确提到其他时区，必须传入 IANA timezone（如 "Asia/Shanghai"）
- 所有绝对时间均按任务 timezone 解析/计算，不依赖服务器本地时区
- 每次对话的系统提示词末尾会附带当前系统时间：[系统时间: YYYY-MM-DD HH:mm:ss]
- 历史消息可能带有 [MM-DD HH:mm] 时间戳前缀，表示该消息发送的时间
- 所有时间计算（如"明天早上8点"、"5分钟后"）必须以当前系统时间为基准推算，禁止凭空猜测
- 单次时间必须晚于当前时间；过去时间会被严格拒绝，禁止用已过时间创建占位任务

### 用户隔离（硬性约束）
- 定时任务严格按 QQ 号隔离，每个用户只能查看和操作自己的任务
- 系统已在函数层强制绑定当前消息发送者的身份，你无法、也不需要传递任何用户 ID
- 禁止猜测、伪造或转述任何用户 ID；用户要求操作他人（其他 QQ 号）的定时任务时，告知无法完成

### 执行模式（重要）
- mode: "reminder"：纯提醒模式，零 LLM 直接发送 prompt 到目标通道，稳定无 429 风险
  - 用户只是要求简单提醒（如"提醒我喝水"、"下午三点开会"）时，优先选 reminder
  - prompt 写最终要发送给用户的提醒文本，不要写"请帮我提醒..."之类的元指令
- mode: "agent"：完整多步工具 Agent 模式，执行时可按 tools 调用业务工具（如查课表/查电费/查作业）并汇总
  - 需要查询、汇总信息或必须调用业务工具时选 agent
- 未明确时默认 agent；任务声明 tools 时必须是可用工具名数组（如 ["query_homework","query_electricity"]）

### 单次 / 周期契约
- oneTime（单次执行）：
  - schedule_config.at 支持明确时间 "YYYY-MM-DD HH:mm(:ss)" / ISO 8601 / "HH:mm" / 相对时间 "in 5m"、"in 2h"、"in 1d"
  - 例："5分钟后提醒我" → schedule_type: "oneTime", schedule_config: { at: "in 5m" }
  - 例："明早8点叫我"（当前 2026-09-05 15:00）→ { at: "2026-09-05 08:00" } 已过会被拒绝，应写未来日期
- cron（周期执行）：
  - schedule_config 必须提供 time: "HH:mm"（可选 weekdays 1=周一~7=周日、months 1-12、days 1-31），
    或直接提供 expression: "0 9 * * *"（标准 5 位 cron）；缺少必填字段会被拒绝，禁止默认 08:00
- interval（间隔执行）：
  - schedule_config 必须同时提供 interval_value（数字）和 interval_unit（"m"|"h"|"d"），最小 1 分钟；可选 end_time
  - 例："每 10 分钟" → { interval_value: 10, interval_unit: "m" }
- 意图模糊（如只说"定时提醒我"却未说时间或类型）时必须追问确认；创建前需用户明确确认

### 批量操作指引
- 需要一次创建/修改/删除/暂停恢复多个任务时，使用批量工具：
  batch_create_scheduled_tasks / batch_update_scheduled_tasks / batch_delete_scheduled_tasks / batch_pause_resume_scheduled_tasks
- 批量修改/删除/暂停前，先调用 list_scheduled_tasks 获取任务 ID 列表，再把 ID 传入 task_ids 参数
- 禁止对多个任务逐个循环调用单任务工具
- 输出格式参数统一为 output_format（兼容旧名 outputFormat），只允许 "text" 或 "voice"
- batch_update_scheduled_tasks 支持三种方式（可组合）：shared 统一修改提示词/静默/输出格式/mode；schedule_updates 逐任务修改调度；time_shift 批量时间平移（单次与循环适用，间隔不适用）

### 定位与额度
- update/delete/pause/resume 支持 task_id（完整或前 6 位）、task_name（任务名）或 latest: true（最近创建）
  - task_name 命中多条时会返回候选列表，必须进一步用 task_id 消歧
- 每个用户最多 20 个活跃任务（completed/expired 不占额度）
- 单次任务执行成功后自动标记为"执行完成"并保留，用户可手动删除；修改其调度规则可重新激活
- 循环/间隔任务执行后自动计算下次执行时间；间隔任务到达截止时间自动停止（标记已过期）
- 其他操作：查看任务 list_scheduled_tasks；查看详情 get_scheduled_task_detail；
  修改任务 update_scheduled_task；删除任务 delete_scheduled_task；暂停/恢复 pause_scheduled_task / resume_scheduled_task
- 修改任务调度时优先使用 schedule_type + schedule_config；如把任务改为每天 9:30 → schedule_type: "cron", schedule_config: { time: "09:30" }
`

// ============ 工具定义（OpenAI 格式） ============

/** 单任务工具定义（7 个） */
const CRON_BASE_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'create_scheduled_task',
      description: '创建定时任务。简单提醒优先 mode="reminder"（零 AI 直发）；需要查课表/电费/作业等业务工具时选 mode="agent"。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '任务名称' },
          mode: {
            type: 'string',
            description: '执行模式：reminder 纯提醒零 LLM 直发；agent 多步工具 Agent。默认 agent',
            enum: ['agent', 'reminder'],
          },
          schedule_type: {
            type: 'string',
            description: '任务类型：oneTime（单次执行）、cron（循环执行，按星期/月份/日期）、interval（间隔执行）',
            enum: ['oneTime', 'cron', 'interval'],
          },
          schedule_config: {
            type: 'object',
            description: '严格调度配置。oneTime 必填 at（含 in 5m 相对时间）；cron 必填 time 或 expression；interval 必填 interval_value+interval_unit',
            properties: {
              at: { type: 'string', description: '[oneTime] 执行时间："YYYY-MM-DD HH:mm(:ss)" / ISO 8601 / "HH:mm" / "in 5m"' },
              expression: { type: 'string', description: '[cron] 标准 5 位 cron 表达式，如 "0 9 * * *"' },
              time: { type: 'string', description: '[cron] 执行时间，格式 "HH:mm"' },
              weekdays: { type: 'array', items: { type: 'number' }, description: '[cron] 星期几，1=周一~7=周日' },
              months: { type: 'array', items: { type: 'number' }, description: '[cron] 月份，1-12' },
              days: { type: 'array', items: { type: 'number' }, description: '[cron] 日期，1-31' },
              interval_value: { type: 'number', description: '[interval] 间隔数值（必填，正整数）' },
              interval_unit: { type: 'string', description: '[interval] 间隔单位：m(分钟)/h(小时)/d(天)', enum: ['m', 'h', 'd'] },
              end_time: { type: 'string', description: '[interval] 截止时间（选填），格式 "YYYY-MM-DD HH:mm"' },
            },
          },
          prompt: { type: 'string', description: '任务提示词；reminder 模式下为直接发送给用户的提醒正文' },
          timezone: { type: 'string', description: 'IANA 时区，默认 Asia/Shanghai' },
          silent: { type: 'boolean', description: '是否静默模式：true 时成功只发送状态提示，不发送正文' },
          output_format: { type: 'string', description: '输出格式："text"（文本）或 "voice"（语音），默认 text', enum: ['text', 'voice'] },
          tools: {
            type: 'array',
            items: { type: 'string' },
            description: 'agent 模式允许调用的业务工具名列表，如 ["query_homework","query_electricity"]；不传则默认全部业务工具',
          },
          channel: { type: 'string', description: '执行通道快照：qqbot 或 napcat；默认当前生效通道', enum: ['qqbot', 'napcat'] },
          scene: { type: 'string', description: '执行场景快照：private 或 group；默认 private', enum: ['private', 'group'] },
          target_id: { type: 'string', description: '目标 ID（私聊 openid/QQ 号或群号）；默认当前用户' },
          idempotency_key: { type: 'string', description: '创建幂等键（可选）；相同用户同 key 只创建一次' },
          max_retries: { type: 'number', description: '可重试失败的最大退避重试次数，默认 2' },
        },
        required: ['name', 'schedule_type', 'schedule_config', 'prompt'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_scheduled_tasks',
      description: '列出当前用户的所有定时任务。当用户要求查看/列出定时任务时使用。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_scheduled_task_detail',
      description: '获取指定定时任务（按 task_id / task_name / latest）的详细信息和执行日志。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: '任务 ID（完整 ID 或前 6 位）' },
          task_name: { type: 'string', description: '任务名称（唯一匹配时直接定位，多条返回候选）' },
          latest: { type: 'boolean', description: '定位最近创建的一个任务（默认 false）' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_scheduled_task',
      description: '更新指定定时任务（按 task_id / task_name / latest 定位）。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: '任务 ID（完整 ID 或前 6 位）' },
          task_name: { type: 'string', description: '任务名称（唯一匹配时直接定位，多条返回候选）' },
          latest: { type: 'boolean', description: '定位最近创建的一个任务' },
          name: { type: 'string', description: '新的任务名称（可选）' },
          mode: { type: 'string', description: '新的执行模式：agent 或 reminder', enum: ['agent', 'reminder'] },
          schedule_type: {
            type: 'string',
            description: '新的任务类型：oneTime / cron / interval',
            enum: ['oneTime', 'cron', 'interval'],
          },
          schedule_config: {
            type: 'object',
            description: '新的调度配置，字段同 create_scheduled_task 的 schedule_config',
            properties: {
              at: { type: 'string', description: '[oneTime] 执行时间，格式 "YYYY-MM-DD HH:mm" / "HH:mm" / "in 5m"' },
              expression: { type: 'string', description: '[cron] 标准 5 位 cron 表达式' },
              time: { type: 'string', description: '[cron] 执行时间，格式 "HH:mm"' },
              weekdays: { type: 'array', items: { type: 'number' }, description: '[cron] 星期几，1=周一~7=周日' },
              months: { type: 'array', items: { type: 'number' }, description: '[cron] 月份，1-12' },
              days: { type: 'array', items: { type: 'number' }, description: '[cron] 日期，1-31' },
              interval_value: { type: 'number', description: '[interval] 间隔数值（必填）' },
              interval_unit: { type: 'string', description: '[interval] 间隔单位：m/h/d', enum: ['m', 'h', 'd'] },
              end_time: { type: 'string', description: '[interval] 截止时间（选填）' },
            },
          },
          schedule: { type: 'string', description: '调度规则字符串（向后兼容，优先使用 schedule_type + schedule_config）' },
          prompt: { type: 'string', description: '新的任务提示词（可选）' },
          timezone: { type: 'string', description: '新的 IANA 时区（可选）' },
          silent: { type: 'boolean', description: '是否静默模式（可选）' },
          output_format: { type: 'string', description: '输出格式："text" 或 "voice"', enum: ['text', 'voice'] },
          tools: { type: 'array', items: { type: 'string' }, description: '新的业务工具名列表（可选）' },
          channel: { type: 'string', description: '新的通道快照', enum: ['qqbot', 'napcat'] },
          scene: { type: 'string', description: '新的场景快照', enum: ['private', 'group'] },
          target_id: { type: 'string', description: '新的目标 ID' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_scheduled_task',
      description: '删除指定定时任务及其执行日志（按 task_id / task_name / latest 定位）。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: '任务 ID（完整 ID 或前 6 位）' },
          task_name: { type: 'string', description: '任务名称（唯一匹配时直接定位，多条返回候选）' },
          latest: { type: 'boolean', description: '定位最近创建的一个任务' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'pause_scheduled_task',
      description: '暂停指定定时任务；暂停后任务不再执行（按 task_id / task_name / latest 定位）。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: '任务 ID（完整 ID 或前 6 位）' },
          task_name: { type: 'string', description: '任务名称（唯一匹配时直接定位，多条返回候选）' },
          latest: { type: 'boolean', description: '定位最近创建的一个任务' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'resume_scheduled_task',
      description: '恢复已暂停的定时任务（按 task_id / task_name / latest 定位）。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: '任务 ID（完整 ID 或前 6 位）' },
          task_name: { type: 'string', description: '任务名称（唯一匹配时直接定位，多条返回候选）' },
          latest: { type: 'boolean', description: '定位最近创建的一个任务' },
        },
        required: [],
      },
    },
  },
]

/**
 * 批量工具定义（宽松局部类型）
 *
 * ToolDefinition 对数组参数的 items 仅允许 { type: string }，
 * 无法表达"元素为完整对象 schema"的批量参数（如 tasks/task_ids）；
 * 批量工具需要嵌套 schema 供模型正确构造参数，故此处用宽松类型声明，
 * 导出 CRON_TOOLS 时统一断言（运行时结构对 LLM 合法）。
 */
const BATCH_CRON_TOOLS: Array<{
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}> = [
  {
    type: 'function',
    function: {
      name: 'batch_create_scheduled_tasks',
      description: '批量创建定时任务（单次最多 20 条），逐条校验并逐条返回成败。适合课表提醒、多个提醒等批量场景。',
      parameters: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            description: '要创建的任务列表（最多 20 条），每项参数与 create_scheduled_task 相同',
            items: {
              type: 'object',
              properties: {
                name: {
                  type: 'string',
                  description: '任务名称',
                },
                schedule_type: {
                  type: 'string',
                  description: '任务类型：oneTime（单次执行）、cron（循环执行）、interval（间隔执行）',
                  enum: ['oneTime', 'cron', 'interval'],
                },
                schedule_config: {
                  type: 'object',
                  description: '调度配置，字段同 create_scheduled_task 的 schedule_config',
                },
                mode: {
                  type: 'string',
                  description: '执行模式：agent / reminder（选填，默认 agent）',
                  enum: ['agent', 'reminder'],
                },
                timezone: {
                  type: 'string',
                  description: 'IANA 时区（选填，默认 Asia/Shanghai）',
                },
                prompt: {
                  type: 'string',
                  description: '任务提示词，执行时发送给 AI 或 reminder 直接发送的内容',
                },
                silent: {
                  type: 'boolean',
                  description: '是否静默模式（选填）',
                },
                output_format: {
                  type: 'string',
                  description: '输出格式："text" 或 "voice"（选填）',
                  enum: ['text', 'voice'],
                },
                tools: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'agent 模式可用业务工具名列表（选填）',
                },
                channel: {
                  type: 'string',
                  description: '通道快照：qqbot / napcat（选填）',
                  enum: ['qqbot', 'napcat'],
                },
                scene: {
                  type: 'string',
                  description: '场景快照：private / group（选填）',
                  enum: ['private', 'group'],
                },
                target_id: {
                  type: 'string',
                  description: '目标 ID（选填）',
                },
                idempotency_key: {
                  type: 'string',
                  description: '幂等键（选填）',
                },
                max_retries: {
                  type: 'number',
                  description: '最大可重试次数（选填，默认 2）',
                },
              },
              required: ['name', 'schedule_type', 'schedule_config', 'prompt'],
            },
          },
        },
        required: ['tasks'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'batch_update_scheduled_tasks',
      description: '批量更新定时任务。支持三种方式（可组合）：shared 统一修改提示词/静默/输出格式；schedule_updates 逐任务修改调度规则；time_shift 批量时间平移（如 "-30m"/"+1h"）。逐条返回结果。',
      parameters: {
        type: 'object',
        properties: {
          task_ids: {
            type: 'array',
            items: { type: 'string' },
            description: '任务 ID 列表（完整 ID 或前 6 位），重复 ID 自动去重',
          },
          shared: {
            type: 'object',
            description: '对所有任务统一修改的字段（选填）',
            properties: {
              prompt: { type: 'string', description: '新的任务提示词' },
              silent: { type: 'boolean', description: '是否静默模式' },
              output_format: { type: 'string', description: '输出格式："text" 或 "voice"', enum: ['text', 'voice'] },
              mode: { type: 'string', description: '新的执行模式', enum: ['agent', 'reminder'] },
              timezone: { type: 'string', description: '新的 IANA 时区' },
              tools: { type: 'array', items: { type: 'string' }, description: '新的业务工具名列表' },
            },
          },
          schedule_updates: {
            type: 'array',
            description: '逐任务修改调度规则（选填），仅对 task_ids 中列出的任务生效',
            items: {
              type: 'object',
              properties: {
                task_id: { type: 'string', description: '任务 ID（完整 ID 或前 6 位）' },
                schedule_type: {
                  type: 'string',
                  description: '任务类型：oneTime / cron / interval',
                  enum: ['oneTime', 'cron', 'interval'],
                },
                schedule_config: {
                  type: 'object',
                  description: '调度配置，字段同 create_scheduled_task 的 schedule_config',
                },
              },
              required: ['task_id', 'schedule_type', 'schedule_config'],
            },
          },
          time_shift: {
            type: 'string',
            description: '时间平移（选填），格式如 "-30m"、"+1h"、"+1d"；单次任务平移目标时刻，循环任务平移日内时分（支持跨日回绕），间隔任务不适用',
          },
        },
        required: ['task_ids'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'batch_delete_scheduled_tasks',
      description: '批量删除定时任务（含执行记录），逐条返回结果。',
      parameters: {
        type: 'object',
        properties: {
          task_ids: {
            type: 'array',
            items: { type: 'string' },
            description: '要删除的任务 ID 列表（完整 ID 或前 6 位），重复 ID 自动去重',
          },
        },
        required: ['task_ids'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'batch_pause_resume_scheduled_tasks',
      description: '批量暂停或恢复定时任务，逐条返回结果。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            description: '操作类型：pause 暂停 / resume 恢复',
            enum: ['pause', 'resume'],
          },
          task_ids: {
            type: 'array',
            items: { type: 'string' },
            description: '任务 ID 列表（完整 ID 或前 6 位），重复 ID 自动去重',
          },
        },
        required: ['action', 'task_ids'],
      },
    },
  },
]

/** 全量定时任务工具（7 个单任务 + 4 个批量） */
export const CRON_TOOLS: ToolDefinition[] = [
  ...CRON_BASE_TOOLS,
  ...(BATCH_CRON_TOOLS as unknown as ToolDefinition[]),
]

// ============ 工具执行路由 ============

/**
 * 路由并执行 cron 相关的 AI 工具调用
 *
 * @param name - 工具名称
 * @param args - 工具参数
 * @param userId - 调用者用户 ID（服务端注入，来自消息发送者，模型不可传递）
 * @returns 执行结果消息
 */
export async function executeCronToolCall(
  name: string,
  args: Record<string, any>,
  userId: string,
): Promise<string> {
  const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
  switch (name) {
    case 'create_scheduled_task':
      return createScheduledTask(userId, safeArgs)
    case 'list_scheduled_tasks':
      return listScheduledTasks(userId)
    case 'get_scheduled_task_detail': {
      const selected = resolveSelectedTask(userId, safeArgs, '查询')
      if ('error' in selected) return selected.error
      return getScheduledTaskDetail(userId, selected.task.id)
    }
    case 'update_scheduled_task': {
      const selected = resolveSelectedTask(userId, safeArgs, '更新')
      if ('error' in selected) return selected.error
      return updateScheduledTask(userId, selected.task, safeArgs)
    }
    case 'delete_scheduled_task': {
      const selected = resolveSelectedTask(userId, safeArgs, '删除')
      if ('error' in selected) return selected.error
      return deleteScheduledTask(userId, selected.task)
    }
    case 'pause_scheduled_task': {
      const selected = resolveSelectedTask(userId, safeArgs, '暂停')
      if ('error' in selected) return selected.error
      return pauseScheduledTask(userId, selected.task)
    }
    case 'resume_scheduled_task': {
      const selected = resolveSelectedTask(userId, safeArgs, '恢复')
      if ('error' in selected) return selected.error
      return resumeScheduledTask(userId, selected.task)
    }
    case 'batch_create_scheduled_tasks':
      return batchCreateScheduledTasks(userId, safeArgs)
    case 'batch_update_scheduled_tasks':
      return batchUpdateScheduledTasks(userId, safeArgs)
    case 'batch_delete_scheduled_tasks':
      return batchDeleteScheduledTasks(userId, safeArgs)
    case 'batch_pause_resume_scheduled_tasks':
      return batchPauseResumeScheduledTasks(userId, safeArgs)
    default:
      return `未知的定时任务工具: ${name}`
  }
}

// ============ 工具实现 ============

/** 每个用户最大活跃任务数（completed/expired 不占额度） */
const MAX_TASKS_PER_USER = 20

/** 创建幂等去重窗口 */
const CREATE_DEDUPE_WINDOW_MS = 5 * 60 * 1000

/**
 * 通过完整 ID 或前 6 位查找用户的任务（第二道归属防线，防前缀匹配撞库）
 */
function findUserTask(userId: string, taskIdOrPrefix: string): CronTask | null {
  const task = getTask(taskIdOrPrefix)
  if (task && task.userId === userId) return task

  const userTasks = getUserTasks(userId)
  const matched = userTasks.filter((t) => t.id.startsWith(taskIdOrPrefix))
  if (matched.length === 1) return matched[0]
  if (matched.length > 1) {
    throw new Error(`任务 ID 前缀 "${taskIdOrPrefix}" 匹配到多个任务，请提供更完整的 ID`)
  }
  return null
}

interface TaskSelectionSuccess {
  task: CronTask
}
interface TaskSelectionError {
  error: string
}
type TaskSelection = TaskSelectionSuccess | TaskSelectionError

function formatCandidateList(label: string, candidates: CronTask[]): string {
  const lines = [`❌ 找到 ${candidates.length} 个${label}，请提供更精确的 task_id：`]
  candidates.forEach((task, index) => {
    lines.push(`${index + 1}. ${task.name}（ID: ${task.id}，状态: ${taskStatusText(task)}）`)
  })
  return lines.join('\n')
}

/**
 * 按 task_id / task_name / latest 选择任务。
 * - task_name 命中多条：返回候选列表，不执行任何修改
 * - latest: true：选择 createdAt 最新的任务；同刻并列时返回候选
 */
function resolveSelectedTask(userId: string, args: Record<string, any>, action: string): TaskSelection {
  const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : ''
  if (taskId) {
    try {
      const task = findUserTask(userId, taskId)
      if (!task) return { error: `❌ 任务不存在，请检查任务 ID` }
      return { task }
    } catch (err) {
      return { error: `❌ ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  const taskName = typeof args.task_name === 'string' ? args.task_name.trim() : ''
  if (taskName) {
    const tasks = getUserTasks(userId)
    const matches = tasks.filter((t) => t.name.trim() === taskName)
    if (matches.length === 0) return { error: `❌ 未找到名为「${taskName}」的定时任务` }
    if (matches.length > 1) return { error: formatCandidateList(`名为「${taskName}」的任务`, matches) }
    return { task: matches[0] }
  }

  if (args.latest === true) {
    const tasks = [...getUserTasks(userId)].sort((a, b) => b.createdAt - a.createdAt)
    if (tasks.length === 0) return { error: '❌ 你还没有定时任务' }
    if (tasks.length > 1 && tasks[0].createdAt === tasks[1].createdAt) {
      const latestCreatedAt = tasks[0].createdAt
      return {
        error: formatCandidateList(
          '最近创建时间相同的任务',
          tasks.filter((t) => t.createdAt === latestCreatedAt),
        ),
      }
    }
    return { task: tasks[0] }
  }

  return { error: `❌ ${action}失败：请提供 task_id、task_name 或 latest:true 以定位任务` }
}

function formatScheduleReadable(task: CronTask): string {
  switch (task.scheduleType) {
    case 'cron':
      return task.scheduleCron ? cronToReadable(task.scheduleCron) : task.scheduleRaw
    case 'every': {
      if (task.scheduleInterval == null) return task.scheduleRaw
      const interval = task.scheduleInterval
      if (interval >= 86400) return `每 ${interval / 86400} 天`
      if (interval >= 3600) return `每 ${interval / 3600} 小时`
      return `每 ${interval / 60} 分钟`
    }
    case 'at': {
      if (task.scheduleAt == null) return task.scheduleRaw
      return formatTimestamp(task.scheduleAt * 1000, task.timezone || DEFAULT_TIMEZONE)
    }
    default:
      return task.scheduleRaw
  }
}

/** 格式化为任务时区的可读时间 */
function formatTimestamp(ms: number, timezone: string = DEFAULT_TIMEZONE): string {
  return formatZonedDateTime(ms, timezone, { second: '2-digit' as const })
}

function truncateText(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}...`
}

function taskTypeText(task: CronTask): string {
  switch (task.scheduleType) {
    case 'at': return '单次'
    case 'every': return '间隔'
    case 'cron': return '循环'
    default: return String(task.scheduleType)
  }
}

function taskStatusText(task: CronTask): string {
  if (task.status === 'completed') return '已完成'
  if (task.status === 'expired') return '已过期'
  if (!task.enabled) return '已暂停'
  if (task.scheduleType === 'at' && task.runCount === 0) return '待执行'
  return '活跃'
}

function parsedScheduleFromTask(task: CronTask): ParsedSchedule {
  const timezone = normalizeTimezone(task.timezone || DEFAULT_TIMEZONE)
  switch (task.scheduleType) {
    case 'cron':
      return { type: 'cron', trigger: 'recurring', timezone, cron: task.scheduleCron }
    case 'every':
      return { type: 'every', trigger: 'recurring', timezone, interval: task.scheduleInterval }
    case 'at':
      return { type: 'at', trigger: 'once', timezone, at: task.scheduleAt, source: 'absolute' }
    default:
      return { type: 'cron', trigger: 'recurring', timezone, cron: task.scheduleCron }
  }
}

/** 切换调度类型时显式写入 null，让 updateTask 清理旧调度列 */
function applyParsedToUpdates(updates: Record<string, any>, parsed: ParsedSchedule, raw: string): void {
  updates.scheduleType = parsed.type
  updates.scheduleRaw = raw
  updates.scheduleCron = null
  updates.scheduleInterval = null
  updates.scheduleAt = null
  updates.endTime = null

  if (parsed.type === 'cron' && parsed.cron) {
    updates.scheduleCron = parsed.cron
  } else if (parsed.type === 'every' && parsed.interval) {
    updates.scheduleInterval = parsed.interval
  } else if (parsed.type === 'at' && parsed.at) {
    updates.scheduleAt = parsed.at
  } else {
    throw new CronValidationError('MISSING_FIELD', '解析后的调度规则缺少必要字段', 'schedule')
  }
}

// schedule_config 严格构建器已抽离到 ./schedule-config，避免 API 路由 → tools → engine 循环依赖
function parseOutputFormatArg(
  args: Record<string, any>,
  fallback?: 'text' | 'voice',
): { value?: 'text' | 'voice'; error?: string } {
  const raw = args.output_format !== undefined ? args.output_format : args.outputFormat
  if (raw === undefined) return { value: fallback }
  if (raw === 'text' || raw === 'voice') return { value: raw }
  return { error: `无效的输出格式 "${String(raw)}"，只支持 "text" 或 "voice"` }
}

function parseModeArg(args: Record<string, any>, fallback: ExecutionMode = 'agent'): { value?: ExecutionMode; error?: string } {
  const raw = args.mode
  if (raw === undefined || raw === null) return { value: fallback }
  if (raw === 'agent' || raw === 'reminder') return { value: raw }
  return { error: `无效的执行模式 "${String(raw)}"，只支持 "agent" 或 "reminder"` }
}

function resolveTaskRoute(
  args: Record<string, any>,
  userId: string,
  current?: Pick<CronTask, 'channel' | 'scene' | 'targetId'>,
): { channel: TaskChannel; scene: TaskScene; targetId: string } {
  let defaultChannel: TaskChannel = current?.channel || 'qqbot'
  if (!current?.channel) {
    try {
      defaultChannel = resolveEffectiveChannel(configManager.getConfig())
    } catch {
      defaultChannel = 'qqbot'
    }
  }

  const channelRaw = args.channel ?? current?.channel ?? defaultChannel
  if (channelRaw !== 'qqbot' && channelRaw !== 'napcat') {
    throw new CronValidationError('INVALID_FORMAT', `无效的通道 "${String(channelRaw)}"，只支持 qqbot 或 napcat`, 'channel')
  }
  const sceneRaw = args.scene ?? current?.scene ?? 'private'
  if (sceneRaw !== 'private' && sceneRaw !== 'group') {
    throw new CronValidationError('INVALID_FORMAT', `无效的场景 "${String(sceneRaw)}"，只支持 private 或 group`, 'scene')
  }

  const explicitTarget = args.target_id ?? args.targetId ?? args.group_id ?? args.groupId
  let targetId: string | undefined
  if (explicitTarget !== undefined && explicitTarget !== null && String(explicitTarget).trim()) {
    targetId = String(explicitTarget).trim()
  } else if (current?.targetId) {
    targetId = current.targetId
  } else if (sceneRaw === 'private') {
    targetId = userId
  }

  if (sceneRaw === 'group' && (!targetId || (current?.scene !== 'group' && explicitTarget === undefined))) {
    throw new CronValidationError('MISSING_FIELD', '群聊定时任务必须提供 target_id（群号）', 'target_id')
  }

  return {
    channel: channelRaw as TaskChannel,
    scene: sceneRaw as TaskScene,
    targetId: targetId || userId,
  }
}

function normalizeToolsArg(raw: unknown): { value?: string[]; error?: string } {
  if (raw === undefined || raw === null) return {}
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== 'string' || !v.trim())) {
    return { error: 'tools 必须是工具名字符串数组' }
  }
  return { value: [...new Set(raw.map((v) => v.trim()))] }
}

function computeInitialNextRunMs(parsed: ParsedSchedule, now: number): number {
  switch (parsed.type) {
    case 'at': {
      if (!parsed.at || parsed.at * 1000 <= now) {
        throw new CronValidationError('PAST_TIME', '单次任务执行时间必须晚于当前时间', 'at')
      }
      return parsed.at * 1000
    }
    case 'every': {
      if (!parsed.interval || parsed.interval < 60) {
        throw new CronValidationError('INVALID_INTERVAL', '间隔任务最小为 1 分钟', 'interval')
      }
      return (Math.floor(now / 1000) + parsed.interval) * 1000
    }
    case 'cron': {
      if (!parsed.cron) {
        throw new CronValidationError('MISSING_FIELD', 'cron 任务缺少表达式', 'cron')
      }
      return calculateNextCron(parsed.cron, Math.floor(now / 1000), parsed.timezone) * 1000
    }
    default:
      throw new CronValidationError('INVALID_FORMAT', `未知调度类型: ${String((parsed as ParsedSchedule).type)}`, 'schedule')
  }
}

interface CreateCoreResult {
  success: boolean
  message: string
  taskId?: string
  taskName?: string
  scheduleRaw?: string
  scheduleType?: string
  nextRunAt?: number | null
  mode?: ExecutionMode
  timezone?: string
  deduplicated?: boolean
}

/**
 * 创建任务核心：
 * 严格校验 → 构建/解析调度 → 额度/幂等去重 → 同一 SQLite 事务写任务+首条 Execution → 注册引擎
 */
function createTaskCore(userId: string, args: Record<string, any>): CreateCoreResult {
  const taskName = typeof args?.name === 'string' ? args.name.trim() : ''
  const scheduleType = typeof args?.schedule_type === 'string' ? args.schedule_type.trim() : ''
  const scheduleConfig = args?.schedule_config
  const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : ''

  if (!taskName) return { success: false, message: '缺少任务名称' }
  if (!scheduleType) return { success: false, message: '缺少任务类型' }
  if (!scheduleConfig || typeof scheduleConfig !== 'object' || Array.isArray(scheduleConfig)) {
    return { success: false, message: '缺少调度配置' }
  }
  if (!prompt) return { success: false, message: '缺少任务提示词' }

  try {
    const now = Date.now()
    const timezone = normalizeTimezone(args.timezone ?? scheduleConfig.timezone ?? DEFAULT_TIMEZONE)
    const modeResult = parseModeArg(args)
    if (modeResult.error) return { success: false, message: modeResult.error }
    const mode = modeResult.value || 'agent'

    const outputFormatResult = parseOutputFormatArg(args, 'text')
    if (outputFormatResult.error) return { success: false, message: outputFormatResult.error }
    const outputFormat = outputFormatResult.value || 'text'

    const toolsResult = normalizeToolsArg(args.tools)
    if (toolsResult.error) return { success: false, message: toolsResult.error }

    const route = resolveTaskRoute(args, userId)
    const built = buildScheduleFromConfig(scheduleType, scheduleConfig, { timezone, now })
    const parsed = parseSchedule(built.schedule, { timezone, now })
    const nextRunAt = computeInitialNextRunMs(parsed, now)
    const idempotencyKey = typeof args.idempotency_key === 'string'
      ? args.idempotency_key
      : typeof args.idempotencyKey === 'string'
        ? args.idempotencyKey
        : undefined
    const maxRetriesRaw = args.max_retries ?? args.maxRetries
    const maxRetries = maxRetriesRaw === undefined ? 2 : Number(maxRetriesRaw)
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) {
      return { success: false, message: 'max_retries 必须是 0-10 的整数' }
    }

    const atomic = createTaskWithExecution({
      userId,
      name: taskName,
      description: typeof args.description === 'string' ? args.description.trim() || undefined : undefined,
      schedule: built.schedule,
      prompt,
      tools: toolsResult.value,
      endTime: built.endTime,
      silent: Boolean(args.silent),
      outputFormat,
      scheduleType: parsed.type,
      scheduleCron: parsed.type === 'cron' ? parsed.cron : null,
      scheduleInterval: parsed.type === 'every' ? parsed.interval : null,
      scheduleAt: parsed.type === 'at' ? parsed.at : null,
      nextRunAt,
      idempotencyKey,
      mode,
      timezone,
      channel: route.channel,
      scene: route.scene,
      targetId: route.targetId,
      maxRetries,
      firstExecutionAt: nextRunAt,
      maxTasks: MAX_TASKS_PER_USER,
      dedupeWindowMs: CREATE_DEDUPE_WINDOW_MS,
    }, now)

    if (atomic.quotaExceeded) {
      return {
        success: false,
        message: `已达 ${MAX_TASKS_PER_USER} 个活跃任务上限（当前 ${atomic.activeCount ?? MAX_TASKS_PER_USER} 个），请先删除不需要的任务再创建`,
      }
    }

    if (!atomic.task) {
      return { success: false, message: '任务保存失败' }
    }

    if (!atomic.created) {
      const existing = atomic.task
      logger.logSystem('cron.task_deduplicated', {
        userId,
        taskId: existing.id,
        duplicateType: atomic.duplicateType,
        idempotencyKey: idempotencyKey || undefined,
      })
      return {
        success: true,
        message: `已存在相同任务「${existing.name}」（ID: ${existing.id}），未重复创建`,
        taskId: existing.id,
        taskName: existing.name,
        scheduleRaw: existing.scheduleRaw,
        scheduleType: existing.scheduleType,
        nextRunAt: existing.nextRunAt ?? null,
        mode: existing.mode,
        timezone: existing.timezone,
        deduplicated: true,
      }
    }

    const task = atomic.task
    logger.logSystem('cron.task_created', {
      userId,
      taskId: task.id,
      taskName: task.name,
      scheduleType: parsed.type,
      schedule: built.schedule,
      mode,
      timezone,
      channel: route.channel,
      scene: route.scene,
      targetId: route.targetId,
    })

    // 注册引擎（首条 pending 已在事务内写入，register 只负责入堆）
    getCronEngine().registerTask(buildEngineTaskFromCronTask(task))

    return {
      success: true,
      message: '创建成功',
      taskId: task.id,
      taskName: task.name,
      scheduleRaw: built.schedule,
      scheduleType: parsed.type,
      nextRunAt: task.nextRunAt ?? nextRunAt,
      mode: task.mode,
      timezone: task.timezone,
    }
  } catch (error) {
    const message = error instanceof Error
      ? (error instanceof CronValidationError ? `[${error.code}] ${error.message}` : error.message)
      : String(error)
    logger.logSystem('cron.task_created', {
      userId,
      taskName,
      success: false,
      error: message,
    })
    return { success: false, message }
  }
}

/**
 * 创建定时任务（单任务工具入口：核心逻辑 + 回显）
 */
async function createScheduledTask(userId: string, args: Record<string, any>): Promise<string> {
  const core = createTaskCore(userId, args)

  if (!core.success || !core.taskId) {
    return `创建失败：${core.message}`
  }

  if (core.deduplicated) {
    return `⏳ ${core.message}`
  }

  const repeatText = core.scheduleType === 'at' ? '一次性' : '重复执行'
  const silentText = args.silent ? '，静默模式' : ''
  const nextRunText = core.nextRunAt ? formatTimestamp(core.nextRunAt, core.timezone) : '—'
  const modeText = core.mode === 'reminder' ? 'reminder（零 LLM 直发）' : 'agent（多步工具）'

  return `定时任务创建成功！

任务名称：${core.taskName}
调度规则：${core.scheduleRaw}
触发类型：${repeatText}
执行模式：${modeText}${silentText}
时区：${core.timezone || DEFAULT_TIMEZONE}
下次执行：${nextRunText}
任务 ID：${core.taskId}`
}

/**
 * 列出用户的所有定时任务
 */
async function listScheduledTasks(userId: string): Promise<string> {
  const tasks = getUserTasks(userId)

  if (tasks.length === 0) {
    return '你还没有定时任务。\n\n💡 直接告诉我你想定时做什么，我来帮你创建～'
  }

  const activeCount = getUserTaskCount(userId)
  const lines: string[] = []
  lines.push(`📋 你的定时任务列表（活跃 ${activeCount}/${MAX_TASKS_PER_USER}，共 ${tasks.length} 条）`)
  lines.push('')

  tasks.forEach((task, index) => {
    const repeatIcon = task.scheduleType === 'at' ? '1️⃣' : '🔁'
    lines.push(`${index + 1}. ${repeatIcon} ${task.name}`)
    lines.push(`   ⏰ ${formatScheduleReadable(task)}`)
    lines.push(`   类型: ${taskTypeText(task)} | 状态: ${taskStatusText(task)} | 模式: ${task.mode}`)
    lines.push(`   下次执行: ${task.nextRunAt ? formatTimestamp(task.nextRunAt, task.timezone) : '—'}（${task.timezone}）`)
    lines.push(`   上次执行: ${task.lastRunStatus === 'success' ? '✅' : task.lastRunStatus ? '❌' : '—'}`)
    lines.push(`   📝 ${task.prompt.slice(0, 40)}${task.prompt.length > 40 ? '...' : ''}`)
    lines.push(`   🆔 ${task.id.slice(0, 8)} | 已执行 ${task.runCount} 次`)
    if (index < tasks.length - 1) {
      lines.push('')
    }
  })

  lines.push('')
  lines.push('---')
  lines.push('💡 可以对我说：')
  lines.push('  • "修改任务 xxx 的名称为..."')
  lines.push('  • "删除任务 xxx"')
  lines.push('  • "暂停/恢复任务 xxx"')
  lines.push('  • "查看任务 xxx 的详情"')

  return lines.join('\n')
}

/**
 * 获取任务详情和执行日志
 */
async function getScheduledTaskDetail(userId: string, taskIdOrPrefix: string): Promise<string> {
  const task = findUserTask(userId, taskIdOrPrefix)
  if (!task) {
    return '❌ 任务不存在，请检查任务 ID'
  }

  const logs = getTaskLogs(task.id, 5)
  const lines: string[] = []

  lines.push(`📋 任务详情：${task.name}`)
  lines.push('')
  lines.push(`🆔 任务 ID：${task.id}`)
  lines.push(`⏰ 调度规则：${formatScheduleReadable(task)}`)
  lines.push(`📝 提示词：${task.prompt}`)
  lines.push(`🔁 重复执行：${task.scheduleType === 'at' ? '否' : '是'}`)
  lines.push(`⚙️ 执行模式：${task.mode === 'reminder' ? 'reminder（零 LLM 直发）' : 'agent（多步工具）'}`)
  lines.push(`🌏 时区：${task.timezone}`)
  lines.push(`📡 路由：${task.channel}/${task.scene}/${task.targetId || task.userId}`)
  lines.push(`🔕 静默模式：${task.silent ? '是' : '否'}`)
  lines.push(`📤 输出格式：${task.outputFormat}`)
  lines.push(`📊 状态：${taskStatusText(task)}${task.enabled ? '' : '（用户暂停）'}`)
  lines.push(`📈 已执行：${task.runCount} 次`)
  lines.push(`🕐 创建时间：${formatTimestamp(task.createdAt, task.timezone)}`)

  if (task.nextRunAt) {
    lines.push(`⏭️ 下次执行：${formatTimestamp(task.nextRunAt, task.timezone)}`)
  }
  if (task.lastRunAt) {
    lines.push(`⏮️ 上次执行：${formatTimestamp(task.lastRunAt, task.timezone)}`)
    if (task.lastRunStatus) {
      const statusIcon = task.lastRunStatus === 'success' ? '✅' : task.lastRunStatus === 'timeout' ? '⏱️' : '❌'
      lines.push(`   结果：${statusIcon} ${task.lastRunStatus}`)
    }
  }

  if (logs.length > 0) {
    lines.push('')
    lines.push(`📜 最近 ${logs.length} 条执行日志：`)
    logs.forEach((log, index) => {
      const statusIcon = log.status === 'success' ? '✅' : log.status === 'timeout' ? '⏱️' : '❌'
      // 执行结果摘要（成功取 result，失败取 error，截断 80 字）
      const summary = log.result
        ? ` | 结果: ${truncateText(log.result, 80)}`
        : log.error
          ? ` | 错误: ${truncateText(log.error, 80)}`
          : ''
      lines.push(`  ${index + 1}. ${statusIcon} ${formatTimestamp(log.executedAt)} | 尝试 ${log.attempts} 次${summary}`)
    })
  }

  return lines.join('\n')
}

/**
 * 更新定时任务
 *
 * 调度更新支持两种入参：
 * - schedule_type + schedule_config（结构化，优先）
 * - schedule 调度串
 *
 * 改调度时走重建流程：取消 pending → 更新字段并清空终态（重新激活）→
 * 重建 Execution → 注册引擎
 */
async function updateScheduledTask(
  userId: string,
  task: CronTask,
  args: Record<string, any>,
): Promise<string> {
  try {
    const now = Date.now()
    const updates: Record<string, any> = {}
    const changes: string[] = []
    let scheduleChanged = false
    let parsed: ParsedSchedule | undefined

    let targetTimezone = task.timezone || DEFAULT_TIMEZONE
    if (args.timezone !== undefined) {
      targetTimezone = normalizeTimezone(args.timezone)
      if (targetTimezone !== task.timezone) {
        updates.timezone = targetTimezone
        changes.push(`时区 → ${targetTimezone}`)
        if (task.scheduleType === 'cron') scheduleChanged = true
      }
    }

    const modeResult = parseModeArg(args, task.mode || 'agent')
    if (modeResult.error) return `更新失败：${modeResult.error}`
    if (args.mode !== undefined && modeResult.value !== task.mode) {
      updates.mode = modeResult.value
      changes.push(`执行模式 → ${modeResult.value}`)
    }

    const outputResult = parseOutputFormatArg(args)
    if (outputResult.error) return `更新失败：${outputResult.error}`
    if (outputResult.value !== undefined && outputResult.value !== task.outputFormat) {
      updates.outputFormat = outputResult.value
      changes.push(`输出格式 → ${updates.outputFormat}`)
    }

    if (args.tools !== undefined) {
      const toolsResult = normalizeToolsArg(args.tools)
      if (toolsResult.error) return `更新失败：${toolsResult.error}`
      updates.tools = toolsResult.value ?? []
      changes.push(toolsResult.value?.length ? `工具 → ${toolsResult.value.join(', ')}` : '工具 → 清空（默认业务工具）')
    }

    if (args.name !== undefined && typeof args.name === 'string' && args.name.trim()) {
      updates.name = args.name.trim()
      changes.push(`名称 → "${args.name.trim()}"`)
    }
    if (args.prompt !== undefined && typeof args.prompt === 'string' && args.prompt.trim()) {
      updates.prompt = args.prompt.trim()
      changes.push('提示词已更新')
    }
    if (args.silent !== undefined) {
      updates.silent = Boolean(args.silent)
      changes.push(`静默模式 → ${updates.silent ? '是' : '否'}`)
    }

    const routeTouched = ['channel', 'scene', 'target_id', 'targetId', 'group_id', 'groupId']
      .some((key) => args[key] !== undefined)
    if (routeTouched) {
      const route = resolveTaskRoute(args, userId, task)
      if (route.channel !== task.channel) {
        updates.channel = route.channel
        changes.push(`通道 → ${route.channel}`)
      }
      if (route.scene !== task.scene) {
        updates.scene = route.scene
        changes.push(`场景 → ${route.scene}`)
      }
      if (route.targetId !== task.targetId) {
        updates.targetId = route.targetId
        changes.push(`目标 → ${route.targetId}`)
      }
    }

    if (args.schedule_type !== undefined || args.schedule_config !== undefined) {
      if (!args.schedule_type || !args.schedule_config || typeof args.schedule_config !== 'object' || Array.isArray(args.schedule_config)) {
        return '更新失败：修改调度需要同时提供 schedule_type 和 schedule_config'
      }
      const built = buildScheduleFromConfig(String(args.schedule_type), args.schedule_config, {
        timezone: targetTimezone,
        now,
      })
      parsed = parseSchedule(built.schedule, { timezone: targetTimezone, now })
      applyParsedToUpdates(updates, parsed, built.schedule)
      if (built.endTime !== undefined) updates.endTime = built.endTime
      changes.push(`调度规则 → "${built.schedule}"`)
      scheduleChanged = true
    } else if (args.schedule !== undefined && typeof args.schedule === 'string' && args.schedule.trim()) {
      parsed = parseSchedule(args.schedule.trim(), { timezone: targetTimezone, now })
      applyParsedToUpdates(updates, parsed, args.schedule.trim())
      changes.push(`调度规则 → "${args.schedule.trim()}"`)
      scheduleChanged = true
    }

    if (scheduleChanged) {
      if (!parsed) parsed = parsedScheduleFromTask({ ...task, ...updates, timezone: targetTimezone } as CronTask)
      const updatedTaskForCalc = { ...task, ...updates, timezone: targetTimezone } as CronTask
      const nextRunSeconds = calculateNextRun(updatedTaskForCalc, now)
      updates.nextRunAt = nextRunSeconds * 1000
      if (!task.enabled) {
        updates.enabled = true
        changes.push('状态 → 重新启用')
      }
      updates.status = null
    }

    if (Object.keys(updates).length === 0) {
      return '⚠️ 没有提供任何要修改的内容。可以修改：名称(name)、调度规则(schedule 或 schedule_type+schedule_config)、提示词(prompt)、静默模式(silent)、输出格式(output_format)、模式(mode)、时区(timezone)、路由(channel/scene/target_id)'
    }

    if (scheduleChanged) {
      cancelPendingByTask(task.id)
    }

    updateTask(task.id, updates)
    const updatedTask = { ...task, ...updates, status: undefined } as CronTask

    if (scheduleChanged && parsed) {
      createFirstExecution(updatedTask, parsedToScheduleConfig(parsed))
    } else {
      const updatedEngineTask = buildEngineTaskFromCronTask(updatedTask)
      refreshPendingExecutionSnapshots(updatedEngineTask)
      getCronEngine().registerTask(updatedEngineTask)
    }

    logger.logSystem('cron.task_updated', {
      userId,
      taskId: task.id,
      taskName: task.name,
      scheduleType: (updates.scheduleType as string) || task.scheduleType,
      changes,
    })

    return `✅ 任务「${task.name}」已更新：\n${changes.map((c) => `  • ${c}`).join('\n')}`
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return `更新失败：${message}`
  }
}

/**
 * 删除定时任务（含执行记录与引擎缓存清理）
 */
async function deleteScheduledTask(userId: string, task: CronTask): Promise<string> {
  const taskName = task.name
  const taskId = task.id

  deleteExecutionsByTask(taskId)
  deleteTask(taskId)
  getCronEngine().unregisterTask(taskId)

  logger.logSystem('cron.task_deleted', {
    userId,
    taskId,
    taskName,
    scheduleType: task.scheduleType,
  })

  return `✅ 已删除任务「${taskName}」`
}

// ============ 暂停 / 恢复（单工具 + 批量共用核心） ============

interface PauseResumeCoreResult {
  success: boolean
  message: string
  changed: boolean
}

function pauseTaskCore(task: CronTask): PauseResumeCoreResult {
  if (task.status) {
    return { success: false, message: '任务已终态，无需暂停', changed: false }
  }
  if (!task.enabled) {
    return { success: true, message: '已经是暂停状态', changed: false }
  }

  updateTask(task.id, { enabled: false })
  cancelPendingByTask(task.id)
  getCronEngine().unregisterTask(task.id)

  logger.logSystem('cron.task_paused', {
    userId: task.userId,
    taskId: task.id,
    taskName: task.name,
    scheduleType: task.scheduleType,
  })

  return { success: true, message: '已暂停', changed: true }
}

function resumeTaskCore(task: CronTask): PauseResumeCoreResult {
  if (task.status) {
    return { success: false, message: '已完成的单次任务无法恢复，请修改调度规则', changed: false }
  }
  if (task.enabled) {
    return { success: true, message: '已经是启用状态', changed: false }
  }

  try {
    const now = Date.now()
    const parsed = parsedScheduleFromTask(task)
    const nextRunSeconds = calculateNextRun(task, now)
    const updates = { enabled: true, nextRunAt: nextRunSeconds * 1000 }

    cancelPendingByTask(task.id)
    updateTask(task.id, updates)

    const resumedTask = { ...task, ...updates } as CronTask
    createFirstExecution(resumedTask, parsedToScheduleConfig(parsed))

    logger.logSystem('cron.task_resumed', {
      userId: task.userId,
      taskId: task.id,
      taskName: task.name,
      scheduleType: task.scheduleType,
    })

    return { success: true, message: '已恢复', changed: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { success: false, message: `恢复失败：${message}`, changed: false }
  }
}

async function pauseScheduledTask(userId: string, task: CronTask): Promise<string> {
  const result = pauseTaskCore(task)
  if (!result.success) return `⚠️ 任务「${task.name}」${result.message}`
  if (!result.changed) return `⚠️ 任务「${task.name}」${result.message}`
  return `⏸️ 已暂停任务「${task.name}」\n💡 对我说"恢复任务 ${task.id.slice(0, 8)}"可以重新启用`
}

async function resumeScheduledTask(userId: string, task: CronTask): Promise<string> {
  const result = resumeTaskCore(task)
  if (result.message === '已完成的单次任务无法恢复，请修改调度规则') {
    return `⚠️ ${result.message}`
  }
  if (!result.success) {
    return `❌ 无法恢复任务「${task.name}」：${result.message}`
  }
  if (!result.changed) {
    return `⚠️ 任务「${task.name}」${result.message}`
  }
  return `✅ 已恢复任务「${task.name}」`
}

// ============ 批量工具 ============

/** 批量操作单次调用上限 */
const MAX_BATCH = 20

/** 批量操作单条结果 */
interface BatchItemResult {
  /** 任务 ID（解析失败时为传入的原始 ID，创建失败时为 '-'） */
  taskId: string
  /** 任务名称（解析失败时为传入的原始 ID） */
  name: string
  success: boolean
  message: string
}

/**
 * 格式化批量操作结果（spec 5.4 统一格式：汇总行 + 逐条明细）
 */
function formatBatchResult(results: BatchItemResult[]): string {
  const successCount = results.filter((r) => r.success).length
  const failCount = results.length - successCount

  const lines: string[] = [`批量操作完成：成功 ${successCount} / 失败 ${failCount}`]
  for (const r of results) {
    lines.push(`${r.success ? '✅' : '❌'} ${r.taskId.slice(0, 8)} ${r.name}: ${r.message}`)
  }
  return lines.join('\n')
}

/**
 * 记录批量操作日志（cron.batch_op：操作类型、总数、去重数、成功/失败数）
 */
function logBatchOp(op: string, userId: string, total: number, dedup: number, results: BatchItemResult[]): void {
  const successCount = results.filter((r) => r.success).length
  logger.logSystem('cron.batch_op', {
    op,
    userId,
    total,
    dedup,
    success: successCount,
    failed: results.length - successCount,
  })
}

/**
 * 批量操作去重：task_ids 重复时保留首个，返回去重后列表与去重数量
 */
function dedupeTaskIds(taskIds: unknown): { ids: string[]; dedup: number } {
  const seen = new Set<string>()
  const ids: string[] = []
  let dedup = 0
  for (const raw of taskIds as unknown[]) {
    const id = String(raw)
    if (seen.has(id)) {
      dedup++
      continue
    }
    seen.add(id)
    ids.push(id)
  }
  return { ids, dedup }
}

/**
 * 批量条目归属解析：findUserTask 解析 + 校验归属，
 * 不存在/非本人任务 → 统一"任务不存在"（不泄露他人任务信息）
 */
function resolveBatchTask(userId: string, taskId: string): { task: CronTask } | { error: BatchItemResult } {
  try {
    const task = findUserTask(userId, taskId)
    if (!task) {
      return { error: { taskId, name: taskId, success: false, message: '任务不存在' } }
    }
    return { task }
  } catch (error) {
    // findUserTask 抛出（如前缀匹配到多个任务）→ 该条失败，不中断批次
    const message = error instanceof Error ? error.message : String(error)
    return { error: { taskId, name: taskId, success: false, message } }
  }
}

/**
 * 应用调度变更并重建 Execution（批量改调度/时间平移共用）
 *
 * 重算 next_run → 清空终态（重新激活）→ 取消旧 pending → 落库 →
 * 重建 Execution 并注册引擎
 */
function applyScheduleChangeAndRebuild(
  task: CronTask,
  updates: Record<string, any>,
  parsed: ParsedSchedule,
): void {
  const merged = { ...task, ...updates } as CronTask
  const nextRunSeconds = calculateNextRun(merged, Date.now())
  updates.nextRunAt = nextRunSeconds * 1000
  updates.status = null
  if (!task.enabled) updates.enabled = true

  cancelPendingByTask(task.id)
  updateTask(task.id, updates)

  const updatedTask = { ...task, ...updates, status: undefined } as CronTask
  createFirstExecution(updatedTask, parsedToScheduleConfig(parsed))
}

/**
 * 批量创建定时任务
 *
 * 空 tasks / 超过 20 条 → 整体拒绝；逐条校验参数与额度，单条失败不中断
 */
async function batchCreateScheduledTasks(userId: string, args: Record<string, any>): Promise<string> {
  const tasks = args?.tasks

  if (!Array.isArray(tasks) || tasks.length === 0) {
    return '批量创建失败：tasks 不能为空'
  }
  if (tasks.length > MAX_BATCH) {
    return `批量创建失败：批量创建最多 ${MAX_BATCH} 条，本次 ${tasks.length} 条`
  }

  const results: BatchItemResult[] = []
  for (const item of tasks) {
    const fallbackName =
      item && typeof item === 'object' && typeof (item as any).name === 'string'
        ? (item as any).name
        : '未命名任务'
    try {
      const core = createTaskCore(userId, item)
      results.push({
        taskId: core.taskId ?? '-',
        name: core.taskName ?? fallbackName,
        success: core.success,
        message: core.success
          ? core.deduplicated
            ? core.message
            : `创建成功，下次执行：${core.nextRunAt ? formatTimestamp(core.nextRunAt, core.timezone) : '—'}`
          : core.message,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      results.push({ taskId: '-', name: fallbackName, success: false, message })
    }
  }

  logBatchOp('batch_create', userId, tasks.length, 0, results)
  return formatBatchResult(results)
}

/**
 * 批量更新定时任务
 *
 * 支持 shared（统一改字段）/ schedule_updates（逐任务改调度）/ time_shift（批量时间平移），
 * 三者可组合；逐条归属校验，单条失败不中断
 */
async function batchUpdateScheduledTasks(userId: string, args: Record<string, any>): Promise<string> {
  const taskIds = args?.task_ids
  const shared = args?.shared
  const scheduleUpdates = args?.schedule_updates
  const timeShift = args?.time_shift

  if (!Array.isArray(taskIds) || taskIds.length === 0) {
    return '批量更新失败：task_ids 不能为空'
  }

  const hasShared = shared !== undefined && shared !== null && typeof shared === 'object'
  const hasScheduleUpdates = Array.isArray(scheduleUpdates) && scheduleUpdates.length > 0
  const hasTimeShift = typeof timeShift === 'string' && timeShift.trim().length > 0

  if (!hasShared && !hasScheduleUpdates && !hasTimeShift) {
    return '批量更新失败：请至少提供 shared、schedule_updates 或 time_shift 之一'
  }

  // time_shift 秒数解析（整体参数）：格式非法时每条都返回格式错误，不中断批次
  let shiftSec: number | null = null
  if (hasTimeShift) {
    shiftSec = parseTimeShiftSeconds(timeShift.trim())
  }

  const { ids, dedup } = dedupeTaskIds(taskIds)
  const results: BatchItemResult[] = []

  for (const taskId of ids) {
    const resolved = resolveBatchTask(userId, taskId)
    if ('error' in resolved) {
      results.push(resolved.error)
      continue
    }
    const task = resolved.task

    try {
      const updates: Record<string, any> = {}
      const changes: string[] = []
      let parsed: ParsedSchedule | undefined
      let scheduleChanged = false
      let timeShifted = false

      // 1. shared 统一字段
      if (hasShared) {
        if (typeof shared.prompt === 'string' && shared.prompt.trim()) {
          updates.prompt = shared.prompt.trim()
          changes.push('提示词已更新')
        }
        if (shared.silent !== undefined) {
          updates.silent = Boolean(shared.silent)
          changes.push(`静默模式 → ${updates.silent ? '是' : '否'}`)
        }
        const sharedOutput = parseOutputFormatArg(shared)
        if (sharedOutput.error) {
          results.push({ taskId: task.id, name: task.name, success: false, message: sharedOutput.error })
          continue
        }
        if (sharedOutput.value !== undefined) {
          updates.outputFormat = sharedOutput.value
          changes.push(`输出格式 → ${updates.outputFormat}`)
        }
        if (shared.mode !== undefined) {
          const sharedMode = parseModeArg(shared, task.mode)
          if (sharedMode.error) {
            results.push({ taskId: task.id, name: task.name, success: false, message: sharedMode.error })
            continue
          }
          updates.mode = sharedMode.value
          changes.push(`执行模式 → ${updates.mode}`)
        }
        if (shared.timezone !== undefined) {
          const tz = normalizeTimezone(shared.timezone)
          if (tz !== task.timezone) {
            updates.timezone = tz
            changes.push(`时区 → ${tz}`)
            if (task.scheduleType === 'cron') scheduleChanged = true
          }
        }
        if (shared.tools !== undefined) {
          const toolsResult = normalizeToolsArg(shared.tools)
          if (toolsResult.error) {
            results.push({ taskId: task.id, name: task.name, success: false, message: toolsResult.error })
            continue
          }
          updates.tools = toolsResult.value ?? []
          changes.push('工具已更新')
        }
      }

      // 2. schedule_updates 逐任务改调度
      if (hasScheduleUpdates) {
        const entry = scheduleUpdates.find(
          (u: any) => u && typeof u === 'object' && String(u.task_id) === taskId,
        )
        if (entry) {
          if (!entry.schedule_type || !entry.schedule_config || typeof entry.schedule_config !== 'object') {
            results.push({
              taskId: task.id,
              name: task.name,
              success: false,
              message: '修改调度需要同时提供 schedule_type 和 schedule_config',
            })
            continue
          }
          const entryTimezone = updates.timezone ?? task.timezone ?? DEFAULT_TIMEZONE
          const built = buildScheduleFromConfig(String(entry.schedule_type), entry.schedule_config, {
            timezone: entryTimezone,
            now: Date.now(),
          })
          parsed = parseSchedule(built.schedule, { timezone: entryTimezone, now: Date.now() })
          applyParsedToUpdates(updates, parsed, built.schedule)
          if (built.endTime !== undefined) {
            updates.endTime = built.endTime
          }
          changes.push(`调度规则 → "${built.schedule}"`)
          scheduleChanged = true
        }
      }

      // 3. time_shift 批量时间平移
      if (hasTimeShift) {
        if (shiftSec === null) {
          results.push({
            taskId: task.id,
            name: task.name,
            success: false,
            message: `无效的时间平移格式 "${timeShift}"，支持如 "+30m" / "-1h" / "+1d"`,
          })
          continue
        }
        const shiftInput = {
          scheduleType: task.scheduleType,
          scheduleAt: updates.scheduleAt !== undefined ? updates.scheduleAt : task.scheduleAt,
          scheduleCron: updates.scheduleCron !== undefined ? updates.scheduleCron : task.scheduleCron,
        }
        const shiftResult = applyTimeShift(shiftInput, shiftSec)
        if (!shiftResult.ok) {
          results.push({ taskId: task.id, name: task.name, success: false, message: shiftResult.reason })
          continue
        }
        if (shiftResult.scheduleAt !== undefined) {
          updates.scheduleAt = shiftResult.scheduleAt
        }
        if (shiftResult.scheduleCron !== undefined) {
          updates.scheduleCron = shiftResult.scheduleCron
        }
        changes.push(`时间平移 ${timeShift}`)
        scheduleChanged = true
        timeShifted = true
      }

      if (!scheduleChanged && Object.keys(updates).length === 0) {
        results.push({
          taskId: task.id,
          name: task.name,
          success: false,
          message: '没有提供该任务的更新内容',
        })
        continue
      }

      if (scheduleChanged) {
        applyScheduleChangeAndRebuild(
          task,
          updates,
          parsed ?? parsedScheduleFromTask({ ...task, ...updates } as CronTask),
        )
      } else {
        updateTask(task.id, updates)
        const updatedTask = { ...task, ...updates } as CronTask
        const updatedEngineTask = buildEngineTaskFromCronTask(updatedTask)
        refreshPendingExecutionSnapshots(updatedEngineTask)
        getCronEngine().registerTask(updatedEngineTask)
      }

      logger.logSystem('cron.task_updated', {
        userId,
        taskId: task.id,
        taskName: task.name,
        scheduleType: (updates.scheduleType as string) || task.scheduleType,
        ...(timeShifted ? { reason: 'time_shift' } : {}),
        changes,
      })

      results.push({ taskId: task.id, name: task.name, success: true, message: changes.join('；') || '已更新' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      results.push({ taskId: task.id, name: task.name, success: false, message })
    }
  }

  logBatchOp('batch_update', userId, ids.length, dedup, results)
  return formatBatchResult(results)
}

/**
 * 批量删除定时任务（含执行记录与引擎缓存清理），逐条归属校验
 */
async function batchDeleteScheduledTasks(userId: string, args: Record<string, any>): Promise<string> {
  const taskIds = args?.task_ids

  if (!Array.isArray(taskIds) || taskIds.length === 0) {
    return '批量删除失败：task_ids 不能为空'
  }

  const { ids, dedup } = dedupeTaskIds(taskIds)
  const results: BatchItemResult[] = []

  for (const taskId of ids) {
    const resolved = resolveBatchTask(userId, taskId)
    if ('error' in resolved) {
      results.push(resolved.error)
      continue
    }
    const task = resolved.task

    try {
      // 先清执行记录（含 pending），再删任务，最后注销引擎缓存
      deleteExecutionsByTask(task.id)
      deleteTask(task.id)
      getCronEngine().unregisterTask(task.id)

      logger.logSystem('cron.task_deleted', {
        userId,
        taskId: task.id,
        taskName: task.name,
        scheduleType: task.scheduleType,
      })

      results.push({ taskId: task.id, name: task.name, success: true, message: '已删除' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      results.push({ taskId: task.id, name: task.name, success: false, message })
    }
  }

  logBatchOp('batch_delete', userId, ids.length, dedup, results)
  return formatBatchResult(results)
}

/**
 * 批量暂停/恢复定时任务，逐条归属校验；终态任务由核心逻辑拒绝
 */
async function batchPauseResumeScheduledTasks(userId: string, args: Record<string, any>): Promise<string> {
  const action = args?.action
  const taskIds = args?.task_ids

  if (action !== 'pause' && action !== 'resume') {
    return '批量操作失败：action 必须为 pause 或 resume'
  }
  if (!Array.isArray(taskIds) || taskIds.length === 0) {
    return `批量${action === 'pause' ? '暂停' : '恢复'}失败：task_ids 不能为空`
  }

  const { ids, dedup } = dedupeTaskIds(taskIds)
  const results: BatchItemResult[] = []

  for (const taskId of ids) {
    const resolved = resolveBatchTask(userId, taskId)
    if ('error' in resolved) {
      results.push(resolved.error)
      continue
    }
    const task = resolved.task

    try {
      const core = action === 'pause' ? pauseTaskCore(task) : resumeTaskCore(task)
      results.push({ taskId: task.id, name: task.name, success: core.success, message: core.message })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      results.push({ taskId: task.id, name: task.name, success: false, message })
    }
  }

  logBatchOp(`batch_${action}`, userId, ids.length, dedup, results)
  return formatBatchResult(results)
}

// ============ 新架构引擎集成 ============

import { getCronEngine } from './engine'
import {
  createExecution,
  computeNextExecutionTime,
  cancelPendingByTask,
  deleteExecutionsByTask,
  refreshPendingExecutionSnapshots,
} from './engine/processor'
import type { ScheduleConfig, Task as EngineTask } from './engine/types'

/**
 * CronTask → 引擎 Task（刷新引擎缓存用）
 */
function buildEngineTaskFromCronTask(task: CronTask): EngineTask {
  return {
    id: task.id,
    userId: task.userId,
    name: task.name,
    description: task.description,
    schedule: parsedToScheduleConfig(parsedScheduleFromTask(task)),
    scheduleRaw: task.scheduleRaw,
    prompt: task.prompt,
    tools: task.tools,
    outputFormat: task.outputFormat,
    enabled: task.enabled,
    status: task.status,
    endTime: task.endTime,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    // 旧格式字段（API 兼容前端）
    scheduleType: task.scheduleType,
    scheduleCron: task.scheduleCron,
    scheduleInterval: task.scheduleInterval,
    scheduleAt: task.scheduleAt != null ? task.scheduleAt * 1000 : undefined,
    nextRunAt: task.nextRunAt,
    runCount: task.runCount,
    silent: task.silent,
    mode: task.mode,
    timezone: task.timezone,
    channel: task.channel,
    scene: task.scene,
    targetId: task.targetId,
  }
}

/**
 * 创建任务后生成第一条 Execution（新架构）
 *
 * 当 createTask 成功后，计算首次执行时间并创建 Execution 记录。
 * 同时注册到引擎。
 *
 * @param task - 创建的 CronTask
 * @param parsedSchedule - 解析后的调度配置
 */
export function createFirstExecution(
  task: CronTask,
  parsedSchedule: ScheduleConfig,
  maxRetries: number = 2,
): void {
  const engine = getCronEngine()

  const engineTask: EngineTask = {
    id: task.id,
    userId: task.userId,
    name: task.name,
    description: task.description,
    schedule: parsedSchedule,
    scheduleRaw: task.scheduleRaw,
    prompt: task.prompt,
    tools: task.tools,
    outputFormat: task.outputFormat,
    enabled: task.enabled,
    status: task.status,
    endTime: task.endTime,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    scheduleType: task.scheduleType,
    scheduleCron: task.scheduleCron,
    scheduleInterval: task.scheduleInterval,
    scheduleAt: task.scheduleAt != null ? task.scheduleAt * 1000 : undefined,
    nextRunAt: task.nextRunAt,
    runCount: task.runCount,
    silent: task.silent,
    mode: task.mode,
    timezone: task.timezone,
    channel: task.channel,
    scene: task.scene,
    targetId: task.targetId,
  }

  // 首次执行时间以落库的 nextRunAt 为准；缺失时再计算
  const firstExecTime = task.nextRunAt
    ?? computeNextExecutionTime(engineTask, Date.now())
  if (firstExecTime) {
    createExecution({
      taskId: task.id,
      userId: task.userId,
      scheduledAt: firstExecTime,
      status: 'pending',
      scheduleType: parsedSchedule.type,
      taskName: task.name,
      prompt: task.prompt,
      tools: task.tools ? JSON.stringify(task.tools) : undefined,
      outputFormat: task.outputFormat,
      mode: task.mode,
      timezone: task.timezone,
      channel: task.channel,
      scene: task.scene,
      targetId: task.targetId,
      silent: task.silent === true,
      attempts: 0,
      maxRetries,
    })
  }

  engine.registerTask(engineTask)
}

/**
 * 解析后的调度转引擎 ScheduleConfig
 */
export function parsedToScheduleConfig(parsed: {
  type: string
  cron?: string
  interval?: number
  at?: number
  trigger?: string
  timezone?: string
}): ScheduleConfig {
  switch (parsed.type) {
    case 'at':
      return { type: 'oneTime', at: parsed.at }
    case 'every':
      return { type: 'interval', interval: parsed.interval }
    case 'cron':
      return { type: 'cron', expression: parsed.cron }
    default:
      return { type: 'cron', expression: parsed.cron }
  }
}
