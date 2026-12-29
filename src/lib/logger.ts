// src/lib/logger.ts
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
} from 'fs'
import { join } from 'path'
import { v4 as uuidv4 } from 'uuid'
import type { LogEntry } from '@/types/napcat'
import { configManager } from './config'

export type LogListener = (entry: LogEntry) => void
export type MessageEventListener = (entry: LogEntry) => void

/** 启动时从日志文件加载的条数 */
const LOAD_ON_STARTUP = 100

/** 尾部逆序读取的固定块大小（64KB） */
export const DEFAULT_LOG_READ_CHUNK_SIZE = 64 * 1024

export interface DryRunOutboundLogParams {
  channel: 'qqbot' | 'napcat'
  scene: 'private' | 'group'
  userId?: string | number
  groupId?: string | number
  targetId?: string
  contentType: 'text' | 'voice'
  text?: string
  transcript?: string
  audioPath?: string
  replyToMessageId?: string
  simulated?: boolean
  dryRun?: boolean
}

export interface ReadRecentJsonlOptions {
  limit?: number
  chunkSize?: number
}

export interface ReadRecentJsonlResult {
  /** 最新日志在前，与文件写入顺序相反 */
  entries: LogEntry[]
  bytesRead: number
  chunksRead: number
  reachedStart: boolean
}

function parseLogLine(line: string): LogEntry | null {
  const withoutCr = line.endsWith('\r') ? line.slice(0, -1) : line
  if (!withoutCr.trim()) return null

  const normalized = withoutCr.charCodeAt(0) === 0xfeff ? withoutCr.slice(1) : withoutCr
  try {
    const parsed = JSON.parse(normalized) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null

    const entry = parsed as LogEntry
    // 跳过心跳和 WS received 日志（与 buffer 逻辑一致）
    if (entry.action === 'heartbeat') return null
    if (entry.type === 'system' && (entry.data as { message?: string })?.message === 'WS received') {
      return null
    }
    return entry
  } catch {
    // 损坏的 JSON 行容错跳过
    return null
  }
}

/**
 * 从 JSONL 文件末尾按固定块逆序读取，凑齐 limit 条有效日志后立即停止。
 * 每次仅读取尾部块，跨块 UTF-8 字符与不完整首行会保留到下一块拼接完整后再解析。
 */
export function readRecentJsonlTail(
  filePath: string,
  options: ReadRecentJsonlOptions = {},
): ReadRecentJsonlResult {
  const requestedLimit = Math.floor(options.limit ?? LOAD_ON_STARTUP)
  const limit = Math.max(0, requestedLimit)
  const requestedChunkSize = Math.floor(options.chunkSize ?? DEFAULT_LOG_READ_CHUNK_SIZE)
  const chunkSize = requestedChunkSize > 0 ? requestedChunkSize : DEFAULT_LOG_READ_CHUNK_SIZE

  const entries: LogEntry[] = []
  let bytesRead = 0
  let chunksRead = 0
  let reachedStart = false

  if (limit === 0) {
    return { entries, bytesRead, chunksRead, reachedStart }
  }

  const fd = openSync(filePath, 'r')
  try {
    const fileSize = fstatSync(fd).size
    let position = fileSize
    let pendingPrefix = Buffer.alloc(0)
    reachedStart = fileSize === 0

    while (position > 0 && entries.length < limit) {
      const readLength = Math.min(chunkSize, position)
      const chunkStart = position - readLength
      const chunk = Buffer.allocUnsafe(readLength)

      let filled = 0
      while (filled < readLength) {
        const bytesReadNow = readSync(fd, chunk, filled, readLength - filled, chunkStart + filled)
        if (bytesReadNow <= 0) break
        filled += bytesReadNow
      }
      if (filled < readLength) break

      position = chunkStart
      bytesRead += filled
      chunksRead += 1

      const reversedChunk = chunk.subarray(0, filled)
      const combined = pendingPrefix.length > 0
        ? Buffer.concat([reversedChunk, pendingPrefix])
        : reversedChunk
      const atFileStart = position === 0
      let completeRegion: Buffer

      if (atFileStart) {
        reachedStart = true
        completeRegion = combined
        pendingPrefix = Buffer.alloc(0)
      } else {
        const firstNewline = combined.indexOf(0x0a)
        if (firstNewline === -1) {
          // 整块仍在同一行内，继续向前读取前一段字节
          pendingPrefix = combined
          continue
        }
        pendingPrefix = combined.subarray(0, firstNewline)
        completeRegion = combined.subarray(firstNewline + 1)
      }

      if (completeRegion.length === 0) continue

      const lines = completeRegion.toString('utf8').split('\n')
      let reachedLimit = false
      for (let i = lines.length - 1; i >= 0; i--) {
        const entry = parseLogLine(lines[i])
        if (!entry) continue
        entries.push(entry)
        if (entries.length >= limit) {
          reachedLimit = true
          break
        }
      }

      if (reachedLimit) break
    }

    return { entries, bytesRead, chunksRead, reachedStart }
  } finally {
    closeSync(fd)
  }
}

