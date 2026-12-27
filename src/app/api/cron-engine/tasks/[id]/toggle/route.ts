import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getCronEngine } from '@/lib/cron/engine'
import { rowToEngineTask } from '@/lib/cron/engine/row-to-task'
import {
  cancelPendingByTask,
  createExecution,
  computeNextExecutionTime,
} from '@/lib/cron/engine/processor'
import type { CronTaskDbRow } from '@/lib/cron/engine/row-to-task'

interface RouteParams {
  params: Promise<{ id: string }>
}

export async function POST(request: Request, { params }: RouteParams) {
  try {
    const { id } = await params
    const row = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(id) as CronTaskDbRow | undefined
    if (!row) {
      return NextResponse.json({ success: false, message: '任务不存在' }, { status: 404 })
    }

    const newEnabled = row.enabled === 1 ? 0 : 1
    if (newEnabled === 0 && row.status) {
      return NextResponse.json(
        { success: false, message: '任务已终态，无需暂停' },
        { status: 400 },
      )
    }
    if (newEnabled === 1 && row.status) {
      return NextResponse.json(
        { success: false, message: '任务已终态，请修改调度规则后重新激活' },
        { status: 400 },
      )
    }

    const engine = getCronEngine()
    db.prepare('UPDATE cron_tasks SET enabled = ?, updated_at = ? WHERE id = ?')
      .run(newEnabled, Date.now(), id)

    if (newEnabled === 0) {
      cancelPendingByTask(id)
      engine.unregisterTask(id)
    } else {
      // 先确保 DB 恰好一条 pending，再注册引擎入堆；顺序修正避免 register 与 route 各建一条
      const updatedRow = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(id) as CronTaskDbRow
      const task = rowToEngineTask(updatedRow)
      const nextTime = computeNextExecutionTime(task, Date.now())
      if (nextTime) {
        createExecution({
          taskId: task.id,
          userId: task.userId,
          scheduledAt: nextTime,
          status: 'pending',
          scheduleType: task.schedule.type,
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
          maxRetries: 2,
        })
      }
      engine.registerTask(task)
    }

    return NextResponse.json({
      success: true,
      data: { enabled: newEnabled === 1 },
      message: newEnabled ? '已启用' : '已暂停',
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return NextResponse.json({ success: false, message }, { status: 500 })
  }
}
