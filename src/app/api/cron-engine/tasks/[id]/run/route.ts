/**
 * 定时任务引擎 API - 手动触发任务
 *
 * POST /api/cron-engine/tasks/[id]/run - 手动立即执行
 *
 * 执行链路与新引擎统一（执行器统一收口）：
 * 创建 pending Execution → CAS 抢占 → executeTask（共享执行器）→
 * finalizeExecution（manualRun: true，仅同步 last_run_* 与 run_count，
 * 不改任务状态、不改调度、不推送失败通知）
 */

import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { createExecution, getExecution, casRunning } from '@/lib/cron/engine/processor'
import { executeTask, finalizeExecution, rowToEngineTask } from '@/lib/cron/engine'
import type { CronTaskDbRow } from '@/lib/cron/engine/row-to-task'

interface RouteParams {
  params: Promise<{ id: string }>
}

/**
 * POST /api/cron-engine/tasks/[id]/run
 *
 * 手动触发任务执行
 */
export async function POST(request: Request, { params }: RouteParams) {
  try {
    const { id } = await params

    const row = db.prepare(`
      SELECT * FROM cron_tasks WHERE id = ?
    `).get(id) as CronTaskDbRow | undefined

    if (!row) {
      return NextResponse.json({ success: false, message: '任务不存在' }, { status: 404 })
    }

    const task = rowToEngineTask(row)
    const now = Date.now()

    // 创建即时执行的 Execution（pending）
    const execId = createExecution({
      taskId: row.id,
      userId: row.user_id,
      scheduledAt: now,
      status: 'pending',
      scheduleType: task.schedule.type,
      taskName: row.name,
      prompt: row.prompt,
      tools: row.tools || undefined,
      outputFormat: (row.output_format as 'text' | 'voice') || 'text',
      attempts: 0,
      maxRetries: 2,
    })

    // CAS 抢占 pending → running（与新引擎状态机一致）
    if (!casRunning(execId, now)) {
      return NextResponse.json(
        { success: false, message: '任务执行记录抢占失败，请重试' },
        { status: 500 },
      )
    }

    const exec = getExecution(execId)
    if (!exec) {
      return NextResponse.json(
        { success: false, message: '执行记录创建失败' },
        { status: 500 },
      )
    }

    // 执行（LLM 重试已收口在 callLLM 内部）
    const result = await executeTask(exec)

    // 手动执行收尾：仅同步 last_run_*/run_count，不改状态、不改调度、不推送
    await finalizeExecution(task, exec, result, 2, { manualRun: true })

    // 任务的下次执行时间（手动执行不改变调度，原样返回）
    const latest = db.prepare('SELECT next_run_at FROM cron_tasks WHERE id = ?').get(id) as
      | { next_run_at: number | null }
      | undefined

    return NextResponse.json({
      success: true,
      data: {
        executionId: execId,
        status: result.status,
        result: result.result,
        error: result.error,
        duration: result.duration,
        nextExecutionAt: latest?.next_run_at ?? null,
      },
      message: '任务执行完成',
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return NextResponse.json({ success: false, message }, { status: 500 })
  }
}
