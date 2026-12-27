import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const mocks = vi.hoisted(() => ({
  getConnectionInfo: vi.fn(),
  onEvent: vi.fn(),
  onStatusChange: vi.fn(),
  onLog: vi.fn(),
  removeEvent: vi.fn(),
  removeStatus: vi.fn(),
  removeLog: vi.fn(),
}))

vi.mock('@/lib/napcat-ws', () => ({
  napcatWS: {
    getConnectionInfo: mocks.getConnectionInfo,
    onEvent: mocks.onEvent,
    onStatusChange: mocks.onStatusChange,
  },
}))

vi.mock('@/lib/logger', () => ({
  logger: {
    onLog: mocks.onLog,
  },
}))

import { GET } from '../route'

type EventCallback = (value: never) => void

let eventCallback: EventCallback | null
let statusCallback: EventCallback | null
let logCallback: EventCallback | null

function decode(chunk: Uint8Array): string {
  return new TextDecoder().decode(chunk)
}

async function readFrame(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const { value } = await reader.read()
  if (!value) throw new Error('SSE stream closed before next frame')
  return decode(value)
}

describe('GET /api/events subscription filtering', () => {
  const abortControllers: AbortController[] = []
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = []

  beforeEach(() => {
    vi.clearAllMocks()
    eventCallback = null
    statusCallback = null
    logCallback = null
    mocks.getConnectionInfo.mockReturnValue({
      status: 'connected',
      connectedAt: 123,
      reconnectCount: 0,
    })
    mocks.onEvent.mockImplementation((cb: EventCallback) => {
      eventCallback = cb
      return mocks.removeEvent
    })
    mocks.onStatusChange.mockImplementation((cb: EventCallback) => {
      statusCallback = cb
      return mocks.removeStatus
    })
    mocks.onLog.mockImplementation((cb: EventCallback) => {
      logCallback = cb
      return mocks.removeLog
    })
  })

  afterEach(async () => {
    for (const controller of abortControllers.splice(0)) controller.abort()
    for (const reader of readers.splice(0)) {
      await reader.cancel().catch(() => {
        // already closed by abort
      })
    }
  })

  it('topics=logs 只订阅日志，不发送初始连接状态或注册状态/事件监听', async () => {
    const controller = new AbortController()
    abortControllers.push(controller)
    const request = new NextRequest('http://localhost:8090/api/events?topics=logs', {
      signal: controller.signal,
    })

    const response = await GET(request)
    const reader = response.body!.getReader()
    readers.push(reader)

    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(mocks.onLog).toHaveBeenCalledTimes(1)
    expect(mocks.onEvent).not.toHaveBeenCalled()
    expect(mocks.onStatusChange).not.toHaveBeenCalled()
    expect(mocks.getConnectionInfo).not.toHaveBeenCalled()

    logCallback?.({ id: 'log-1', type: 'system' } as never)
    const frame = await readFrame(reader)
    const payload = JSON.parse(frame.replace(/^data: /, '').trim())

    expect(payload).toEqual({
      type: 'log',
      data: { id: 'log-1', type: 'system' },
    })

    controller.abort()
    expect(mocks.removeLog).toHaveBeenCalledTimes(1)
    expect(mocks.removeEvent).not.toHaveBeenCalled()
    expect(mocks.removeStatus).not.toHaveBeenCalled()
  })

  it('channel=status 只发送连接状态并随状态变化推送', async () => {
    const controller = new AbortController()
    abortControllers.push(controller)
    const request = new NextRequest('http://localhost:8090/api/events?channel=status', {
      signal: controller.signal,
    })

    const response = await GET(request)
    const reader = response.body!.getReader()
    readers.push(reader)

    expect(mocks.onStatusChange).toHaveBeenCalledTimes(1)
    expect(mocks.onLog).not.toHaveBeenCalled()
    expect(mocks.onEvent).not.toHaveBeenCalled()

    const initialFrame = await readFrame(reader)
    const initialPayload = JSON.parse(initialFrame.replace(/^data: /, '').trim())
    expect(initialPayload).toEqual({
      type: 'connection_status',
      data: { status: 'connected', connectedAt: 123, reconnectCount: 0 },
    })

    statusCallback?.('disconnected' as never)
    const nextFrame = await readFrame(reader)
    const nextPayload = JSON.parse(nextFrame.replace(/^data: /, '').trim())
    expect(nextPayload).toEqual({
      type: 'connection_status',
      data: {
        ...mocks.getConnectionInfo(),
        status: 'disconnected',
      },
    })

    controller.abort()
    expect(mocks.removeStatus).toHaveBeenCalledTimes(1)
    expect(mocks.removeLog).not.toHaveBeenCalled()
  })

  it('不带过滤参数时保持全量广播兼容', async () => {
    const controller = new AbortController()
    abortControllers.push(controller)
    const request = new NextRequest('http://localhost:8090/api/events', {
      signal: controller.signal,
    })

    const response = await GET(request)
    const reader = response.body!.getReader()
    readers.push(reader)

    expect(mocks.onStatusChange).toHaveBeenCalledTimes(1)
    expect(mocks.onEvent).toHaveBeenCalledTimes(1)
    expect(mocks.onLog).toHaveBeenCalledTimes(1)

    const initialPayload = JSON.parse((await readFrame(reader)).replace(/^data: /, '').trim())
    expect(initialPayload.type).toBe('connection_status')

    eventCallback?.({ post_type: 'message' } as never)
    const eventPayload = JSON.parse((await readFrame(reader)).replace(/^data: /, '').trim())
    expect(eventPayload).toEqual({
      type: 'event',
      data: { post_type: 'message' },
    })

    logCallback?.({ id: 'legacy-log' } as never)
    const logPayload = JSON.parse((await readFrame(reader)).replace(/^data: /, '').trim())
    expect(logPayload).toEqual({
      type: 'log',
      data: { id: 'legacy-log' },
    })

    controller.abort()
    expect(mocks.removeEvent).toHaveBeenCalledTimes(1)
    expect(mocks.removeLog).toHaveBeenCalledTimes(1)
    expect(mocks.removeStatus).toHaveBeenCalledTimes(1)
  })
})
