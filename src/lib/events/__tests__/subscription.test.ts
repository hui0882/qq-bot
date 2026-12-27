import { describe, expect, it } from 'vitest'
import {
  buildEventsStreamUrl,
  parseEventSubscription,
  shouldOpenDashboardEventStream,
  shouldReloadOnConnectionChange,
} from '../subscription'

describe('parseEventSubscription', () => {
  it('不带参数时保持全量广播向后兼容', () => {
    expect(parseEventSubscription(new URLSearchParams())).toEqual({
      status: true,
      events: true,
      logs: true,
      filtered: false,
    })
  })

  it('topics=logs 只订阅日志，停止广播连接状态与普通事件', () => {
    expect(parseEventSubscription(new URLSearchParams('topics=logs'))).toEqual({
      status: false,
      events: false,
      logs: true,
      filtered: true,
    })
  })

  it('channel=status 只订阅 NapCat 连接状态', () => {
    expect(parseEventSubscription(new URLSearchParams('channel=status'))).toEqual({
      status: true,
      events: false,
      logs: false,
      filtered: true,
    })
  })

  it('支持逗号分隔多主题并忽略非法主题', () => {
    expect(parseEventSubscription(new URLSearchParams('topics=logs,events,unknown'))).toEqual({
      status: false,
      events: true,
      logs: true,
      filtered: true,
    })
  })

  it('显式传入无效过滤值时不会意外回退为全量广播', () => {
    expect(parseEventSubscription(new URLSearchParams('topics=heartbeat'))).toEqual({
      status: false,
      events: false,
      logs: false,
      filtered: true,
    })
  })
})

describe('buildEventsStreamUrl', () => {
  it('无参数保持旧地址', () => {
    expect(buildEventsStreamUrl()).toBe('/api/events')
  })

  it('为日志页与 NapCat 状态页生成最小订阅地址', () => {
    expect(buildEventsStreamUrl({ topics: ['logs'] })).toBe('/api/events?topics=logs')
    expect(buildEventsStreamUrl({ channel: 'status' })).toBe('/api/events?channel=status')
  })

  it('多主题自动去重', () => {
    expect(buildEventsStreamUrl({ topics: ['logs', 'events', 'logs'] })).toBe(
      '/api/events?topics=logs%2Cevents',
    )
  })
})

describe('客户端订阅策略', () => {
  it('只有 active === napcat 时 dashboard 才建立 SSE', () => {
    expect(shouldOpenDashboardEventStream('napcat')).toBe(true)
    expect(shouldOpenDashboardEventStream('qqbot')).toBe(false)
    expect(shouldOpenDashboardEventStream(null)).toBe(false)
  })

  it('首次 connection_status 不触发第二次 loadData', () => {
    expect(shouldReloadOnConnectionChange(null, 'connected')).toBe(false)
    expect(shouldReloadOnConnectionChange('connected', 'connected')).toBe(false)
  })

  it('仅连接或重连成功时触发重新加载', () => {
    expect(shouldReloadOnConnectionChange('connecting', 'connected')).toBe(true)
    expect(shouldReloadOnConnectionChange('disconnected', 'connected')).toBe(true)
    expect(shouldReloadOnConnectionChange('error', 'connected')).toBe(true)
    expect(shouldReloadOnConnectionChange('connected', 'disconnected')).toBe(false)
  })
})