class Logger {
  private buffer: LogEntry[] = []
  private listeners: LogListener[] = []
  private messageEventListeners: MessageEventListener[] = []
  private maxEntries: number

  constructor() {
    this.maxEntries = configManager.getConfig().log.maxEntries
    configManager.onUpdate((config, keys) => {
      if (keys.includes('log.maxEntries')) {
        this.maxEntries = config.log.maxEntries
        this.trimBuffer()
      }
    })
    // 启动时加载最近的日志
    this.loadRecentLogs()
  }

  /**
   * 启动时从最近的 JSONL 文件加载最近的日志条目
   */
  private loadRecentLogs(): void {
    try {
      const config = configManager.getConfig()
      const logDir = join(process.cwd(), config.log.logDir)
      if (!existsSync(logDir)) return

      // 获取所有 JSONL 文件，按日期倒序
      const files = readdirSync(logDir)
        .filter(f => f.endsWith('.jsonl'))
        .sort()
        .reverse()

      if (files.length === 0) return

      const targetCount = Math.min(LOAD_ON_STARTUP, Math.max(0, this.maxEntries))
      if (targetCount === 0) return

      const entries: LogEntry[] = []
      let totalBytesRead = 0
      let totalChunksRead = 0
      for (const file of files) {
        const remaining = targetCount - entries.length
        if (remaining <= 0) break
        const filePath = join(logDir, file)
        const result = readRecentJsonlTail(filePath, { limit: remaining })
        entries.push(...result.entries)
        totalBytesRead += result.bytesRead
        totalChunksRead += result.chunksRead
      }

      // 按时间正序放入 buffer
      this.buffer = entries.reverse()
      this.trimBuffer()
      console.log(
        `[Logger] 已从日志文件尾部加载 ${this.buffer.length} 条历史日志（读取 ${totalBytesRead} 字节 / ${totalChunksRead} 块）`,
      )
    } catch (err) {
      console.error('[Logger] 加载历史日志失败:', err)
    }
  }

  private trimBuffer(): void {
    while (this.buffer.length > this.maxEntries) {
      this.buffer.shift()
    }
  }

  private persist(entry: LogEntry): void {
    const config = configManager.getConfig()
    if (!config.log.persistToFile) return

    const logDir = join(process.cwd(), config.log.logDir)
    if (!existsSync(logDir)) mkdirSync(logDir, { recursive: true })

    const date = new Date().toISOString().split('T')[0]
    const filePath = join(logDir, `${date}.jsonl`)
    appendFileSync(filePath, JSON.stringify(entry) + '\n', 'utf-8')
  }

  add(entry: Omit<LogEntry, 'id' | 'timestamp'>): LogEntry {
    const full: LogEntry = {
      id: uuidv4(),
      timestamp: Date.now(),
      ...entry,
    }
    this.buffer.push(full)
    this.trimBuffer()
    this.persist(full)
    for (const listener of this.listeners) {
      listener(full)
    }
    return full
  }

  logRequest(action: string, params: unknown, echo: string): LogEntry {
    return this.add({
      type: 'request',
      direction: 'outgoing',
      action,
      echo,
      data: params,
      status: 'pending',
    })
  }

  logResponse(echo: string, response: unknown, success: boolean): void {
    const entry = this.buffer.find((e) => e.echo === echo && e.type === 'request')
    if (entry) {
      entry.status = success ? 'success' : 'error'
      entry.response = response
    }
    this.add({
      type: 'request',
      direction: 'incoming',
      action: entry?.action,
      echo,
      data: response,
      status: success ? 'success' : 'error',
    })
  }

  logEvent(event: unknown): LogEntry {
    const ev = event as Record<string, unknown>
    const postType = ev.post_type as string
    const metaType = ev.meta_event_type as string

    // Skip heartbeat events from main buffer (too noisy)
    if (postType === 'meta_event' && metaType === 'heartbeat') {
      // Still persist to file for debugging
      const entry: LogEntry = {
        id: uuidv4(),
        timestamp: Date.now(),
        type: 'event',
        direction: 'incoming',
        action: 'heartbeat',
        data: event,
      }
      this.persist(entry)
      return entry
    }

    const full = this.add({
      type: 'event',
      direction: 'incoming',
      action: postType,
      data: event,
    })

    // Notify message event listeners for actual messages
    if (postType === 'message') {
      for (const listener of this.messageEventListeners) {
        listener(full)
      }
    }

    return full
  }

