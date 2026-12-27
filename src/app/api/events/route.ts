// src/app/api/events/route.ts
import { NextRequest } from 'next/server'
import { napcatWS } from '@/lib/napcat-ws'
import { logger } from '@/lib/logger'
import { parseEventSubscription } from '@/lib/events/subscription'

const EVENT_HEARTBEAT_INTERVAL_MS = 15_000

export async function GET(request: NextRequest) {
  const encoder = new TextEncoder()
  const subscription = parseEventSubscription(request.nextUrl.searchParams)

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false
      let removeEvent = () => {}
      let removeLog = () => {}
      let removeStatus = () => {}
      let heartbeat: ReturnType<typeof setInterval> | null = null

      function stop() {
        if (closed) return
        closed = true
        removeEvent()
        removeLog()
        removeStatus()
        if (heartbeat) clearInterval(heartbeat)
        request.signal.removeEventListener('abort', handleAbort)
        try {
          controller.close()
        } catch {
          // stream 已经关闭
        }
      }

      function handleAbort() {
        stop()
      }

      const send = (payload: unknown) => {
        if (closed) return
        let frame: string
        try {
          frame = `data: ${JSON.stringify(payload)}\n\n`
        } catch {
          // 忽略无法序列化的单条广播，不影响后续事件
          return
        }
        try {
          controller.enqueue(encoder.encode(frame))
        } catch {
          stop()
        }
      }

      request.signal.addEventListener('abort', handleAbort, { once: true })
      if (request.signal.aborted) {
        stop()
        return
      }

      if (subscription.status) {
        send({
          type: 'connection_status',
          data: napcatWS.getConnectionInfo(),
        })
        if (!closed) {
          removeStatus = napcatWS.onStatusChange((newStatus) => {
            send({
              type: 'connection_status',
              data: { ...napcatWS.getConnectionInfo(), status: newStatus },
            })
          })
        }
      }

      if (!closed && subscription.events) {
        removeEvent = napcatWS.onEvent((event) => {
          send({ type: 'event', data: event })
        })
      }

      if (!closed && subscription.logs) {
        removeLog = logger.onLog((entry) => {
          send({ type: 'log', data: entry })
        })
      }

      if (!closed) {
        heartbeat = setInterval(() => {
          if (closed) return
          try {
            controller.enqueue(encoder.encode(': keep-alive\n\n'))
          } catch {
            stop()
          }
        }, EVENT_HEARTBEAT_INTERVAL_MS)
      }
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  })
}
