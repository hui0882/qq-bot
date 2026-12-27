/**
 * 定时任务引擎 API - 任务列表和创建
 *
 * GET  /api/cron-engine/tasks - 查询任务列表
 * POST /api/cron-engine/tasks - 严格校验并原子创建任务
 */

import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import {
  parseSchedule,
  calculateNextCron,
  normalizeTimezone,
  CronValidationError,
} from '@/lib/cron/parser'
import { getCronEngine } from '@/lib/cron/engine'
import { rowToEngineTask } from '@/lib/cron/engine/row-to-task'
import { createTaskWithExecution } from '@/lib/cron/store'
import { configManager } from '@/lib/config'
import { resolveEffectiveChannel } from '@/lib/channel/policy'
import type { TaskChannel, TaskScene, ExecutionMode } from '@/lib/cron/types'
import type { CronTaskDbRow } from '@/lib/cron/engine/row-to-task'

const MAX_ACTIVE_TASKS = 20
const DEDUPE_WINDOW_MS = 5 * 60 * 1000

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const userId = searchParams.get('userId')

    const rows = userId
      ? db.prepare('SELECT * FROM cron_tasks WHERE user_id = ? ORDER BY created_at DESC').all(userId)
      : db.prepare('SELECT * FROM cron_tasks ORDER BY created_at DESC').all()

    return NextResponse.json({
      success: true,
      data: (rows as CronTaskDbRow[]).map(rowToEngineTask),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return NextResponse.json({ success: false, message }, { status: 500 })
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json()
    const userId = typeof body.userId === 'string' ? body.userId.trim() : ''
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    const schedule = typeof body.schedule === 'string' ? body.schedule.trim() : ''
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''

    if (!userId || !name || !schedule || !prompt) {
      return NextResponse.json(
        { success: false, message: '缺少必要字段: userId, name, schedule, prompt' },
        { status: 400 },
      )
    }

    try {
      const now = Date.now()
      const timezone = normalizeTimezone(body.timezone || 'Asia/Shanghai')
      const parsed = parseSchedule(schedule, { timezone, now })
      const outputFormat = body.outputFormat ?? body.output_format ?? 'text'
      if (outputFormat !== 'text' && outputFormat !== 'voice') {
        return NextResponse.json(
          { success: false, message: '无效的 outputFormat，只支持 text 或 voice' },
          { status: 400 },
        )
      }
      const mode = (body.mode ?? 'agent') as ExecutionMode
      if (mode !== 'agent' && mode !== 'reminder') {
        return NextResponse.json(
          { success: false, message: '无效的 mode，只支持 agent 或 reminder' },
          { status: 400 },
        )
      }

      let channel = (body.channel ?? (() => {
        try { return resolveEffectiveChannel(configManager.getConfig()) } catch { return 'qqbot' }
      })()) as TaskChannel
      if (channel !== 'qqbot' && channel !== 'napcat') {
        return NextResponse.json({ success: false, message: '无效的 channel，只支持 qqbot 或 napcat' }, { status: 400 })
      }
      const scene = (body.scene ?? 'private') as TaskScene
      if (scene !== 'private' && scene !== 'group') {
        return NextResponse.json({ success: false, message: '无效的 scene，只支持 private 或 group' }, { status: 400 })
      }
      const targetId = String(body.targetId ?? body.target_id ?? body.groupId ?? userId).trim()
      if (!targetId) {
        return NextResponse.json({ success: false, message: '缺少目标 ID target_id' }, { status: 400 })
      }

      let tools: string[] | undefined
      if (body.tools !== undefined && body.tools !== null) {
        if (!Array.isArray(body.tools) || body.tools.some((t: unknown) => typeof t !== 'string')) {
          return NextResponse.json({ success: false, message: 'tools 必须是字符串数组' }, { status: 400 })
        }
        const mapped: string[] = (body.tools as unknown[]).map((t) => String(t).trim()).filter(Boolean)
        tools = [...new Set(mapped)]
      }

      const maxRetries = Number(body.maxRetries ?? body.max_retries ?? 2)
      if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) {
        return NextResponse.json({ success: false, message: 'maxRetries 必须是 0-10 的整数' }, { status: 400 })
      }

      const nextRunAt = parsed.type === 'at'
        ? (parsed.at || 0) * 1000
        : parsed.type === 'every'
          ? (Math.floor(now / 1000) + (parsed.interval || 0)) * 1000
          : calculateNextCron(parsed.cron!, Math.floor(now / 1000), timezone) * 1000

      if (!nextRunAt || nextRunAt <= now) {
        return NextResponse.json({ success: false, message: '解析后的首次执行时间必须晚于当前时间' }, { status: 400 })
      }

      const idempotencyKey = typeof body.idempotencyKey === 'string'
        ? body.idempotencyKey
        : typeof body.idempotency_key === 'string'
          ? body.idempotency_key
          : undefined

      const atomic = createTaskWithExecution({
        userId,
        name,
        description: typeof body.description === 'string' ? body.description.trim() || undefined : undefined,
        schedule,
        prompt,
        tools,
        endTime: body.endTime !== undefined && body.endTime !== null ? Number(body.endTime) : undefined,
        silent: Boolean(body.silent),
        outputFormat,
        scheduleType: parsed.type,
        scheduleCron: parsed.type === 'cron' ? parsed.cron : null,
        scheduleInterval: parsed.type === 'every' ? parsed.interval : null,
        scheduleAt: parsed.type === 'at' ? parsed.at : null,
        nextRunAt,
        idempotencyKey,
        mode,
        timezone,
        channel,
        scene,
        targetId,
        maxRetries,
        firstExecutionAt: nextRunAt,
        maxTasks: MAX_ACTIVE_TASKS,
        dedupeWindowMs: DEDUPE_WINDOW_MS,
      }, now)

      if (atomic.quotaExceeded) {
        return NextResponse.json(
          { success: false, message: `已达 ${MAX_ACTIVE_TASKS} 个活跃任务上限` },
          { status: 400 },
        )
      }
      if (!atomic.task) {
        return NextResponse.json({ success: false, message: '任务创建失败' }, { status: 500 })
      }

      const row = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(atomic.task.id) as CronTaskDbRow | undefined
      if (!row) {
        return NextResponse.json({ success: false, message: '任务创建后读取失败' }, { status: 500 })
      }
      const task = rowToEngineTask(row)

      if (atomic.created) {
        getCronEngine().registerTask(task)
      }

      return NextResponse.json({
        success: true,
        data: task,
        deduplicated: !atomic.created,
        message: atomic.created
          ? '任务创建成功'
          : `已存在相同的活跃任务「${task.name}」，未重复创建`,
      })
    } catch (parseError) {
      const message = parseError instanceof CronValidationError
        ? `[${parseError.code}] ${parseError.message}`
        : parseError instanceof Error
          ? parseError.message
          : String(parseError)
      return NextResponse.json({ success: false, message }, { status: 400 })
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return NextResponse.json({ success: false, message }, { status: 500 })
  }
}
