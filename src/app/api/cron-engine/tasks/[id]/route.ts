/**
 * 定时任务引擎 API - 单个任务操作
 *
 * GET    /api/cron-engine/tasks/[id] - 查询任务详情
 * PUT    /api/cron-engine/tasks/[id] - 更新任务（切换调度时显式清空旧列）
 * DELETE /api/cron-engine/tasks/[id] - 删除任务
 */

import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { logger } from '@/lib/logger'
import {
  parseSchedule,
  calculateNextRun,
  normalizeTimezone,
  CronValidationError,
} from '@/lib/cron/parser'
import { buildScheduleFromConfig } from '@/lib/cron/schedule-config'
import { getCronEngine } from '@/lib/cron/engine'
import { rowToEngineTask } from '@/lib/cron/engine/row-to-task'
import { rowToTask, updateTask } from '@/lib/cron/store'
import {
  cancelPendingByTask,
  deleteExecutionsByTask,
  createExecution,
  computeNextExecutionTime,
  refreshPendingExecutionSnapshots,
  serializeExecutionForApi,
} from '@/lib/cron/engine/processor'
import type { CronTaskDbRow } from '@/lib/cron/engine/row-to-task'
import type { CronTask } from '@/lib/cron/types'

interface RouteParams {
  params: Promise<{ id: string }>
}

