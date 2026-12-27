// src/lib/events/subscription.ts

export const EVENT_TOPICS = ['status', 'events', 'logs'] as const
export type EventTopic = (typeof EVENT_TOPICS)[number]

export interface EventSubscription {
  status: boolean
  events: boolean
  logs: boolean
  /** 是否显式携带了订阅过滤参数；false 表示全量向后兼容模式 */
  filtered: boolean
}

export interface EventStreamUrlOptions {
  channel?: 'status'
  topics?: readonly EventTopic[]
}

const ALL_SUBSCRIPTION: EventSubscription = {
  status: true,
  events: true,
  logs: true,
  filtered: false,
}

function normalizeTopic(value: string): EventTopic | null {
  const normalized = value.trim().toLowerCase()
  if (normalized === 'status' || normalized === 'events' || normalized === 'logs') {
    return normalized
  }
  return null
}

/** 解析 `/api/events` 的 channel/topics 过滤参数；无参数时保持全量广播兼容。 */
export function parseEventSubscription(
  params: Pick<URLSearchParams, 'get'>,
): EventSubscription {
  const topicsParam = params.get('topics')
  const channelParam = params.get('channel')

  if (topicsParam === null && channelParam === null) {
    return ALL_SUBSCRIPTION
  }

  const selected = new Set<EventTopic>()

  if (topicsParam !== null) {
    for (const rawTopic of topicsParam.split(',')) {
      const topic = normalizeTopic(rawTopic)
      if (topic) selected.add(topic)
    }
  }

  if (channelParam !== null) {
    const channel = channelParam.trim().toLowerCase()
    if (channel === 'status' || channel === 'events' || channel === 'logs') {
      selected.add(channel)
    }
  }

  return {
    status: selected.has('status'),
    events: selected.has('events'),
    logs: selected.has('logs'),
    filtered: true,
  }
}

/** 构造客户端 SSE 地址；未传过滤条件时返回兼容旧行为的 `/api/events`。 */
export function buildEventsStreamUrl(options: EventStreamUrlOptions = {}): string {
  const params = new URLSearchParams()
  if (options.channel) params.set('channel', options.channel)

  if (options.topics && options.topics.length > 0) {
    const uniqueTopics = Array.from(new Set(options.topics))
    params.set('topics', uniqueTopics.join(','))
  }

  const query = params.toString()
  return query ? `/api/events?${query}` : '/api/events'
}

/** qqbot 页面无需实时状态流；仅 NapCat 通道激活时才订阅连接状态。 */
export function shouldOpenDashboardEventStream(activeChannel: string | null | undefined): boolean {
  return activeChannel === 'napcat'
}

/**
 * 仅在连接状态发生非重复迁移到 connected 时重新拉取 NapCat 数据。
 * 首次 connection_status 的 previousStatus 为 null，由初始 loadData 负责，避免重复请求。
 */
export function shouldReloadOnConnectionChange(
  previousStatus: string | null | undefined,
  nextStatus: string | null | undefined,
): boolean {
  return (
    nextStatus === 'connected' &&
    previousStatus !== null &&
    previousStatus !== undefined &&
    previousStatus !== 'connected'
  )
}
