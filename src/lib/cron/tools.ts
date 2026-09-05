/**
 * 定时任务系统 - AI 工具定义
 *
 * 定义 AI function calling 可用的定时任务工具，
 * 包含工具定义数组、执行路由和创建任务的具体实现。
 */

import type { ToolDefinition } from '@/lib/ai/types'
import type { CreateTaskParams, CronTask, ParsedSchedule } from './types'
import { createTask, getUserTaskCount, updateTask, getUserTasks, getTask, deleteTask, getTaskLogs } from './store'
import { parseSchedule, calculateNextRun, cronToReadable } from './parser'
import { logger } from '../logger'

// ============ AI 系统提示词 ============

export const CRON_SYSTEM_PROMPT = `## 定时任务管理

### 创建定时任务
当用户要求创建定时任务时：
1. 解析用户意图，提取：任务名称、执行类型、执行时间/频率、任务内容
2. 自动判断任务类型：
   - 单次执行（oneTime）：用户说"N分钟后提醒我"、"明天早上8点叫我"、"提醒我一次"
   - 循环执行（cron）：用户说"每天早上8点"、"每周一"、"每月1号"
   - 间隔执行（interval）：用户说"每隔10分钟"、"每2小时"
3. 如果用户意图模糊（如只说"定时提醒我"未说时间或类型），必须追问确认
4. 创建前必须得到用户明确确认，不得自行猜测执行
5. 调用 create_scheduled_task 工具
6. 确认创建成功，告知用户任务详情

### 时间处理规则
- 每次请求时会附带当前系统时间：[系统时间: YYYY-MM-DD HH:mm:ss]
- 所有时间计算基于此系统时间
- 单次任务的时间如果已过，询问用户是否调整为明天

### 其他操作
- 查看任务：调用 list_scheduled_tasks
- 修改任务：调用 update_scheduled_task
- 删除任务：调用 delete_scheduled_task
- 暂停/恢复：调用 pause_scheduled_task / resume_scheduled_task

注意：
- 每个用户最多 10 个定时任务
- 单次任务（oneTime）执行后会自动标记为"执行完成"
- 循环任务（cron）和间隔任务（interval）执行后会自动计算下次执行时间
- 间隔任务可设置截止时间，到了截止时间自动停止`

// ============ 工具定义（OpenAI 格式） ============

