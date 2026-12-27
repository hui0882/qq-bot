/**
 * 定时任务引擎 API - 手动触发任务
 *
 * 与 /cron run 共用 runTaskNow：finalizeExecution 必传 manualRun: true，
 * 不因循环任务多生成一条 pending。
 */

import { NextResponse } from 'next/server'
import { runTaskNow } from '@/lib/cron/engine/run-now'

interface RouteParams {
  params: Promise<{ id: string }>
}

export async function POST(request: Request, { params }: RouteParams) {
  try {
    const { id } = await params
    const result = await runTaskNow(id)
    return NextResponse.json({
      success: true,
      data: result,
      message: '任务执行完成',
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const status = message === '任务不存在' ? 404 : 500
    return NextResponse.json({ success: false, message }, { status })
  }
}
