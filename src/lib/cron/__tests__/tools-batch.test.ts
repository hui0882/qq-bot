/**
 * 批量定时任务工具单元测试（Spec 第 8 章 TC-BATCH-001 ~ 010）
 *
 * 覆盖：
 * - batch_create：混合类型逐条成功 / 恰好 20 条 / 额度逐条拒绝 / 空与超限整体拒绝
 * - batch_update：shared / schedule_updates / time_shift / 重复 ID 去重
 * - batch_delete / batch_pause_resume：逐条生效
 * - 隔离：混入他人任务 ID → "任务不存在" + DB 零变化断言
 * - schema：4 个批量工具 JSON.stringify 后不含 "userId"
 *
 * 隔离方案：内存 SQLite 真实执行（真实 store/parser/processor）；mock 引擎与 logger。
 */

import Database from 'better-sqlite3'
import { describe, it, expect, beforeEach, vi } from 'vitest'

// 必须在任何 db 访问前设置内存数据库单例
;(globalThis as unknown as { __db?: Database.Database }).__db = new Database(':memory:')

const { mockLogSystem, mockRegisterTask, mockUnregisterTask } = vi.hoisted(() => ({
  mockLogSystem: vi.fn(),
  mockRegisterTask: vi.fn(),
  mockUnregisterTask: vi.fn(),
}))

vi.mock('../../logger', () => ({
  logger: {
    logSystem: mockLogSystem,
  },
}))

vi.mock('../engine', () => ({
  getCronEngine: () => ({
    registerTask: mockRegisterTask,
    unregisterTask: mockUnregisterTask,
  }),
}))

import { db } from '../../db'
import { initCronTables, createTask, updateTask, getUserTasks, getUserTaskCount } from '../store'
import { findPendingByTask } from '../engine/processor'
import { executeCronToolCall, CRON_TOOLS } from '../tools'
import type { CronTask } from '../types'

