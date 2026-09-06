/**
 * 定时任务引擎 API - 引擎运行状态
 *
 * GET /api/cron-engine/status - 查询引擎健康状态（前端健康徽章数据源）
 */

import { NextResponse } from 'next/server'
import { getCronEngine } from '@/lib/cron/engine'

/**
 * GET /api/cron-engine/status
 *
 * 返回引擎运行状态：
 * - running: 引擎主循环是否运行中
 * - buffered: 预取缓冲中的执行数
 * - runningCount: 正在执行的任务数
 * - totalTasks / enabledTasks: 任务总数 / 启用任务数
 */
export async function GET() {
  try {
    const engine = getCronEngine()
    return NextResponse.json({
      success: true,
      data: engine.getStatus(),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return NextResponse.json({ success: false, message }, { status: 500 })
  }
}
