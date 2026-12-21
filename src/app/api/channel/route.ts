// src/app/api/channel/route.ts
// 通道状态查询与切换（仅当配置文件 channel.switcherEnabled=true 时允许切到 napcat）
import { NextRequest, NextResponse } from 'next/server'
import { validateAuth } from '@/lib/auth'
import { getChannelManager } from '@/lib/channel/manager'

export async function GET() {
  if (!(await validateAuth())) {
    return NextResponse.json({ success: false, message: 'Unauthorized' }, { status: 401 })
  }
  const manager = getChannelManager()
  manager.ensureStarted()
  return NextResponse.json({ success: true, data: manager.getState() })
}

export async function POST(request: NextRequest) {
  if (!(await validateAuth())) {
    return NextResponse.json({ success: false, message: 'Unauthorized' }, { status: 401 })
  }

  try {
    const body = (await request.json()) as { channel?: unknown }
    if (body.channel !== 'qqbot' && body.channel !== 'napcat') {
      return NextResponse.json({ success: false, message: 'Invalid channel' }, { status: 400 })
    }

    const manager = getChannelManager()
    manager.ensureStarted()
    const result = await manager.switchChannel(body.channel)
    if (!result.success) {
      return NextResponse.json({ success: false, message: result.message }, { status: 403 })
    }
    return NextResponse.json({ success: true, data: manager.getState() })
  } catch {
    return NextResponse.json({ success: false, message: 'Invalid request' }, { status: 400 })
  }
}
