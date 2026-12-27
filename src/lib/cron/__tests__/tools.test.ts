/**
 * 定时任务 AI 工具（单任务）v2 回归
 *
 * 使用真实内存 SQLite + mock 引擎/日志，覆盖：
 * - schema 命名统一（output_format / mode / timezone / task_name / latest）
 * - 创建/列表/详情/前缀定位/用户隔离
 * - task_name 多候选消歧、latest 最近创建定位
 * - createFirstExecution 与 parsedToScheduleConfig 兼容导出
 */

import Database from 'better-sqlite3'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

;(globalThis as unknown as { __db?: Database.Database }).__db = new Database(':memory:')

const { mockRegisterTask, mockUnregisterTask, mockLogSystem } = vi.hoisted(() => ({
  mockRegisterTask: vi.fn(),
  mockUnregisterTask: vi.fn(),
  mockLogSystem: vi.fn(),
}))

vi.mock('../../logger', () => ({
  logger: { logSystem: mockLogSystem },
}))
vi.mock('../../config', () => ({
  configManager: {
    getConfig: () => ({
      channel: { active: 'qqbot', switcherEnabled: false },
      ai: { enabled: true },
    }),
  },
}))
vi.mock('../engine', () => ({
  getCronEngine: () => ({
    registerTask: mockRegisterTask,
    unregisterTask: mockUnregisterTask,
  }),
}))

import { db } from '../../db'
import { initCronTables, getTask, getUserTaskCount } from '../store'
import { findPendingByTask } from '../engine/processor'
import {
  executeCronToolCall,
  CRON_TOOLS,
  parsedToScheduleConfig,
  createFirstExecution,
} from '../tools'
import { createTask } from '../store'

initCronTables()

const USER_A = '10001'
const USER_B = '20002'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-27T00:00:00Z')) // 2026-12-27 08:00 Asia/Shanghai
  db.exec('DELETE FROM task_executions')
  db.exec('DELETE FROM cron_tasks')
  vi.clearAllMocks()
})

afterEach(() => {
  vi.useRealTimers()
})

async function createAt(name: string, at = 'in 10m', extra: Record<string, unknown> = {}) {
  return executeCronToolCall('create_scheduled_task', {
    name,
    schedule_type: 'oneTime',
    schedule_config: { at },
    prompt: `${name}提示词`,
    ...extra,
  }, USER_A)
}

function idFrom(result: string): string {
  const match = result.match(/任务 ID：(\S+)/)
  if (!match) throw new Error(`未找到任务 ID: ${result}`)
  return match[1]
}

describe('CRON_TOOLS v2 schema', () => {
  it('工具数量 11 且不暴露 userId / user_id', () => {
    expect(CRON_TOOLS).toHaveLength(11)
    const serialized = JSON.stringify(CRON_TOOLS)
    expect(serialized).not.toContain('userId')
    expect(serialized).not.toContain('user_id')
  })

  it('create/update 统一使用 output_format，并声明 mode/timezone；定位支持 task_name/latest', () => {
    const create = CRON_TOOLS.find((t) => t.function.name === 'create_scheduled_task')!.function.parameters
    expect(create.properties.output_format.type).toBe('string')
    expect(create.properties.mode).toBeDefined()
    expect(create.properties.timezone).toBeDefined()
    expect(create.properties.tools).toBeDefined()

    const update = CRON_TOOLS.find((t) => t.function.name === 'update_scheduled_task')!.function.parameters
    expect(update.properties.output_format.type).toBe('string')
    expect(update.properties.task_name).toBeDefined()
    expect(update.properties.latest).toBeDefined()
    expect(update.required).toEqual([])

    for (const name of ['delete_scheduled_task', 'pause_scheduled_task', 'resume_scheduled_task']) {
      const tool = CRON_TOOLS.find((t) => t.function.name === name)!.function.parameters
      expect(tool.properties.task_name).toBeDefined()
      expect(tool.properties.latest).toBeDefined()
      expect(tool.required).toEqual([])
    }
  })
})

