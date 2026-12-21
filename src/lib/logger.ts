// src/lib/logger.ts
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { v4 as uuidv4 } from 'uuid'
import type { LogEntry } from '@/types/napcat'
import { configManager } from './config'

export type LogListener = (entry: LogEntry) => void
export type MessageEventListener = (entry: LogEntry) => void

/** 启动时从日志文件加载的条数 */
const LOAD_ON_STARTUP = 100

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

      const entries: LogEntry[] = []
      for (const file of files) {
        if (entries.length >= LOAD_ON_STARTUP) break
        const filePath = join(logDir, file)
        const content = readFileSync(filePath, 'utf-8')
        const lines = content.trim().split('\n').filter(l => l.length > 0)

        // 从文件末尾向前读取
        for (let i = lines.length - 1; i >= 0 && entries.length < LOAD_ON_STARTUP; i--) {
          try {
            const entry = JSON.parse(lines[i]) as LogEntry
            // 跳过心跳和 WS received 日志（与 buffer 逻辑一致）
            if (entry.action === 'heartbeat') continue
            if (entry.type === 'system' && (entry.data as { message?: string })?.message === 'WS received') continue
            entries.push(entry)
          } catch {
            // 跳过解析失败的行
          }
        }
      }

      // 按时间正序放入 buffer
      this.buffer = entries.reverse()
      console.log(`[Logger] 已从日志文件加载 ${this.buffer.length} 条历史日志`)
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
      usage?: { prompt: number; completion: number }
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
