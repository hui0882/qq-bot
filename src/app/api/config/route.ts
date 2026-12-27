// src/app/api/config/route.ts
import { NextRequest, NextResponse } from 'next/server'
import { configManager, isMaskedSecretValue } from '@/lib/config'
import { validateAuth } from '@/lib/auth'

export async function GET() {
  if (!(await validateAuth())) {
    return NextResponse.json({ success: false, message: 'Unauthorized' }, { status: 401 })
  }
  // 设置页仅管理员鉴权后可见；按老大拍板直接返回真实配置，由前端默认隐藏 + 小眼睛切换查看
  return NextResponse.json({ success: true, data: configManager.getConfig() })
}

export async function POST(request: NextRequest) {
  if (!(await validateAuth())) {
    return NextResponse.json({ success: false, message: 'Unauthorized' }, { status: 401 })
  }

  try {
    const body = (await request.json()) as Record<string, unknown>

    // Build safe partial config, filtering out masked tokens
    const safePartial: Record<string, unknown> = {}
    const currentConfig = configManager.getConfig()

    // 通道配置：switcherEnabled 只允许在配置文件中修改，Web 端不可改
    if (body.channel) {
      const channel = body.channel as Record<string, unknown>
      if (channel.active !== 'qqbot' && channel.active !== 'napcat') {
        return NextResponse.json({ success: false, message: 'Invalid channel' }, { status: 400 })
      }
      if (channel.active === 'napcat' && currentConfig.channel?.switcherEnabled !== true) {
        return NextResponse.json(
          { success: false, message: 'NapCat channel is disabled (set channel.switcherEnabled=true in config file)' },
          { status: 403 },
        )
      }
      safePartial.channel = { active: channel.active }
    }

    if (body.qqbot) {
      const qqbot = body.qqbot as Record<string, unknown>
      const qqbotClean: Record<string, unknown> = { ...qqbot }
      // clientSecret 为意外掩码占位符或未提供时不覆盖已有值；空字符串允许清空，明文正常更新
      if (qqbot.clientSecret === undefined || isMaskedSecretValue(qqbot.clientSecret)) {
        delete qqbotClean.clientSecret
      }
      safePartial.qqbot = qqbotClean
    }

    if (body.ws) {
      const ws = body.ws as Record<string, unknown>
      const wsClean: Record<string, unknown> = { ...ws }
      // Only include token if it's provided and not masked
      if (ws.token === undefined || isMaskedSecretValue(ws.token)) {
        delete wsClean.token
      }
      safePartial.ws = wsClean
    }

    if (body.tts) {
      const tts = body.tts as Record<string, unknown>
      const ttsClean: Record<string, unknown> = { ...tts }
      if (tts.apiKey === undefined || isMaskedSecretValue(tts.apiKey)) {
        delete ttsClean.apiKey
      }
      safePartial.tts = ttsClean
    }

    if (body.voiceReply) {
      safePartial.voiceReply = body.voiceReply
    }

    if (body.friendRequest) {
      safePartial.friendRequest = body.friendRequest
    }

    if (body.auth) {
      const auth = body.auth as Record<string, unknown>
      // Only include auth if token is not masked
      if (auth.token && !isMaskedSecretValue(auth.token)) {
        safePartial.auth = auth
      }
    }

    if (body.log) {
      safePartial.log = body.log
    }

    if (body.commands) {
      safePartial.commands = body.commands
    }

    if (body.ai) {
      const ai = body.ai as Record<string, unknown>
      const aiClean: Record<string, unknown> = { ...ai }
      // Only include apiKey if it's provided and not masked
      if (ai.apiKey === undefined || isMaskedSecretValue(ai.apiKey)) {
        delete aiClean.apiKey
      }
      safePartial.ai = aiClean
    }

    // Validate WS URL
    const wsData = safePartial.ws as Record<string, unknown> | undefined
    if (wsData?.url && typeof wsData.url === 'string' && !wsData.url.startsWith('ws://') && !wsData.url.startsWith('wss://')) {
      return NextResponse.json({ success: false, message: 'Invalid WebSocket URL' }, { status: 400 })
    }

    // Validate token not empty
    const authData = safePartial.auth as Record<string, unknown> | undefined
    if (authData?.token !== undefined && typeof authData.token === 'string' && authData.token.trim() === '') {
      return NextResponse.json({ success: false, message: 'Token cannot be empty' }, { status: 400 })
    }

    configManager.updateConfig(safePartial as Parameters<typeof configManager.updateConfig>[0])
    return NextResponse.json({ success: true, message: 'Config updated, hot-reload triggered' })
  } catch {
    return NextResponse.json({ success: false, message: 'Invalid request' }, { status: 400 })
  }
}
