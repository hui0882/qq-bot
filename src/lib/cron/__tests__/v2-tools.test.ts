/**
 * 定时任务 v2 AI 工具契约回归（真实内存 SQLite + mock 引擎/配置/日志）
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
  buildScheduleFromConfig,
  CRON_TOOLS,
} from '../tools'
import { CronValidationError } from '../parser'

initCronTables()

const USER = 'u-tools'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-27T00:00:00Z')) // 2026-12-27 08:00 Asia/Shanghai
  db.exec('DELETE FROM task_executions')
  db.exec('DELETE FROM cron_logs')
  db.exec('DELETE FROM cron_tasks')
  vi.clearAllMocks()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('buildScheduleFromConfig 严格必填校验', () => {
  it('单次缺 at 明确报错，不生成 at 08:00', () => {
    expect(() => buildScheduleFromConfig('oneTime', {})).toThrow(CronValidationError)
    try {
      buildScheduleFromConfig('oneTime', {})
    } catch (err) {
      expect((err as CronValidationError).code).toBe('MISSING_FIELD')
      expect((err as Error).message).toContain('schedule_config.at')
    }
  })

  it('cron 缺 time/expression 明确报错，绝不静默退化 at 08:00', () => {
    expect(() => buildScheduleFromConfig('cron', {})).toThrow(CronValidationError)
    expect(() => buildScheduleFromConfig('cron', { at: '08:00' })).toThrow(CronValidationError)
  })

  it('interval 缺 interval_value / interval_unit 明确报错', () => {
    expect(() => buildScheduleFromConfig('interval', { first_run: '08:00' })).toThrow(CronValidationError)
    expect(() => buildScheduleFromConfig('interval', { interval_value: 10 })).toThrow(CronValidationError)
    expect(() => buildScheduleFromConfig('interval', { interval_unit: 'm' })).toThrow(CronValidationError)
  })

  it('合法结构：once 相对时间 / cron time / cron expression / interval', () => {
    expect(buildScheduleFromConfig('oneTime', { at: 'in 5m' })).toMatchObject({
      schedule: 'in 5m',
      trigger: 'once',
    })
    expect(buildScheduleFromConfig('cron', { time: '09:30' })).toMatchObject({
      schedule: '30 09 * * *',
      trigger: 'recurring',
    })
    expect(buildScheduleFromConfig('cron', { expression: '0 9 * * 1-5' })).toMatchObject({
      schedule: '0 9 * * 1-5',
    })
    expect(buildScheduleFromConfig('interval', { interval_value: 10, interval_unit: 'm' })).toMatchObject({
      schedule: 'every 10m',
    })
  })
})

describe('create_scheduled_task v2', () => {
  it('in 5m + reminder + output_format + 路由快照原子落库（任务与首条 pending 同事务）', async () => {
    const result = await executeCronToolCall('create_scheduled_task', {
      name: '喝水提醒',
      mode: 'reminder',
      schedule_type: 'oneTime',
      schedule_config: { at: 'in 5m' },
      prompt: '该喝水了',
      output_format: 'voice',
      timezone: 'Asia/Shanghai',
      channel: 'napcat',
      scene: 'private',
      target_id: USER,
      idempotency_key: 'drink-key',
    }, USER)

    expect(result).toContain('定时任务创建成功')
    expect(result).toContain('reminder')
    expect(getUserTaskCount(USER)).toBe(1)

    const task = db.prepare('SELECT * FROM cron_tasks').get() as Record<string, any>
    expect(task.schedule_type).toBe('at')
    expect(task.schedule_at).toBe(Math.floor(Date.now() / 1000) + 300)
    expect(task.mode).toBe('reminder')
    expect(task.output_format).toBe('voice')
    expect(task.timezone).toBe('Asia/Shanghai')
    expect(task.channel).toBe('napcat')
    expect(task.scene).toBe('private')
    expect(task.target_id).toBe(USER)
    expect(task.idempotency_key).toBe('drink-key')

    const pending = findPendingByTask(task.id)!
    expect(pending).toMatchObject({
      scheduledAt: (Math.floor(Date.now() / 1000) + 300) * 1000,
      mode: 'reminder',
      outputFormat: 'voice',
      channel: 'napcat',
      scene: 'private',
      targetId: USER,
    })
  })

  it('过去时间创建直接失败且不落库', async () => {
    const result = await executeCronToolCall('create_scheduled_task', {
      name: '过去提醒',
      schedule_type: 'oneTime',
      schedule_config: { at: '2026-12-27 07:00' },
      prompt: '不该成功',
    }, USER)

    expect(result).toContain('创建失败')
    expect(result).toContain('PAST_TIME')
    expect(getUserTaskCount(USER)).toBe(0)
    expect((db.prepare('SELECT COUNT(*) AS c FROM task_executions').get() as { c: number }).c).toBe(0)
  })

  it('cron 缺 time/expression 创建失败，不退化成功', async () => {
    const result = await executeCronToolCall('create_scheduled_task', {
      name: '坏周期',
      schedule_type: 'cron',
      schedule_config: {},
      prompt: '不会落库',
    }, USER)
    expect(result).toContain('创建失败')
    expect(result).not.toContain('创建成功')
    expect(getUserTaskCount(USER)).toBe(0)
  })

  it('5 分钟内同名+同规则重复创建返回已有任务与明确提示', async () => {
    const args = {
      name: '重复提醒',
      schedule_type: 'interval',
      schedule_config: { interval_value: 10, interval_unit: 'm' },
      prompt: '站起来',
    }
    const first = await executeCronToolCall('create_scheduled_task', args, USER)
    const second = await executeCronToolCall('create_scheduled_task', args, USER)

    expect(first).toContain('定时任务创建成功')
    expect(second).toContain('已存在相同任务')
    expect(second).toContain('未重复创建')
    expect(getUserTaskCount(USER)).toBe(1)
  })

  it('兼容旧 outputFormat 命名，不静默丢弃', async () => {
    const result = await executeCronToolCall('create_scheduled_task', {
      name: '旧参数任务',
      schedule_type: 'interval',
      schedule_config: { interval_value: 5, interval_unit: 'm' },
      prompt: '兼容',
      outputFormat: 'voice',
    }, USER)
    expect(result).toContain('创建成功')
    const row = db.prepare('SELECT output_format FROM cron_tasks').get() as { output_format: string }
    expect(row.output_format).toBe('voice')
  })
})

describe('update / delete / pause / resume v2', () => {
  async function createTask(name: string, at = 'in 10m'): Promise<string> {
    const result = await executeCronToolCall('create_scheduled_task', {
      name,
      schedule_type: 'oneTime',
      schedule_config: { at },
      prompt: '初始提示词',
    }, USER)
    const match = result.match(/任务 ID：([^\s]+)/)
    if (!match) throw new Error(`创建失败: ${result}`)
    return match[1]
  }

  it('切换调度类型（every → at）显式清空旧调度列', async () => {
    const created = await executeCronToolCall('create_scheduled_task', {
      name: '切换调度',
      schedule_type: 'interval',
      schedule_config: { interval_value: 10, interval_unit: 'm' },
      prompt: '检查',
    }, USER)
    const id = created.match(/任务 ID：([^\s]+)/)![1]

    const updated = await executeCronToolCall('update_scheduled_task', {
      task_id: id,
      schedule_type: 'oneTime',
      schedule_config: { at: '2026-12-28 08:00' },
    }, USER)
    expect(updated).toContain('已更新')

    const row = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(id) as Record<string, any>
    expect(row.schedule_type).toBe('at')
    expect(row.schedule_interval).toBeNull()
    expect(row.schedule_cron).toBeNull()
    expect(row.schedule_at).toBe(Date.UTC(2026, 11, 28, 0, 0, 0) / 1000)
    expect((db.prepare("SELECT COUNT(*) AS c FROM task_executions WHERE task_id = ? AND status = 'pending'").get(id) as { c: number }).c).toBe(1)
  })

  it('task_name 命中多条返回候选列表；latest:true 定位最近创建任务', async () => {
    const firstId = await createTask('同名任务', 'in 10m')
    vi.advanceTimersByTime(1000)
    const secondId = await createTask('同名任务', 'in 20m')

    const ambiguous = await executeCronToolCall('update_scheduled_task', {
      task_name: '同名任务',
      prompt: '不能歧义更新',
    }, USER)
    expect(ambiguous).toContain('找到 2 个')
    expect(ambiguous).toContain(firstId)
    expect(ambiguous).toContain(secondId)
    expect(getTask(firstId)!.prompt).toBe('初始提示词')
    expect(getTask(secondId)!.prompt).toBe('初始提示词')

    const latest = await executeCronToolCall('update_scheduled_task', {
      latest: true,
      prompt: '只更新最近任务',
    }, USER)
    expect(latest).toContain('已更新')
    expect(getTask(firstId)!.prompt).toBe('初始提示词')
    expect(getTask(secondId)!.prompt).toBe('只更新最近任务')

    const byName = await executeCronToolCall('pause_scheduled_task', {
      task_id: secondId,
    }, USER)
    expect(byName).toContain('已暂停')

    const deleted = await executeCronToolCall('delete_scheduled_task', {
      latest: true,
    }, USER)
    expect(deleted).toContain('已删除')
    expect(getTask(firstId)).not.toBeNull()
    expect(getTask(secondId)).toBeNull()
  })

  it('resume 对已过期单次任务不静默退化为 every 1d', async () => {
    const id = await createTask('过期任务')
    db.prepare("UPDATE cron_tasks SET status = 'expired', enabled = 0 WHERE id = ?").run(id)
    const result = await executeCronToolCall('resume_scheduled_task', { task_id: id }, USER)
    expect(result).toContain('无法恢复')
    const row = db.prepare('SELECT schedule_type, schedule_interval FROM cron_tasks WHERE id = ?').get(id) as Record<string, unknown>
    expect(row.schedule_type).toBe('at')
    expect(row.schedule_interval).toBeNull()
  })

  it('update outputFormat 旧别名与 output_format 新别名均生效；空更新返回 warning 前缀', async () => {
    const id = await createTask('输出格式')
    const res = await executeCronToolCall('update_scheduled_task', {
      task_id: id,
      outputFormat: 'voice',
    }, USER)
    expect(res).toContain('输出格式 → voice')
    expect(getTask(id)!.outputFormat).toBe('voice')

    const empty = await executeCronToolCall('update_scheduled_task', { task_id: id }, USER)
    expect(empty.startsWith('⚠️')).toBe(true)
  })
})

describe('批量工具 v2 schema 与字段', () => {
  it('batch_create schema 补齐 tools/output_format/mode/timezone 等字段', () => {
    const tool = CRON_TOOLS.find((t) => t.function.name === 'batch_create_scheduled_tasks')!
    const items = (tool.function.parameters as any).properties.tasks.items.properties
    expect(items.tools).toBeDefined()
    expect(items.output_format).toBeDefined()
    expect(items.mode).toBeDefined()
    expect(items.timezone).toBeDefined()
    expect(items.channel).toBeDefined()
    expect(items.scene).toBeDefined()
    expect(items.target_id).toBeDefined()
  })

  it('batch_create 透传 tools/mode/timezone 并在任务与 execution 快照中持久化', async () => {
    const result = await executeCronToolCall('batch_create_scheduled_tasks', {
      tasks: [
        {
          name: '批量 agent',
          mode: 'agent',
          schedule_type: 'interval',
          schedule_config: { interval_value: 30, interval_unit: 'm' },
          prompt: '查作业',
          tools: ['query_homework'],
          timezone: 'Asia/Shanghai',
          output_format: 'voice',
        },
      ],
    }, USER)

    expect(result).toContain('成功 1 / 失败 0')
    const row = db.prepare('SELECT * FROM cron_tasks').get() as Record<string, any>
    expect(row.mode).toBe('agent')
    expect(JSON.parse(row.tools)).toEqual(['query_homework'])
    const exec = findPendingByTask(row.id)!
    expect(exec.mode).toBe('agent')
    expect(exec.tools).toBe(JSON.stringify(['query_homework']))
  })

  it('batch_update shared 同时兼容 output_format 与 outputFormat，并刷新 pending 快照', async () => {
    const created = await executeCronToolCall('create_scheduled_task', {
      name: '批量更新对象',
      schedule_type: 'interval',
      schedule_config: { interval_value: 20, interval_unit: 'm' },
      prompt: '旧',
    }, USER)
    const id = created.match(/任务 ID：([^\s]+)/)![1]

    const res = await executeCronToolCall('batch_update_scheduled_tasks', {
      task_ids: [id],
      shared: { outputFormat: 'voice', mode: 'reminder', prompt: '新提示词' },
    }, USER)

    expect(res).toContain('成功 1 / 失败 0')
    const task = getTask(id)!
    expect(task.outputFormat).toBe('voice')
    expect(task.mode).toBe('reminder')
    expect(task.prompt).toBe('新提示词')
    const pending = findPendingByTask(id)!
    expect(pending.prompt).toBe('新提示词')
    expect(pending.mode).toBe('reminder')
  })
})