// 建表（含 task_executions）
initCronTables()

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** 未来时刻的 ISO 本地串（YYYY-MM-DDTHH:mm，供 oneTime 创建用） */
function futureISO(msAhead: number): string {
  const d = new Date(Date.now() + msAhead)
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d)
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)!.value
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`
}

/** 直接向 DB 插入一个间隔任务（真实 store） */
function insertIntervalTask(
  userId: string,
  name: string,
  opts: { prompt?: string; interval?: number; enabled?: boolean } = {},
): string {
  const task = createTask({
    userId,
    name,
    schedule: `every ${opts.interval ?? 60}m`,
    prompt: opts.prompt ?? `${name}的提示词`,
  })
  updateTask(task.id, {
    scheduleType: 'every',
    scheduleInterval: (opts.interval ?? 60) * 60,
    enabled: opts.enabled ?? true,
  })
  return task.id
}

/** 读取 DB 中的任务行（零变化断言用） */
function getRow(taskId: string): CronTask | null {
  return getUserTasks('10001').find((t) => t.id === taskId) ?? null
}

const USER_A = '10001'
const USER_B = '20002'

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  db.exec('DELETE FROM task_executions')
  db.exec('DELETE FROM cron_tasks')
  vi.clearAllMocks()
})

describe('批量工具 schema（TC-BATCH-010 前置约束）', () => {
  it('4 个批量工具已定义且 JSON.stringify 后不含 "userId"', () => {
    const names = CRON_TOOLS.map((t) => t.function.name)
    expect(names).toContain('batch_create_scheduled_tasks')
    expect(names).toContain('batch_update_scheduled_tasks')
    expect(names).toContain('batch_delete_scheduled_tasks')
    expect(names).toContain('batch_pause_resume_scheduled_tasks')
    expect(CRON_TOOLS.length).toBe(11)

    const serialized = JSON.stringify(CRON_TOOLS)
    expect(serialized).not.toContain('userId')
    expect(serialized).not.toContain('user_id')
  })

  it('batch_pause_resume 的 action 参数限定 pause|resume', () => {
    const tool = CRON_TOOLS.find((t) => t.function.name === 'batch_pause_resume_scheduled_tasks')!
    expect(tool.function.parameters.properties.action.enum).toEqual(['pause', 'resume'])
  })
})

describe('batch_create_scheduled_tasks', () => {
  it('TC-BATCH-001: 3 条混合类型逐条成功并逐条返回', async () => {
    const result = await executeCronToolCall('batch_create_scheduled_tasks', {
      tasks: [
        { name: '单次提醒', schedule_type: 'oneTime', schedule_config: { at: futureISO(3600_000) }, prompt: '喝水' },
        { name: '每日晨会', schedule_type: 'cron', schedule_config: { time: '08:00' }, prompt: '晨会' },
        { name: '间隔提醒', schedule_type: 'interval', schedule_config: { interval_value: 10, interval_unit: 'm' }, prompt: '起身' },
      ],
    }, USER_A)

    expect(result).toContain('批量操作完成：成功 3 / 失败 0')
    expect(result).toContain('✅')
    expect(getUserTaskCount(USER_A)).toBe(3)

    const tasks = getUserTasks(USER_A)
    const oneTime = tasks.find((t) => t.name === '单次提醒')!
    const cron = tasks.find((t) => t.name === '每日晨会')!
    const interval = tasks.find((t) => t.name === '间隔提醒')!
    expect(oneTime.scheduleType).toBe('at')
    expect(oneTime.nextRunAt).toBeTruthy()
    expect(cron.scheduleType).toBe('cron')
    expect(cron.scheduleCron).toBe('00 08 * * *')
    expect(interval.scheduleType).toBe('every')
    expect(interval.scheduleInterval).toBe(600)
  })

  it('TC-BATCH-005: 单次调用恰好 20 条全部受理', async () => {
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      name: `任务${i + 1}`,
      schedule_type: 'interval',
      schedule_config: { interval_value: 30, interval_unit: 'm' },
      prompt: `提示词${i + 1}`,
    }))

    const result = await executeCronToolCall('batch_create_scheduled_tasks', { tasks }, USER_A)

    expect(result).toContain('批量操作完成：成功 20 / 失败 0')
    expect(getUserTaskCount(USER_A)).toBe(20)
  })

  it('TC-BATCH-006: 现有 19 个 + 批量创建 3 个 → 第 20 个成功，后 2 个拒绝并说明额度', async () => {
    for (let i = 0; i < 19; i++) {
      insertIntervalTask(USER_A, `存量任务${i + 1}`)
    }

    const result = await executeCronToolCall('batch_create_scheduled_tasks', {
      tasks: [
        { name: '新任务1', schedule_type: 'interval', schedule_config: { interval_value: 5, interval_unit: 'm' }, prompt: 'p' },
        { name: '新任务2', schedule_type: 'interval', schedule_config: { interval_value: 5, interval_unit: 'm' }, prompt: 'p' },
        { name: '新任务3', schedule_type: 'interval', schedule_config: { interval_value: 5, interval_unit: 'm' }, prompt: 'p' },
      ],
    }, USER_A)

    expect(result).toContain('批量操作完成：成功 1 / 失败 2')
    expect(result).toContain('20 个活跃任务上限')
    expect(getUserTaskCount(USER_A)).toBe(20)
    // 恰好第 20 个（新任务1）成功落库，后 2 个均被额度拒绝
    expect(getUserTasks(USER_A).find((t) => t.name === '新任务1')).toBeTruthy()
    expect(getUserTasks(USER_A).find((t) => t.name === '新任务2')).toBeFalsy()
    expect(getUserTasks(USER_A).find((t) => t.name === '新任务3')).toBeFalsy()
  })

  it('TC-BATCH-008: 空 tasks / 超过 20 条 → 整体拒绝', async () => {
    const empty = await executeCronToolCall('batch_create_scheduled_tasks', { tasks: [] }, USER_A)
    expect(empty).toContain('不能为空')

    const tasks = Array.from({ length: 21 }, (_, i) => ({
      name: `任务${i + 1}`,
      schedule_type: 'interval',
      schedule_config: { interval_value: 30, interval_unit: 'm' },
      prompt: 'p',
    }))
    const over = await executeCronToolCall('batch_create_scheduled_tasks', { tasks }, USER_A)
    expect(over).toContain('批量创建最多 20 条，本次 21 条')
    expect(getUserTaskCount(USER_A)).toBe(0)
  })
})

describe('batch_update_scheduled_tasks', () => {
  it('TC-BATCH-002: shared（prompt/silent）对全部任务生效', async () => {
    const id1 = insertIntervalTask(USER_A, '任务一')
    const id2 = insertIntervalTask(USER_A, '任务二')

    const result = await executeCronToolCall('batch_update_scheduled_tasks', {
      task_ids: [id1, id2],
      shared: { prompt: '统一新提示词', silent: true },
    }, USER_A)

    expect(result).toContain('批量操作完成：成功 2 / 失败 0')

    const t1 = getRow(id1)!
    const t2 = getRow(id2)!
    expect(t1.prompt).toBe('统一新提示词')
    expect(t1.silent).toBe(true)
    expect(t2.prompt).toBe('统一新提示词')
    expect(t2.silent).toBe(true)
  })

  it('TC-BATCH-003: schedule_updates 逐条改调度并重算 next_run、重建 Execution', async () => {
    const id1 = insertIntervalTask(USER_A, '任务一')
    const id2 = insertIntervalTask(USER_A, '任务二')

    const result = await executeCronToolCall('batch_update_scheduled_tasks', {
      task_ids: [id1, id2],
      schedule_updates: [
        { task_id: id1, schedule_type: 'interval', schedule_config: { interval_value: 5, interval_unit: 'm' } },
        { task_id: id2, schedule_type: 'cron', schedule_config: { time: '09:30' } },
      ],
    }, USER_A)

    expect(result).toContain('批量操作完成：成功 2 / 失败 0')

    const t1 = getRow(id1)!
    const t2 = getRow(id2)!
    expect(t1.scheduleInterval).toBe(300)
    expect(t1.nextRunAt).toBeTruthy()
    expect(t2.scheduleType).toBe('cron')
    expect(t2.scheduleCron).toBe('30 09 * * *')

    // 重建 Execution：旧 pending 被取消，存在新的 pending 执行
    // （nextRunAt 以 createdAt 为锚、Execution 以处理时刻为锚，秒边界内允许 ≤1s 偏差）
    const pending1 = findPendingByTask(id1)
    expect(pending1).not.toBeNull()
    expect(pending1!.scheduledAt).toBeGreaterThanOrEqual(t1.nextRunAt!)
    expect(pending1!.scheduledAt).toBeLessThan(t1.nextRunAt! + 2000)
  })

  it('time_shift: oneTime +30m 平移生效并重建 Execution，日志带 reason=time_shift', async () => {
    const task = createTask({
      userId: USER_A,
      name: '单次任务',
      schedule: `at ${futureISO(7200_000)}`,
      prompt: '提醒',
    })
    updateTask(task.id, { scheduleType: 'at', scheduleAt: Math.floor((Date.now() + 7200_000) / 1000) })

    const before = getRow(task.id)!.scheduleAt!

    const result = await executeCronToolCall('batch_update_scheduled_tasks', {
      task_ids: [task.id],
      time_shift: '+30m',
    }, USER_A)

    expect(result).toContain('批量操作完成：成功 1 / 失败 0')

    const after = getRow(task.id)!.scheduleAt!
    expect(after).toBe(before + 1800)

    const pending = findPendingByTask(task.id)
    expect(pending).not.toBeNull()

    const shiftLog = mockLogSystem.mock.calls.find(
      ([event, data]) => event === 'cron.task_updated' && (data as any)?.reason === 'time_shift',
    )
    expect(shiftLog).toBeTruthy()
  })

  it('TC-SHIFT-007 批量场景: interval 任务平移 → 该条失败说明不适用，其余正常', async () => {
    const intervalId = insertIntervalTask(USER_A, '间隔任务')
    const atTask = createTask({
      userId: USER_A,
      name: '单次任务',
      schedule: `at ${futureISO(7200_000)}`,
      prompt: '提醒',
    })
    const baseAt = Math.floor((Date.now() + 7200_000) / 1000)
    updateTask(atTask.id, { scheduleType: 'at', scheduleAt: baseAt })

    const result = await executeCronToolCall('batch_update_scheduled_tasks', {
      task_ids: [intervalId, atTask.id],
      time_shift: '+30m',
    }, USER_A)

    expect(result).toContain('批量操作完成：成功 1 / 失败 1')
    expect(result).toContain('间隔任务不支持时间平移')
    expect(getRow(atTask.id)!.scheduleAt).toBe(baseAt + 1800)
  })

  it('TC-BATCH-007: task_ids 含重复 ID → 去重保留首个 + dedup 日志 + 正常处理', async () => {
    const id1 = insertIntervalTask(USER_A, '任务一')

    const result = await executeCronToolCall('batch_update_scheduled_tasks', {
      task_ids: [id1, id1, id1],
      shared: { prompt: '去重后的提示词' },
    }, USER_A)

    // 去重后只处理一次
    expect(result).toContain('批量操作完成：成功 1 / 失败 0')
    expect(result.split('\n').filter((l) => l.startsWith('✅')).length).toBe(1)
    expect(getRow(id1)!.prompt).toBe('去重后的提示词')

    const dedupLog = mockLogSystem.mock.calls.find(
      ([event, data]) => event === 'cron.batch_op' && (data as any)?.dedup === 2,
    )
    expect(dedupLog).toBeTruthy()
  })

  it('TC-BATCH-008: 空 task_ids → 整体拒绝', async () => {
    const result = await executeCronToolCall('batch_update_scheduled_tasks', {
      task_ids: [],
      shared: { prompt: 'x' },
    }, USER_A)
    expect(result).toContain('不能为空')
  })

  it('TC-BATCH-009: 部分 ID 不存在 + 部分参数非法 → 逐条报告，其余正常执行', async () => {
    const id1 = insertIntervalTask(USER_A, '任务一')

    // 不存在的 ID
    const missing = await executeCronToolCall('batch_update_scheduled_tasks', {
      task_ids: [id1, 'nonexistent-id'],
      shared: { prompt: '新提示词' },
    }, USER_A)
    expect(missing).toContain('批量操作完成：成功 1 / 失败 1')
    expect(missing).toContain('任务不存在')
    expect(getRow(id1)!.prompt).toBe('新提示词')

    // 参数非法：schedule_updates 缺 schedule_config
    const invalid = await executeCronToolCall('batch_update_scheduled_tasks', {
      task_ids: [id1],
      schedule_updates: [{ task_id: id1, schedule_type: 'interval' }],
    }, USER_A)
    expect(invalid).toContain('批量操作完成：成功 0 / 失败 1')
    expect(invalid).toContain('schedule_config')

    // 参数非法：time_shift 格式错误（+abc）
    const badShift = await executeCronToolCall('batch_update_scheduled_tasks', {
      task_ids: [id1],
      time_shift: '+abc',
    }, USER_A)
    expect(badShift).toContain('批量操作完成：成功 0 / 失败 1')
    expect(badShift).toContain('无效的时间平移格式')
  })
})

describe('batch_delete / batch_pause_resume', () => {
  it('TC-BATCH-004: batch_delete 逐条删除任务与执行记录', async () => {
    const id1 = insertIntervalTask(USER_A, '任务一')
    const id2 = insertIntervalTask(USER_A, '任务二')

    const result = await executeCronToolCall('batch_delete_scheduled_tasks', {
      task_ids: [id1, id2],
    }, USER_A)

    expect(result).toContain('批量操作完成：成功 2 / 失败 0')
    expect(getRow(id1)).toBeNull()
    expect(getRow(id2)).toBeNull()
    expect(getUserTaskCount(USER_A)).toBe(0)

    // 执行记录一并删除
    const execCount = db.prepare('SELECT COUNT(*) as c FROM task_executions WHERE task_id = ?').get(id1) as { c: number }
    expect(execCount.c).toBe(0)
  })

  it('TC-BATCH-004: batch_pause_resume 暂停/恢复逐条生效', async () => {
    const id1 = insertIntervalTask(USER_A, '任务一')
    const id2 = insertIntervalTask(USER_A, '任务二')

    const pauseResult = await executeCronToolCall('batch_pause_resume_scheduled_tasks', {
      action: 'pause',
      task_ids: [id1, id2],
    }, USER_A)
    expect(pauseResult).toContain('批量操作完成：成功 2 / 失败 0')
    expect(getRow(id1)!.enabled).toBe(false)
    expect(getRow(id2)!.enabled).toBe(false)

    const resumeResult = await executeCronToolCall('batch_pause_resume_scheduled_tasks', {
      action: 'resume',
      task_ids: [id1, id2],
    }, USER_A)
    expect(resumeResult).toContain('批量操作完成：成功 2 / 失败 0')
    expect(getRow(id1)!.enabled).toBe(true)
    expect(getRow(id2)!.enabled).toBe(true)
  })

  it('TC-BATCH-008: batch_delete 空 task_ids → 整体拒绝', async () => {
    const result = await executeCronToolCall('batch_delete_scheduled_tasks', {
      task_ids: [],
    }, USER_A)
    expect(result).toContain('不能为空')
    expect(getUserTaskCount(USER_A)).toBe(0)
  })

  it('TC-BATCH-008: batch_pause_resume 非法 action → 整体拒绝', async () => {
    const result = await executeCronToolCall('batch_pause_resume_scheduled_tasks', {
      action: 'restart',
      task_ids: ['whatever'],
    }, USER_A)
    expect(result).toContain('pause')
    expect(result).toContain('resume')
  })
})

describe('批量工具跨用户隔离（TC-BATCH-010）', () => {
  it('混入他人任务 ID → 该条"任务不存在"，他人数据零改动（DB 断言）', async () => {
    // userA 的任务
    const aInterval = insertIntervalTask(USER_A, 'A的间隔任务')
    const aOneTime = createTask({
      userId: USER_A,
      name: 'A的单次任务',
      schedule: `at ${futureISO(7200_000)}`,
      prompt: 'A的原始提示词',
    })
    updateTask(aOneTime.id, { scheduleType: 'at', scheduleAt: Math.floor((Date.now() + 7200_000) / 1000) })
    const aOriginal = getRow(aOneTime.id)!

    // userB 批量操作混入 userA 的任务 ID
    const updateResult = await executeCronToolCall('batch_update_scheduled_tasks', {
      task_ids: [aInterval, aOneTime.id],
      shared: { prompt: 'B想改的提示词' },
    }, USER_B)
    expect(updateResult).toContain('任务不存在')
    expect(updateResult).toContain('批量操作完成：成功 0 / 失败 2')

    const deleteResult = await executeCronToolCall('batch_delete_scheduled_tasks', {
      task_ids: [aInterval, aOneTime.id],
    }, USER_B)
    expect(deleteResult).toContain('任务不存在')

    const pauseResult = await executeCronToolCall('batch_pause_resume_scheduled_tasks', {
      action: 'pause',
      task_ids: [aInterval, aOneTime.id],
    }, USER_B)
    expect(pauseResult).toContain('任务不存在')

    const resumeResult = await executeCronToolCall('batch_pause_resume_scheduled_tasks', {
      action: 'resume',
      task_ids: [aInterval, aOneTime.id],
    }, USER_B)
    expect(resumeResult).toContain('任务不存在')

    // DB 零变化断言：userA 的任务依然存在且字段原样
    const aIntervalRow = getRow(aInterval)!
    expect(aIntervalRow).not.toBeNull()
    expect(aIntervalRow.prompt).toBe('A的间隔任务的提示词')
    expect(aIntervalRow.enabled).toBe(true)

    const aOneTimeRow = getRow(aOneTime.id)!
    expect(aOneTimeRow).not.toBeNull()
    expect(aOneTimeRow.prompt).toBe(aOriginal.prompt)
    expect(aOneTimeRow.scheduleAt).toBe(aOriginal.scheduleAt)
    expect(aOneTimeRow.enabled).toBe(true)
    expect(aOneTimeRow.status).toBeUndefined()
    expect(getUserTaskCount(USER_A)).toBe(2)
    expect(getUserTaskCount(USER_B)).toBe(0)
  })

  it('batch_create 逐条校验额度：额度按 userB 自身计算，与 userA 无关', async () => {
    // userA 占满 20 个
    for (let i = 0; i < 20; i++) {
      insertIntervalTask(USER_A, `A的任务${i + 1}`)
    }

    // userB 无任务，批量创建 2 条应全部成功（额度按用户隔离）
    const result = await executeCronToolCall('batch_create_scheduled_tasks', {
      tasks: [
        { name: 'B任务1', schedule_type: 'interval', schedule_config: { interval_value: 10, interval_unit: 'm' }, prompt: 'p' },
        { name: 'B任务2', schedule_type: 'interval', schedule_config: { interval_value: 10, interval_unit: 'm' }, prompt: 'p' },
      ],
    }, USER_B)

    expect(result).toContain('批量操作完成：成功 2 / 失败 0')
    expect(getUserTaskCount(USER_B)).toBe(2)
    expect(getUserTaskCount(USER_A)).toBe(20)
  })
})

describe('CRON_SYSTEM_PROMPT 重写（spec 5.1 六要点）', () => {
  it('提示词包含时间规则/隔离硬约束/类型判断/批量指引/额度20/生命周期', async () => {
    const { CRON_SYSTEM_PROMPT } = await import('../tools')

    // 时间规则
    expect(CRON_SYSTEM_PROMPT).toContain('[系统时间')
    expect(CRON_SYSTEM_PROMPT).toContain('[MM-DD HH:mm]')
    // 用户隔离硬约束
    expect(CRON_SYSTEM_PROMPT).toContain('QQ')
    expect(CRON_SYSTEM_PROMPT).toContain('禁止')
    // 类型判断
    expect(CRON_SYSTEM_PROMPT).toContain('oneTime')
    expect(CRON_SYSTEM_PROMPT).toContain('cron')
    expect(CRON_SYSTEM_PROMPT).toContain('interval')
    // 批量指引
    expect(CRON_SYSTEM_PROMPT).toContain('batch_create_scheduled_tasks')
    expect(CRON_SYSTEM_PROMPT).toContain('batch_update_scheduled_tasks')
    expect(CRON_SYSTEM_PROMPT).toContain('list_scheduled_tasks')
    expect(CRON_SYSTEM_PROMPT).toContain('time_shift')
    // 额度 20
    expect(CRON_SYSTEM_PROMPT).toContain('20')
    // 生命周期
    expect(CRON_SYSTEM_PROMPT).toContain('执行完成')
    expect(CRON_SYSTEM_PROMPT).toContain('重新激活')
  })
})