export const CRON_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'create_scheduled_task',
      description: '创建定时任务。当用户要求定时执行某项操作时使用。',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: '任务名称',
          },
          schedule_type: {
            type: 'string',
            description: '任务类型：oneTime（单次执行）、cron（循环执行，按星期/月份/日期）、interval（间隔执行）',
            enum: ['oneTime', 'cron', 'interval'],
          },
          schedule_config: {
            type: 'object',
            description: '调度配置，根据类型不同包含不同字段',
            properties: {
              at: { type: 'string', description: '[oneTime] 执行时间，格式 "YYYY-MM-DDTHH:mm" 或 "HH:mm"' },
              time: { type: 'string', description: '[cron] 执行时间，格式 "HH:mm"' },
              weekdays: { type: 'array', items: { type: 'number' }, description: '[cron] 星期几，1=周一~7=周日' },
              months: { type: 'array', items: { type: 'number' }, description: '[cron] 月份，1-12' },
              days: { type: 'array', items: { type: 'number' }, description: '[cron] 日期，1-31' },
              first_run: { type: 'string', description: '[interval] 首次执行时间' },
              interval_value: { type: 'number', description: '[interval] 间隔数值' },
              interval_unit: { type: 'string', description: '[interval] 间隔单位：m(分钟)/h(小时)/d(天)' },
              end_time: { type: 'string', description: '[interval] 截止时间（选填），格式 "YYYY-MM-DDTHH:mm"' },
            },
          },
          prompt: {
            type: 'string',
            description: '任务提示词，执行时发送给 AI 的内容',
          },
          silent: {
            type: 'boolean',
            description: '是否静默模式，true 时只发送状态提示不发送 AI 回复',
          },
          outputFormat: {
            type: 'string',
            description: '输出格式："text"（文本）或 "voice"（语音）。不传则默认为 "text"',
          },
          tools: {
            type: 'array',
            description: '可用工具列表（字符串数组），限制任务执行时可调用的工具',
          },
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
      name: 'get_scheduled_task_detail',
      description: '获取指定定时任务的详细信息和执行日志。',
      parameters: {
        type: 'object',
        properties: {
          task_id: {
            type: 'string',
            description: '任务 ID（完整 ID 或前 6 位）',
          },
        },
        required: ['task_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_scheduled_task',
      description: '更新指定定时任务的属性（名称、调度规则、提示词等）。',
      parameters: {
        type: 'object',
        properties: {
          task_id: {
            type: 'string',
            description: '任务 ID（完整 ID 或前 6 位）',
          },
          name: {
            type: 'string',
            description: '新的任务名称（可选）',
          },
          schedule: {
            type: 'string',
            description: '新的调度规则（可选），格式同 create_scheduled_task',
          },
          prompt: {
            type: 'string',
            description: '新的任务提示词（可选）',
          },
          silent: {
            type: 'boolean',
            description: '是否静默模式（可选）',
          },
          output_format: {
            type: 'string',
            description: '输出格式（可选）："text" 或 "voice"',
          },
        },
        required: ['task_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_scheduled_task',
      description: '删除指定定时任务及其执行日志。',
      parameters: {
        type: 'object',
        properties: {
          task_id: {
            type: 'string',
            description: '任务 ID（完整 ID 或前 6 位）',
          },
        },
        required: ['task_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'pause_scheduled_task',
      description: '暂停指定定时任务，暂停后任务将不再执行。',
      parameters: {
        type: 'object',
        properties: {
          task_id: {
            type: 'string',
            description: '任务 ID（完整 ID 或前 6 位）',
          },
        },
        required: ['task_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'resume_scheduled_task',
      description: '恢复已暂停的定时任务，恢复后将继续按调度规则执行。',
      parameters: {
        type: 'object',
        properties: {
          task_id: {
            type: 'string',
            description: '任务 ID（完整 ID 或前 6 位）',
          },
        },
        required: ['task_id'],
      },
    },
  },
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
  switch (name) {
    case 'create_scheduled_task': {
      return createScheduledTask(userId, args)
    }

    case 'list_scheduled_tasks': {
      return listScheduledTasks(userId)
    }

    case 'get_scheduled_task_detail': {
      const taskId = args.task_id
      if (!taskId || typeof taskId !== 'string') {
        return '查询失败：缺少任务 ID'
      }
      return getScheduledTaskDetail(userId, taskId)
    }

    case 'update_scheduled_task': {
      const taskId = args.task_id
      if (!taskId || typeof taskId !== 'string') {
        return '更新失败：缺少任务 ID'
      }
      return updateScheduledTask(userId, taskId, args)
    }

    case 'delete_scheduled_task': {
      const taskId = args.task_id
      if (!taskId || typeof taskId !== 'string') {
        return '删除失败：缺少任务 ID'
      }
      return deleteScheduledTask(userId, taskId)
    }

    case 'pause_scheduled_task': {
      const taskId = args.task_id
      if (!taskId || typeof taskId !== 'string') {
        return '暂停失败：缺少任务 ID'
      }
      return pauseScheduledTask(userId, taskId)
    }

    case 'resume_scheduled_task': {
      const taskId = args.task_id
      if (!taskId || typeof taskId !== 'string') {
        return '恢复失败：缺少任务 ID'
      }
      return resumeScheduledTask(userId, taskId)
    }

    default:
      return `未知的定时任务工具: ${name}`
  }
}

// ============ 工具实现 ============

/** 每个用户最大任务数（含 completed/expired 终态任务，删除才释放额度） */
const MAX_TASKS_PER_USER = 20

/**
 * 通过完整 ID 或前 6 位查找用户的任务（第二道归属防线，防前缀匹配撞库）
 */
function findUserTask(userId: string, taskIdOrPrefix: string): CronTask | null {
  // 先尝试完整 ID 匹配
  const task = getTask(taskIdOrPrefix)
  if (task && task.userId === userId) {
    return task
  }

  // 尝试前缀匹配（仅在用户自己的任务列表中）
  const userTasks = getUserTasks(userId)
  const matched = userTasks.filter((t) => t.id.startsWith(taskIdOrPrefix))
  if (matched.length === 1) {
    return matched[0]
  }
  if (matched.length > 1) {
    throw new Error(`任务 ID 前缀 "${taskIdOrPrefix}" 匹配到多个任务，请提供更完整的 ID`)
  }

  return null
}

/**
 * 格式化调度规则为可读文本
 */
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
      return new Date(task.scheduleAt * 1000).toLocaleString('zh-CN')
    }
    default:
      return task.scheduleRaw
  }
}

/**
 * 格式化时间戳（毫秒）为本地时间字符串
 */
function formatTimestamp(ms: number): string {
  return new Date(ms).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** 截断字符串，超长时以「...」结尾 */
function truncateText(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}...`
}

/**
 * 任务类型中文文案：at → 单次 / every → 间隔 / cron → 循环
 */
function taskTypeText(task: CronTask): string {
  switch (task.scheduleType) {
    case 'at':
      return '单次'
    case 'every':
      return '间隔'
    case 'cron':
      return '循环'
    default:
      return String(task.scheduleType)
  }
}

/**
 * 任务状态中文文案（终态 > 用户暂停 > 待执行/活跃）
 */
function taskStatusText(task: CronTask): string {
  if (task.status === 'completed') return '已完成'
  if (task.status === 'expired') return '已过期'
  if (!task.enabled) return '已暂停'
  if (task.scheduleType === 'at' && task.runCount === 0) return '待执行'
  return '活跃'
}

/**
 * 从 CronTask 字段反推 ParsedSchedule（供重建 Execution 使用）
 */
function parsedScheduleFromTask(task: CronTask): ParsedSchedule {
  switch (task.scheduleType) {
    case 'cron':
      return { type: 'cron', cron: task.scheduleCron }
    case 'every':
      return { type: 'every', interval: task.scheduleInterval }
    case 'at':
      return { type: 'at', at: task.scheduleAt }
    default:
      return { type: 'cron', cron: task.scheduleCron }
  }
}

/**
 * 将解析结果写入任务更新字段（切换类型时清空其他类型的专属字段）
 */
function applyParsedToUpdates(updates: Record<string, any>, parsed: ParsedSchedule, raw: string): void {
  updates.scheduleType = parsed.type
  updates.scheduleRaw = raw

  if (parsed.type === 'cron' && parsed.cron) {
    updates.scheduleCron = parsed.cron
    updates.scheduleInterval = undefined
    updates.scheduleAt = undefined
  } else if (parsed.type === 'every' && parsed.interval) {
    updates.scheduleInterval = parsed.interval
    updates.scheduleCron = undefined
    updates.scheduleAt = undefined
  } else if (parsed.type === 'at' && parsed.at) {
    updates.scheduleAt = parsed.at
    updates.scheduleCron = undefined
    updates.scheduleInterval = undefined
  }
}

/**
 * 根据 AI 提供的参数构建调度串（create / update / batch 共用）
 *
 * @returns schedule 调度串 + interval 类型的截止时间（秒）
 * @throws 当任务类型不支持时抛出错误
 */
function buildScheduleFromConfig(
  scheduleType: string,
  scheduleConfig: Record<string, any>,
): { schedule: string; endTime?: number } {
  switch (scheduleType) {
    case 'oneTime':
      return { schedule: `at ${scheduleConfig.at}` }
    case 'cron': {
      // 构建 cron 表达式
      const { time, weekdays, months, days } = scheduleConfig
      if (time) {
        const [hour, minute] = time.split(':')
        return { schedule: buildCronExpression({ hour, minute, weekdays, months, days }) }
      }
      return { schedule: `at ${scheduleConfig.at || '08:00'}` }
    }
    case 'interval': {
      const { first_run, interval_value, interval_unit, end_time } = scheduleConfig
      // 将间隔参数组合为引擎可解析的 every 调度串（如 "every 10m"、"every 2h"）
      let schedule: string
      if (interval_value && interval_unit) {
        schedule = `every ${interval_value}${interval_unit}`
      } else {
        schedule = `at ${first_run || '08:00'}`
      }
      const endTime = end_time
        ? Math.floor(new Date(end_time).getTime() / 1000)
        : undefined
      return { schedule, endTime }
    }
    default:
      throw new Error(`不支持的任务类型 "${scheduleType}"`)
  }
}

/**
 * 根据 AI 提供的参数构建 cron 表达式
 */
function buildCronExpression(config: {
  hour?: string
  minute?: string
  weekdays?: number[]
  months?: number[]
  days?: number[]
}): string {
  const hour = config.hour || '8'
  const minute = config.minute || '0'

  // 星期字段
  let dow = '*'
  if (config.weekdays && config.weekdays.length > 0) {
    // 转换：AI 使用 1=周一~7=周日，cron 使用 0=周日, 1=周一~6=周六
    const cronDays = config.weekdays.map(d => d % 7)
    dow = cronDays.join(',')
  }

  // 月份字段
  let month = '*'
  if (config.months && config.months.length > 0) {
    month = config.months.join(',')
  }

  // 日期字段
  let dom = '*'
  if (config.days && config.days.length > 0) {
    dom = config.days.join(',')
  }

  return `${minute} ${hour} ${dom} ${month} ${dow}`
}

// ============ 创建任务（单工具 + 批量共用核心） ============

/** 创建任务核心结果 */
interface CreateCoreResult {
  success: boolean
  /** 成功提示或失败原因（不含"创建失败"前缀） */
  message: string
  taskId?: string
  taskName?: string
  scheduleRaw?: string
  scheduleType?: string
  nextRunAt?: number | null
}

/**
 * 创建任务核心逻辑（单任务工具与批量创建共用）
 *
 * 校验参数 → 额度检查 → 构建调度串 → 解析 → 落库 → 计算下次执行 →
 * 创建首次 Execution 并注册引擎 → 记录 cron.task_created 日志
 */
function createTaskCore(userId: string, args: Record<string, any>): CreateCoreResult {
  const taskName = args?.name
  const scheduleType = args?.schedule_type
  const scheduleConfig = args?.schedule_config
  const prompt = args?.prompt

  if (!taskName || typeof taskName !== 'string') {
    return { success: false, message: '缺少任务名称' }
  }
  if (!scheduleType || typeof scheduleType !== 'string') {
    return { success: false, message: '缺少任务类型' }
  }
  if (!scheduleConfig || typeof scheduleConfig !== 'object') {
    return { success: false, message: '缺少调度配置' }
  }
  if (!prompt || typeof prompt !== 'string') {
    return { success: false, message: '缺少任务提示词' }
  }

  // 检查用户任务数量上限（含终态任务，删除才释放）
  const currentCount = getUserTaskCount(userId)
  if (currentCount >= MAX_TASKS_PER_USER) {
    return {
      success: false,
      message: `已达 ${MAX_TASKS_PER_USER} 个任务上限（当前 ${currentCount} 个），请先删除不需要的任务再创建`,
    }
  }

  try {
    // 根据 schedule_type + schedule_config 构建调度规则
    const built = buildScheduleFromConfig(scheduleType, scheduleConfig)

    // 解析调度规则
    const parsed = parseSchedule(built.schedule)

    // outputFormat 校验：只允许 'text' 或 'voice'，默认 'text'
    const fmt = args.outputFormat === 'voice' ? 'voice' : 'text'

    // 创建任务
    const createParams: CreateTaskParams = {
      userId,
      name: taskName,
      schedule: built.schedule,
      prompt,
      silent: args.silent ?? false,
      outputFormat: fmt,
      tools: args.tools,
      endTime: built.endTime,
    }
    const task = createTask(createParams)

    // 更新任务的调度信息
    const updates: Record<string, any> = {
      scheduleType: parsed.type,
    }

    if (parsed.type === 'cron' && parsed.cron) {
      updates.scheduleCron = parsed.cron
    } else if (parsed.type === 'every' && parsed.interval) {
      updates.scheduleInterval = parsed.interval
    } else if (parsed.type === 'at' && parsed.at) {
      updates.scheduleAt = parsed.at
    }

    if (built.endTime !== undefined) {
      updates.endTime = built.endTime
    }

    // 计算下次执行时间
    const nextRunSeconds = calculateNextRun({ ...task, ...updates } as any)
    updates.nextRunAt = nextRunSeconds * 1000

    // 更新任务
    updateTask(task.id, updates)

    // 创建首次执行并注册到引擎，使新任务立即生效
    createFirstExecution({ ...task, ...updates } as CronTask, parsedToScheduleConfig(parsed))

    logger.logSystem('cron.task_created', {
      userId,
      taskId: task.id,
      taskName: task.name,
      scheduleType: parsed.type,
      schedule: built.schedule,
    })

    return {
      success: true,
      message: '创建成功',
      taskId: task.id,
      taskName: task.name,
      scheduleRaw: built.schedule,
      scheduleType: parsed.type,
      nextRunAt: updates.nextRunAt,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.logSystem('定时任务创建失败', {
      userId,
      taskName,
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

  const repeatText = core.scheduleType === 'at' ? '一次性' : '重复执行'
  const silentText = args.silent ? '，静默模式' : ''
  const nextRunText = core.nextRunAt ? formatTimestamp(core.nextRunAt) : '—'

  return `定时任务创建成功！

任务名称：${core.taskName}
调度规则：${core.scheduleRaw}
执行模式：${repeatText}${silentText}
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

  const lines: string[] = []
  lines.push(`📋 你的定时任务列表（${tasks.length}/${MAX_TASKS_PER_USER}）`)
  lines.push('')

  tasks.forEach((task, index) => {
    const repeatIcon = task.scheduleType === 'at' ? '1️⃣' : '🔁'
    lines.push(`${index + 1}. ${repeatIcon} ${task.name}`)
    lines.push(`   ⏰ ${formatScheduleReadable(task)}`)
    lines.push(`   类型: ${taskTypeText(task)} | 状态: ${taskStatusText(task)}`)
    lines.push(`   下次执行: ${task.nextRunAt ? formatTimestamp(task.nextRunAt) : '—'}`)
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
  lines.push(`🔕 静默模式：${task.silent ? '是' : '否'}`)
  lines.push(`📤 输出格式：${task.outputFormat}`)
  lines.push(`📊 状态：${taskStatusText(task)}${task.enabled ? '' : '（用户暂停）'}`)
  lines.push(`📈 已执行：${task.runCount} 次`)
  lines.push(`🕐 创建时间：${formatTimestamp(task.createdAt)}`)

  if (task.nextRunAt) {
    lines.push(`⏭️ 下次执行：${formatTimestamp(task.nextRunAt)}`)
  }
  if (task.lastRunAt) {
    lines.push(`⏮️ 上次执行：${formatTimestamp(task.lastRunAt)}`)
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
  taskIdOrPrefix: string,
  args: Record<string, any>,
): Promise<string> {
  const task = findUserTask(userId, taskIdOrPrefix)
  if (!task) {
    return '❌ 任务不存在，请检查任务 ID'
  }

  try {
    const updates: Record<string, any> = {}
    const changes: string[] = []
    let scheduleChanged = false
    let parsed: ParsedSchedule | undefined

    // 更新名称
    if (args.name !== undefined && typeof args.name === 'string' && args.name.trim()) {
      updates.name = args.name.trim()
      changes.push(`名称 → "${args.name.trim()}"`)
    }

    // 更新提示词
    if (args.prompt !== undefined && typeof args.prompt === 'string' && args.prompt.trim()) {
      updates.prompt = args.prompt.trim()
      changes.push('提示词已更新')
    }

    // 更新静默模式
    if (args.silent !== undefined) {
      updates.silent = Boolean(args.silent)
      changes.push(`静默模式 → ${updates.silent ? '是' : '否'}`)
    }

    // 更新输出格式
    if (args.output_format !== undefined) {
      updates.outputFormat = args.output_format === 'voice' ? 'voice' : 'text'
      changes.push(`输出格式 → ${updates.outputFormat}`)
    }

    // 更新调度规则：schedule_type + schedule_config 优先，其次 schedule 字符串
    if (args.schedule_type !== undefined || args.schedule_config !== undefined) {
      if (!args.schedule_type || !args.schedule_config || typeof args.schedule_config !== 'object') {
        return '更新失败：修改调度需要同时提供 schedule_type 和 schedule_config'
      }
      const built = buildScheduleFromConfig(String(args.schedule_type), args.schedule_config)
      parsed = parseSchedule(built.schedule)
      applyParsedToUpdates(updates, parsed, built.schedule)
      if (built.endTime !== undefined) {
        updates.endTime = built.endTime
      }
      changes.push(`调度规则 → "${built.schedule}"`)
      scheduleChanged = true
    } else if (args.schedule !== undefined && typeof args.schedule === 'string' && args.schedule.trim()) {
      parsed = parseSchedule(args.schedule.trim())
      applyParsedToUpdates(updates, parsed, args.schedule.trim())
      changes.push(`调度规则 → "${args.schedule.trim()}"`)
      scheduleChanged = true
    }

    if (scheduleChanged && parsed) {
      // 重新计算下次执行时间
      const updatedTask = { ...task, ...updates }
      const nextRunSeconds = calculateNextRun(updatedTask as any)
      updates.nextRunAt = nextRunSeconds * 1000

      // 如果任务之前被用户暂停，但修改了调度规则，重新启用
      if (!task.enabled) {
        updates.enabled = true
        changes.push('状态 → 重新启用')
      }

      // 清空终态（completed/expired → 重新激活）
      updates.status = null
    }

    if (Object.keys(updates).length === 0) {
      return '⚠️ 没有提供任何要修改的内容。可以修改：名称(name)、调度规则(schedule 或 schedule_type+schedule_config)、提示词(prompt)、静默模式(silent)、输出格式(output_format)'
    }

    if (scheduleChanged) {
      // 取消旧的 pending 执行，避免旧调度残留触发
      cancelPendingByTask(task.id)
    }

    updateTask(task.id, updates)

    if (scheduleChanged && parsed) {
      // 重建 Execution 并注册引擎，使更新立即生效
      createFirstExecution(
        { ...task, ...updates, status: undefined } as CronTask,
        parsedToScheduleConfig(parsed),
      )
    } else {
      // 非调度修改：刷新引擎任务缓存
      getCronEngine().registerTask(buildEngineTaskFromCronTask({ ...task, ...updates } as CronTask))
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
async function deleteScheduledTask(userId: string, taskIdOrPrefix: string): Promise<string> {
  const task = findUserTask(userId, taskIdOrPrefix)
  if (!task) {
    return '❌ 任务不存在，请检查任务 ID'
  }

  const taskName = task.name
  const taskId = task.id

  // 先清执行记录（含 pending），再删任务，最后注销引擎缓存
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

/** 暂停/恢复核心结果（message 为短文案，供批量结果行复用） */
interface PauseResumeCoreResult {
  success: boolean
  message: string
  /** 是否执行了实际变更（false 表示幂等提示，如"已经是暂停状态"） */
  changed: boolean
}

/**
 * 暂停任务核心：终态拒绝 → 置 enabled=false → 取消 pending → 注销引擎
 */
function pauseTaskCore(task: CronTask): PauseResumeCoreResult {
  if (task.status) {
    return { success: false, message: '任务已终态，无需暂停', changed: false }
  }
  if (!task.enabled) {
    return { success: true, message: '已经是暂停状态', changed: false }
  }

  updateTask(task.id, { enabled: false })
  // 取消 pending 执行，修复"暂停后仍触发一次"
  cancelPendingByTask(task.id)
  // 注销引擎缓存，确保缓冲中的执行记录一并移除
  getCronEngine().unregisterTask(task.id)

  logger.logSystem('定时任务已暂停', {
    userId: task.userId,
    taskId: task.id,
    taskName: task.name,
    scheduleType: task.scheduleType,
  })

  return { success: true, message: '已暂停', changed: true }
}

/**
 * 恢复任务核心：终态拒绝 → 重算下次执行 → 重建 Execution → 注册引擎
 */
function resumeTaskCore(task: CronTask): PauseResumeCoreResult {
  if (task.status) {
    return { success: false, message: '已完成的单次任务无法恢复，请修改调度规则', changed: false }
  }
  if (task.enabled) {
    return { success: true, message: '已经是启用状态', changed: false }
  }

  try {
    const updates: Record<string, any> = { enabled: true }

    let nextRunSeconds: number
    try {
      nextRunSeconds = calculateNextRun({ ...task, ...updates } as any)
    } catch {
      // 计算失败（如 at 类型时间已过），重置为 every 1d 避免任务失效
      updates.scheduleType = 'every'
      updates.scheduleInterval = 86400
      updates.scheduleAt = undefined
      updates.scheduleCron = undefined
      nextRunSeconds = calculateNextRun({ ...task, ...updates } as any)
    }
    updates.nextRunAt = nextRunSeconds * 1000

    // 重建 Execution + 注册引擎（与 update 相同流程）
    cancelPendingByTask(task.id)
    updateTask(task.id, updates)

    const resumedTask = { ...task, ...updates } as CronTask
    createFirstExecution(resumedTask, parsedToScheduleConfig(parsedScheduleFromTask(resumedTask)))

    logger.logSystem('定时任务已恢复', {
      userId: task.userId,
      taskId: task.id,
      taskName: task.name,
      scheduleType: (updates.scheduleType as string) || task.scheduleType,
    })

    return { success: true, message: '已恢复', changed: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { success: false, message: `恢复失败：${message}`, changed: false }
  }
}

/**
 * 暂停定时任务
 */
async function pauseScheduledTask(userId: string, taskIdOrPrefix: string): Promise<string> {
  const task = findUserTask(userId, taskIdOrPrefix)
  if (!task) {
    return '❌ 任务不存在，请检查任务 ID'
  }

  const result = pauseTaskCore(task)

  if (!result.success) {
    return `⚠️ 任务「${task.name}」${result.message}`
  }
  if (!result.changed) {
    return `⚠️ 任务「${task.name}」${result.message}`
  }

  return `⏸️ 已暂停任务「${task.name}」\n💡 对我说"恢复任务 ${task.id.slice(0, 8)}"可以重新启用`
}

/**
 * 恢复定时任务
 */
async function resumeScheduledTask(userId: string, taskIdOrPrefix: string): Promise<string> {
  const task = findUserTask(userId, taskIdOrPrefix)
  if (!task) {
    return '❌ 任务不存在，请检查任务 ID'
  }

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

// ============ 新架构引擎集成 ============

import { getCronEngine } from './engine'
import { createExecution, computeNextExecutionTime, cancelPendingByTask, deleteExecutionsByTask } from './engine/processor'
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
  parsedSchedule: ScheduleConfig
): void {
  const engine = getCronEngine()

  // 构建引擎 Task 对象
  const engineTask = {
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
    endTime: task.endTime,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  }

  // 计算首次执行时间
  const firstExecTime = computeNextExecutionTime(engineTask, Date.now())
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
      attempts: 0,
      maxRetries: 2,
    })
  }

  // 注册到引擎
  engine.registerTask(engineTask)
}

/**
 * 解析后的调度转引擎 ScheduleConfig
 */
export function parsedToScheduleConfig(parsed: { type: string; cron?: string; interval?: number; at?: number }): ScheduleConfig {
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