describe('单任务工具 v2 基础链路', () => {
  it('create oneTime 回显含模式/时区/下次执行，并原子创建一条 pending', async () => {
    const result = await createAt('喝水提醒', 'in 5m', { mode: 'reminder' })
    expect(result).toContain('定时任务创建成功')
    expect(result).toContain('reminder')
    expect(result).toContain('Asia/Shanghai')
    expect(result).toContain('下次执行')

    const id = idFrom(result)
    const task = getTask(id)!
    expect(task.scheduleAt).toBe(Math.floor(Date.now() / 1000) + 300)
    expect(task.mode).toBe('reminder')
    expect(findPendingByTask(id)?.scheduledAt).toBe(task.scheduleAt! * 1000)
    expect(mockRegisterTask).toHaveBeenCalledTimes(1)
  })

  it('list 输出包含类型/状态/模式/下次执行/上次执行', async () => {
    const create = await createAt('列表任务')
    const id = idFrom(create)
    db.prepare('UPDATE cron_tasks SET run_count = 2, last_run_status = ?, last_run_at = ? WHERE id = ?')
      .run('success', Date.now() - 1000, id)

    const result = await executeCronToolCall('list_scheduled_tasks', {}, USER_A)
    expect(result).toContain('列表任务')
    expect(result).toContain('类型: 单次')
    expect(result).toContain('状态: 活跃')
    expect(result).toContain('模式: agent')
    expect(result).toContain('下次执行:')
    expect(result).toContain('上次执行: ✅')
    expect(result).toContain('已执行 2 次')
  })

  it('detail 支持完整 ID、6 位前缀、task_name 与 latest 定位，并输出执行日志摘要', async () => {
    const first = idFrom(await createAt('详情任务', 'in 10m'))
    const detailById = await executeCronToolCall('get_scheduled_task_detail', { task_id: first }, USER_A)
    expect(detailById).toContain('任务详情：详情任务')
    expect(detailById).toContain('执行模式：agent')
    expect(detailById).toContain('时区：Asia/Shanghai')

    const detailByPrefix = await executeCronToolCall('get_scheduled_task_detail', { task_id: first.slice(0, 6) }, USER_A)
    expect(detailByPrefix).toContain(first)

    const detailByName = await executeCronToolCall('get_scheduled_task_detail', { task_name: '详情任务' }, USER_A)
    expect(detailByName).toContain(first)

    const detailByLatest = await executeCronToolCall('get_scheduled_task_detail', { latest: true }, USER_A)
    expect(detailByLatest).toContain(first)

    // 给执行记录写入长结果，验证详情日志摘要截断 80 字
    const exec = findPendingByTask(first)!
    db.prepare('UPDATE task_executions SET result = ?, status = ? WHERE id = ?')
      .run('x'.repeat(120), 'success', exec.id)
    const withLog = await executeCronToolCall('get_scheduled_task_detail', { task_id: first }, USER_A)
    const line = withLog.split('\n').find((l) => l.includes('结果:'))!
    expect(line).toContain('x'.repeat(80))
    expect(line).not.toContain('x'.repeat(81))
  })

  it('用户隔离：userB 无法 detail/update/delete/pause/resume userA 的任务且 DB 零变化', async () => {
    const id = idFrom(await createAt('私有任务'))
    const before = JSON.stringify(getTask(id))

    const results = await Promise.all([
      executeCronToolCall('get_scheduled_task_detail', { task_id: id }, USER_B),
      executeCronToolCall('update_scheduled_task', { task_id: id, prompt: '篡改' }, USER_B),
      executeCronToolCall('delete_scheduled_task', { task_id: id }, USER_B),
      executeCronToolCall('pause_scheduled_task', { task_id: id }, USER_B),
      executeCronToolCall('resume_scheduled_task', { task_id: id }, USER_B),
    ])
    for (const r of results) expect(r).toContain('任务不存在')
    expect(JSON.stringify(getTask(id))).toBe(before)
  })

  it('缺少定位参数返回明确错误；task_name 多条返回候选；latest 更新最近创建', async () => {
    const noSelector = await executeCronToolCall('update_scheduled_task', { prompt: 'x' }, USER_A)
    expect(noSelector).toContain('task_id')
    expect(noSelector).toContain('latest')

    const firstId = idFrom(await createAt('重名任务', 'in 10m'))
    vi.advanceTimersByTime(1000)
    const secondId = idFrom(await createAt('重名任务', 'in 20m'))

    const ambiguous = await executeCronToolCall('delete_scheduled_task', { task_name: '重名任务' }, USER_A)
    expect(ambiguous).toContain('找到 2 个')
    expect(ambiguous).toContain(firstId)
    expect(ambiguous).toContain(secondId)
    expect(getUserTaskCount(USER_A)).toBe(2)

    const byName = await executeCronToolCall('update_scheduled_task', {
      task_name: '不存在',
      prompt: 'x',
    }, USER_A)
    expect(byName).toContain('未找到名为')

    const latest = await executeCronToolCall('update_scheduled_task', {
      latest: true,
      prompt: '最新任务提示词',
    }, USER_A)
    expect(latest).toContain('已更新')
    expect(getTask(firstId)!.prompt).toBe('重名任务提示词')
    expect(getTask(secondId)!.prompt).toBe('最新任务提示词')
  })

  it('前缀匹配多个任务时报错要求更完整 ID', async () => {
    // 直接在 store 层插入可控 ID 前缀任务（工具创建使用随机 UUID）
    const now = Date.now()
    const insert = db.prepare(`
      INSERT INTO cron_tasks (
        id, user_id, name, schedule_raw, schedule_type, schedule_cron,
        prompt, output_format, enabled, run_count, silent, retry_count,
        mode, timezone, channel, scene, target_id, created_at, updated_at
      ) VALUES (?, ?, ?, '0 9 * * *', 'cron', '0 9 * * *', 'p', 'text', 1, 0, 0, 0, 'agent', 'Asia/Shanghai', 'qqbot', 'private', ?, ?, ?)
    `)
    insert.run('abc123aaa', USER_A, '任务A', USER_A, now, now)
    insert.run('abc123bbb', USER_A, '任务B', USER_A, now + 1, now + 1)

    const result = await executeCronToolCall('get_scheduled_task_detail', { task_id: 'abc123' }, USER_A)
    expect(result).toContain('匹配到多个任务')
  })
})