  logOutgoingMessage(params: {
    userId?: string
    groupId?: string
    messageType: string
    content: string
    echo: string
  }): LogEntry {
    const full = this.add({
      type: 'event',
      direction: 'outgoing',
      action: 'message',
      echo: params.echo,
      data: {
        post_type: 'message',
        message_type: params.messageType,
        user_id: params.userId ? Number(params.userId) : undefined,
        group_id: params.groupId ? Number(params.groupId) : undefined,
        raw_message: params.content,
        message: [{ type: 'text', data: { text: params.content } }],
        sender: { user_id: 0, nickname: '我' },
      },
    })
    // Also notify message event listeners
    for (const listener of this.messageEventListeners) {
      listener(full)
    }
    return full
  }

  /**
   * 记录被 dry-run 拦截的出站消息（结构化、可落盘、可经 SSE 实时展示）。
   * 与 logOutgoingMessage 不同：不把 user_id/openid 强转 Number，不伪造真实发送事件。
   */
  logDryRunOutbound(params: DryRunOutboundLogParams): LogEntry {
    return this.add({
      type: 'system',
      direction: 'outgoing',
      action: 'dry_run',
      data: {
        message: 'Outbound dry-run (simulated)',
        event: 'outbound.dry_run',
        ...params,
        simulated: true,
        dryRun: true,
      },
    })
  }

  logSystem(message: string, data?: unknown): LogEntry {
    // Skip noisy WS received/system logs from main buffer
    if (message === 'WS received') {
      const entry: LogEntry = {
        id: uuidv4(),
        timestamp: Date.now(),
        type: 'system',
        data: { message, ...((data as object) || {}) },
      }
      this.persist(entry)
      return entry
    }

    return this.add({
      type: 'system',
      data: { message, ...((data as object) || {}) },
    })
  }

  /**
   * 记录工具调用日志（type='tool'），与 AI 主流程中的工具调用 start/end 对应
   */
  logTool(params: {
    action?: 'tool_call_start' | 'tool_call_end'
    userId: string | number
    tool: string
    args?: Record<string, unknown>
    toolCallId?: string
    success?: boolean
    resultMessage?: string
    duration?: number
  }): LogEntry {
    return this.add({
      type: 'tool',
      action: params.action,
      data: { ...params },
    })
  }

  logAI(params: {
    userId: string | number
    direction: 'request' | 'response'
    data: {
      userMessage: string
      modelResponse?: string
      systemPrompt?: string
      personalPrompt?: string | null
      context?: Array<{ role: string; content: string }>
      toolCall?: { tool: string; args?: Record<string, unknown>; success: boolean; message: string }
      toolCalls?: Array<{ id: string; name: string; arguments: string }>
      usage?: {
        prompt: number
        completion: number
        cachedTokens?: number
        cached_tokens?: number
        cacheHitTokens?: number
        cacheMissTokens?: number
      }
      duration?: number
      error?: string
    }
  }): LogEntry {
    return this.add({
      type: 'ai',
      action: params.direction === 'request' ? 'ai_request' : 'ai_response',
      data: {
        userId: params.userId,
        ...params.data,
      },
    })
  }

  getLogs(filters?: {
    type?: LogEntry['type']
    action?: string
    limit?: number
    offset?: number
  }): LogEntry[] {
    let logs = [...this.buffer].reverse()
    if (filters?.type) logs = logs.filter((l) => l.type === filters.type)
    if (filters?.action) logs = logs.filter((l) => l.action?.includes(filters.action!))
    const offset = filters?.offset || 0
    const limit = filters?.limit || 100
    return logs.slice(offset, offset + limit)
  }

  onLog(listener: LogListener): () => void {
    this.listeners.push(listener)
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener)
    }
  }

  onMessageEvent(listener: MessageEventListener): () => void {
    this.messageEventListeners.push(listener)
    return () => {
      this.messageEventListeners = this.messageEventListeners.filter((l) => l !== listener)
    }
  }

  getTotal(): number {
    return this.buffer.length
  }
}

const globalForLogger = globalThis as unknown as { __logger?: Logger }

export function getLogger(): Logger {
  if (!globalForLogger.__logger) {
    globalForLogger.__logger = new Logger()
  }
  return globalForLogger.__logger
}

export const logger = getLogger()
