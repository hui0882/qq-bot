import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getCronEngine } from '@/lib/cron/engine'
import { rowToEngineTask } from '@/lib/cron/engine/row-to-task'
import { cancelPendingByTask, createExecution, computeNextExecutionTime } from '@/lib/cron/engine/processor'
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

    // 终态任务（completed/expired）拒绝暂停：系统事实与用户意志正交，
    // 暂停对终态任务无意义（TC-STATE-008）
    if (newEnabled === 0 && row.status) {
      return NextResponse.json(
        { success: false, message: '任务已终态，无需暂停' },
        { status: 400 },
      )
    }

    db.prepare('UPDATE cron_tasks SET enabled = ?, updated_at = ? WHERE id = ?')
      .run(newEnabled, Date.now(), id)

    const engine = getCronEngine()

    if (newEnabled === 0) {
      // 暂停：取消 pending 执行
      cancelPendingByTask(id)
    } else {
      // 启用：重新注册并创建 Execution
      const task = rowToEngineTask(row)
      task.enabled = true
      engine.registerTask(task)
      const nextTime = computeNextExecutionTime(task, Date.now())
      if (nextTime) {
      createExecution({
        taskId: id,
        userId: row.user_id,
        scheduledAt: nextTime,
        status: 'pending',
        scheduleType: task.schedule.type,
        taskName: row.name,
        prompt: row.prompt,
        tools: row.tools || undefined,
        outputFormat: (row.output_format as 'text' | 'voice') || 'text',
        attempts: 0,
        maxRetries: 2,
      })
      }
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