describe('createFirstExecution / parsedToScheduleConfig', () => {
  it('createFirstExecution 创建 pending 并注册引擎', () => {
    const task = createTask({
      userId: USER_A,
      name: '直接建任务',
      schedule: 'every 10m',
      prompt: 'p',
      mode: 'reminder',
      timezone: 'Asia/Shanghai',
      channel: 'qqbot',
      scene: 'private',
      targetId: USER_A,
    })
    const now = Date.now()
    createFirstExecution(
      { ...task, scheduleRaw: 'every 10m', scheduleType: 'every', scheduleInterval: 600, scheduleAt: undefined, nextRunAt: (Math.floor(now / 1000) + 600) * 1000, updatedAt: now },
      { type: 'interval', interval: 600 },
    )
    const pending = findPendingByTask(task.id)
    expect(pending).not.toBeNull()
    expect(pending!.mode).toBe('reminder')
    expect(mockRegisterTask).toHaveBeenCalledTimes(1)
  })

  it('parsedToScheduleConfig 映射 at/every/cron 并兼容未知类型', () => {
    expect(parsedToScheduleConfig({ type: 'at', at: 123 })).toEqual({ type: 'oneTime', at: 123 })
    expect(parsedToScheduleConfig({ type: 'every', interval: 300 })).toEqual({ type: 'interval', interval: 300 })
    expect(parsedToScheduleConfig({ type: 'cron', cron: '0 9 * * *' })).toEqual({ type: 'cron', expression: '0 9 * * *' })
    expect(parsedToScheduleConfig({ type: 'unknown', cron: '0 9 * * *' })).toEqual({ type: 'cron', expression: '0 9 * * *' })
  })
})
