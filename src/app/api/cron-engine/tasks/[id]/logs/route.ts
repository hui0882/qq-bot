import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { serializeExecutionForApi } from '@/lib/cron/engine/processor'

interface RouteParams {
  params: Promise<{ id: string }>
}

export async function GET(request: Request, { params }: RouteParams) {
  try {
    const { id } = await params
    const { searchParams } = new URL(request.url)
    const limit = Math.min(200, Math.max(1, parseInt(searchParams.get('limit') || '20', 10) || 20))

    const rows = db.prepare(`
      SELECT * FROM task_executions
      WHERE task_id = ?
      ORDER BY scheduled_at DESC
      LIMIT ?
    `).all(id, limit) as Array<Parameters<typeof serializeExecutionForApi>[0]>

    // 统一保留旧 snake_case 字段与 camelCase 字段（含 mode/timezone/channel/duration/silent）
    return NextResponse.json({
      success: true,
      data: rows.map(serializeExecutionForApi),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return NextResponse.json({ success: false, message }, { status: 500 })
  }
}