export async function GET(request: Request, { params }: RouteParams) {
  try {
    const { id } = await params
    const row = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(id) as CronTaskDbRow | undefined
    if (!row) {
      return NextResponse.json({ success: false, message: '任务不存在' }, { status: 404 })
    }

    const task = rowToEngineTask(row)
    const executions = db.prepare(`
      SELECT * FROM task_executions WHERE task_id = ? ORDER BY scheduled_at DESC LIMIT 20
    `).all(id) as Array<Parameters<typeof serializeExecutionForApi>[0]>

    return NextResponse.json({
      success: true,
      data: {
        task,
        executions: executions.map(serializeExecutionForApi),
      },
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return NextResponse.json({ success: false, message }, { status: 500 })
  }
}

export async function PUT(request: Request, { params }: RouteParams) {
  try {
    const { id } = await params
    const body = await request.json()
    const existing = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(id) as CronTaskDbRow | undefined
    if (!existing) {
      return NextResponse.json({ success: false, message: '任务不存在' }, { status: 404 })
    }

    const existingTask = rowToTask(existing)
    const now = Date.now()
    const updates: Record<string, any> = {}
    let scheduleChanged = false
    let newScheduleRaw: string | undefined
    let newParsed: ReturnType<typeof parseSchedule> | undefined
    let targetTimezone = existingTask.timezone || 'Asia/Shanghai'

    if (body.timezone !== undefined) {
      targetTimezone = normalizeTimezone(body.timezone)
      if (targetTimezone !== existingTask.timezone) updates.timezone = targetTimezone
    }
    if (body.name !== undefined) {
      if (typeof body.name !== 'string' || !body.name.trim()) {
        return NextResponse.json({ success: false, message: '任务名称不能为空' }, { status: 400 })
      }
      updates.name = body.name.trim()
    }
    if (body.description !== undefined) updates.description = body.description
    if (body.prompt !== undefined) {
      if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
        return NextResponse.json({ success: false, message: '任务提示词不能为空' }, { status: 400 })
      }
      updates.prompt = body.prompt.trim()
    }
    if (body.tools !== undefined) {
      if (body.tools !== null && (!Array.isArray(body.tools) || body.tools.some((t: unknown) => typeof t !== 'string'))) {
        return NextResponse.json({ success: false, message: 'tools 必须是字符串数组' }, { status: 400 })
      }
      updates.tools = Array.isArray(body.tools) ? [...new Set(body.tools.map((t: string) => t.trim()).filter(Boolean))] : []
    }
    if (body.outputFormat !== undefined || body.output_format !== undefined) {
      const format = body.outputFormat ?? body.output_format
      if (format !== 'text' && format !== 'voice') {
        return NextResponse.json({ success: false, message: '无效的 outputFormat，只支持 text 或 voice' }, { status: 400 })
      }
      updates.outputFormat = format
    }
    if (body.mode !== undefined) {
      if (body.mode !== 'agent' && body.mode !== 'reminder') {
        return NextResponse.json({ success: false, message: '无效的 mode，只支持 agent 或 reminder' }, { status: 400 })
      }
      updates.mode = body.mode
    }
    if (body.channel !== undefined) {
      if (body.channel !== 'qqbot' && body.channel !== 'napcat') {
        return NextResponse.json({ success: false, message: '无效的 channel' }, { status: 400 })
      }
      updates.channel = body.channel
    }
    if (body.scene !== undefined) {
      if (body.scene !== 'private' && body.scene !== 'group') {
        return NextResponse.json({ success: false, message: '无效的 scene' }, { status: 400 })
      }
      updates.scene = body.scene
    }
    if (body.targetId !== undefined || body.target_id !== undefined) {
      const target = String(body.targetId ?? body.target_id ?? '').trim()
      if (!target) return NextResponse.json({ success: false, message: 'target_id 不能为空' }, { status: 400 })
      updates.targetId = target
    }
    if (body.silent !== undefined) updates.silent = Boolean(body.silent)
    if (body.enabled !== undefined) updates.enabled = Boolean(body.enabled)
    if (body.endTime !== undefined) updates.endTime = body.endTime === null ? null : Number(body.endTime)

    // 调度切换：支持 schedule 字符串以及 schedule_type + schedule_config
    if (body.schedule !== undefined || body.schedule_type !== undefined || body.schedule_config !== undefined) {
      if (body.schedule_type !== undefined || body.schedule_config !== undefined) {
        if (!body.schedule_type || !body.schedule_config || typeof body.schedule_config !== 'object') {
          return NextResponse.json(
            { success: false, message: '修改调度需要同时提供 schedule_type 和 schedule_config' },
            { status: 400 },
          )
        }
        const built = buildScheduleFromConfig(String(body.schedule_type), body.schedule_config, {
          timezone: targetTimezone,
          now,
        })
        newScheduleRaw = built.schedule
        newParsed = parseSchedule(built.schedule, { timezone: targetTimezone, now })
        if (built.endTime !== undefined) updates.endTime = built.endTime
      } else {
        if (typeof body.schedule !== 'string' || !body.schedule.trim()) {
          return NextResponse.json({ success: false, message: 'schedule 不能为空' }, { status: 400 })
        }
        const scheduleText = body.schedule.trim()
        newScheduleRaw = scheduleText
        newParsed = parseSchedule(scheduleText, { timezone: targetTimezone, now })
      }
      scheduleChanged = true
      updates.scheduleRaw = newScheduleRaw
      updates.scheduleType = newParsed.type
      updates.scheduleCron = newParsed.type === 'cron' ? newParsed.cron : null
      updates.scheduleInterval = newParsed.type === 'every' ? newParsed.interval : null
      updates.scheduleAt = newParsed.type === 'at' ? newParsed.at : null
      updates.status = null
      // 未显式传入 endTime 时，切换调度默认清理旧截止时间
      if (body.endTime === undefined && newParsed.type !== 'every') updates.endTime = null
    } else if (updates.timezone && existingTask.scheduleType === 'cron') {
      const merged = { ...existingTask, ...updates } as CronTask
      updates.nextRunAt = calculateNextRun(merged, now) * 1000
      updates.status = null
      scheduleChanged = true
      newParsed = parseSchedule(existingTask.scheduleRaw, { timezone: targetTimezone, now })
    }

    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ success: false, message: '没有要更新的内容' }, { status: 400 })
    }

    if (scheduleChanged) {
      const mergedForCalc = { ...existingTask, ...updates, timezone: targetTimezone } as CronTask
      updates.nextRunAt = calculateNextRun(mergedForCalc, now) * 1000
    }
    updates.updatedAt = now

    if (scheduleChanged) cancelPendingByTask(id)
    if (body.enabled === false) cancelPendingByTask(id)

    updateTask(id, updates)

    const updatedRow = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(id) as CronTaskDbRow
    const updatedTask = rowToEngineTask(updatedRow)
    const engine = getCronEngine()

    if (body.enabled === false) {
      engine.unregisterTask(id)
    } else if (scheduleChanged || body.enabled === true) {
      const nextTime = updatedTask.nextRunAt ?? computeNextExecutionTime(updatedTask, now)
      if (nextTime && updatedTask.enabled) {
        createExecution({
          taskId: updatedTask.id,
          userId: updatedTask.userId,
          scheduledAt: nextTime,
          status: 'pending',
          scheduleType: updatedTask.schedule.type,
          taskName: updatedTask.name,
          prompt: updatedTask.prompt,
          tools: updatedTask.tools ? JSON.stringify(updatedTask.tools) : undefined,
          outputFormat: updatedTask.outputFormat,
          mode: updatedTask.mode,
          timezone: updatedTask.timezone,
          channel: updatedTask.channel,
          scene: updatedTask.scene,
          targetId: updatedTask.targetId,
          silent: updatedTask.silent === true,
          attempts: 0,
          maxRetries: 2,
        })
      }
      engine.registerTask(updatedTask)
    } else {
      refreshPendingExecutionSnapshots(updatedTask)
      engine.registerTask(updatedTask)
    }

    return NextResponse.json({
      success: true,
      data: updatedTask,
      message: '任务更新成功',
    })
  } catch (error) {
    const message = error instanceof CronValidationError
      ? `[${error.code}] ${error.message}`
      : error instanceof Error
        ? error.message
        : String(error)
    const status = error instanceof CronValidationError ? 400 : 500
    return NextResponse.json({ success: false, message }, { status })
  }
}

export async function DELETE(request: Request, { params }: RouteParams) {
  try {
    const { id } = await params
    const existing = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(id) as
      | { id: string; user_id: string; name: string; schedule_type: string }
      | undefined
    if (!existing) {
      return NextResponse.json({ success: false, message: '任务不存在' }, { status: 404 })
    }

    deleteExecutionsByTask(id)
    db.prepare('DELETE FROM cron_logs WHERE task_id = ?').run(id)
    db.prepare('DELETE FROM cron_tasks WHERE id = ?').run(id)
    getCronEngine().unregisterTask(id)

    logger.logSystem('cron.task_deleted', {
      userId: existing.user_id,
      taskId: existing.id,
      taskName: existing.name,
      scheduleType: existing.schedule_type,
    })

    return NextResponse.json({ success: true, message: `已删除任务「${existing.name}」` })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return NextResponse.json({ success: false, message }, { status: 500 })
  }
}
