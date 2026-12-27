// src/components/log-viewer.tsx
'use client'

import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Switch, toast } from '@heroui/react'
import {
  ArrowDownLeft,
  ArrowUpRight,
  Bot,
  ChevronDown,
  ChevronRight,
  Clock3,
  Eraser,
  Inbox,
  MessageSquare,
  RefreshCw,
  User,
  Wrench,
  XCircle,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import {
  filterLogEntries,
  formatLogClock,
  formatLogData,
  getLogLevelMeta,
  type LogType,
} from '@/lib/ui/logs'
import { buildEventsStreamUrl } from '@/lib/events/subscription'

/** 用户手动滚动离开顶部多少 px 后暂停自动跟随 */
const SCROLL_PAUSE_THRESHOLD = 20

interface LogEntry {
  id: string
  timestamp: number
  type: 'request' | 'event' | 'system' | 'ai' | 'tool'
  direction?: 'outgoing' | 'incoming'
  action?: string
  echo?: string
  data: unknown
  status?: 'pending' | 'success' | 'error'
  response?: unknown
}

interface LogViewerProps {
  filter?: LogType
  search?: string
}

const STATUS_STYLE: Record<string, { label: string; className: string; dot: string }> = {
  pending: { label: '等待中', className: 'text-warning', dot: 'bg-warning' },
  success: { label: '成功', className: 'text-success', dot: 'bg-success' },
  error: { label: '失败', className: 'text-danger', dot: 'bg-danger' },
}

function previewLogData(data: unknown): string {
  if (data === null || data === undefined) return '-'
  if (typeof data === 'string') return data.slice(0, 120)
  try {
    return JSON.stringify(data).slice(0, 120)
  } catch {
    return String(data).slice(0, 120)
  }
}

export function LogViewer({ filter, search = '' }: LogViewerProps) {
  const [logs, setLogs] = useState<LogEntry[]>([])
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [contextExpanded, setContextExpanded] = useState<Set<string>>(new Set())
  const [autoScroll, setAutoScroll] = useState(true)
  const [loading, setLoading] = useState(true)
  const containerRef = useRef<HTMLDivElement>(null)
  // 用户手动滚动离开顶部后置为 true，暂停自动跟随；回到顶部后恢复
  const pausedByScrollRef = useRef(false)
  // 「清空视图」时间截点：只忽略截点之前产生的实时日志
  const clearedCutoffRef = useRef(0)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLogs([])
    setExpandedId(null)
    clearedCutoffRef.current = 0

    const url = filter ? `/api/logs?type=${filter}&limit=200` : '/api/logs?limit=200'
    fetch(url)
      .then((r) => r.json())
      .then((data) => {
        if (!cancelled && data?.data) setLogs(data.data as LogEntry[])
      })
      .catch(() => { /* ignore */ })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    const eventSource = new EventSource(buildEventsStreamUrl({ topics: ['logs'] }))
    eventSource.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data)
        if (msg.type === 'log') {
          const entry = msg.data as LogEntry
          if (entry.timestamp < clearedCutoffRef.current) return
          if (!filter || entry.type === filter) {
            // 最新日志插入数组头部，与初始倒序（最新在前）保持一致
            setLogs((prev) => [entry, ...prev].slice(0, 500))
          }
        }
      } catch {
        // ignore
      }
    }

    return () => {
      cancelled = true
      eventSource.close()
    }
  }, [filter])

  // 自动跟随顶部：新日志从顶部进入，跟随时滚到顶部（scrollTop = 0）
  useEffect(() => {
    if (autoScroll && !pausedByScrollRef.current && containerRef.current) {
      containerRef.current.scrollTop = 0
    }
  }, [logs, autoScroll])

  const handleScroll = () => {
    const el = containerRef.current
    if (!el) return
    if (el.scrollTop > SCROLL_PAUSE_THRESHOLD) {
      pausedByScrollRef.current = true
    } else if (pausedByScrollRef.current) {
      pausedByScrollRef.current = false
    }
  }

  const visibleLogs = useMemo(
    () => filterLogEntries(logs, { search }),
    [logs, search],
  )

  const handleClear = () => {
    clearedCutoffRef.current = Date.now()
    setLogs([])
    setExpandedId(null)
    toast.info('已清空当前日志视图', { description: '后续实时日志仍会继续显示' })
  }

  return (
    <div className="overflow-hidden rounded-[1.75rem] border border-border/60 bg-surface shadow-surface">
      {/* 工具栏 */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/50 px-4 py-3 sm:px-5">
        <div className="flex items-center gap-2.5 text-sm">
          <span className="font-medium text-foreground">
            {visibleLogs.length} 条日志
          </span>
          {search.trim() && (
            <span className="text-xs text-muted">（当前筛选自 {logs.length} 条）</span>
          )}
          {loading && <RefreshCw className="size-3.5 animate-spin text-muted" />}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Switch
            size="sm"
            isSelected={autoScroll}
            onChange={(isSelected) => {
              setAutoScroll(isSelected)
              // 用户重新开启自动滚动时，清除因手动滚动产生的暂停标记
              if (isSelected) pausedByScrollRef.current = false
            }}
          >
            <Switch.Content>
              <Switch.Control>
                <Switch.Thumb />
              </Switch.Control>
              <span className="text-xs font-medium text-muted">自动滚动</span>
            </Switch.Content>
          </Switch>

          <Button
            size="sm"
            variant="tertiary"
            onPress={handleClear}
            isDisabled={logs.length === 0}
          >
            <Eraser className="size-3.5" />
            清空视图
          </Button>
        </div>
      </div>

      {/* 日志表格 */}
      <div
        ref={containerRef}
        onScroll={handleScroll}
        className="h-[560px] overflow-auto"
      >
        <table className="w-full min-w-[860px] border-collapse text-sm">
          <thead className="sticky top-0 z-10 bg-surface-secondary/95 text-left text-[11px] uppercase tracking-wider text-muted backdrop-blur">
            <tr>
              <th className="w-24 px-4 py-2.5 font-medium">时间</th>
              <th className="w-20 px-3 py-2.5 font-medium">级别</th>
              <th className="w-44 px-3 py-2.5 font-medium">Action</th>
              <th className="w-20 px-3 py-2.5 font-medium">方向</th>
              <th className="w-24 px-3 py-2.5 font-medium">状态</th>
              <th className="px-3 py-2.5 font-medium">数据</th>
            </tr>
          </thead>
          <tbody>
            {visibleLogs.map((log) => {
              const meta = getLogLevelMeta(log.type)
              const status = log.status ? STATUS_STYLE[log.status] : undefined
              const isExpanded = expandedId === log.id
              return (
                <React.Fragment key={log.id}>
                  <tr
                    onClick={() => setExpandedId(isExpanded ? null : log.id)}
                    className={cn(
                      'cursor-pointer border-b border-border/40 align-top transition-colors',
                      isExpanded ? 'bg-accent-soft/40' : 'hover:bg-default/40',
                    )}
                  >
                    <td className="whitespace-nowrap px-4 py-2.5 font-mono text-xs text-muted">
                      {formatLogClock(log.timestamp)}
                    </td>
                    <td className="px-3 py-2.5">
                      <span className={cn('inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium', meta.badgeClass)}>
                        {meta.label}
                      </span>
                    </td>
                    <td className="px-3 py-2.5 font-mono text-xs text-foreground">
                      <span className="inline-flex items-center gap-1">
                        {isExpanded ? <ChevronDown className="size-3 text-muted" /> : <ChevronRight className="size-3 text-muted" />}
                        {log.action || '-'}
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-xs text-muted">
                      {log.direction === 'outgoing' ? (
                        <span className="inline-flex items-center gap-1 text-accent">
                          <ArrowUpRight className="size-3.5" />发送
                        </span>
                      ) : log.direction === 'incoming' ? (
                        <span className="inline-flex items-center gap-1 text-success">
                          <ArrowDownLeft className="size-3.5" />接收
                        </span>
                      ) : (
                        '-'
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-xs">
                      {status ? (
                        <span className={cn('inline-flex items-center gap-1.5 font-medium', status.className)}>
                          <span className={cn('size-1.5 rounded-full', status.dot)} />
                          {status.label}
                        </span>
                      ) : (
                        <span className="text-muted">-</span>
                      )}
                    </td>
                    <td className="max-w-md truncate px-3 py-2.5 font-mono text-xs text-muted">
                      {previewLogData(log.data)}
                    </td>
                  </tr>

                  {isExpanded && (
                    <tr>
                      <td colSpan={6} className="border-b border-border/40 bg-surface-secondary/40 px-4 py-4">
                        {log.type === 'ai' && log.action === 'ai_response' ? (
                          <AIDetailView
                            log={log}
                            contextExpanded={contextExpanded}
                            setContextExpanded={setContextExpanded}
                          />
                        ) : (
                          <div className="space-y-3">
                            <div>
                              <p className="mb-1.5 text-xs font-medium text-muted">数据</p>
                              <pre className="log-detail-pre">{formatLogData(log.data) || '-'}</pre>
                            </div>
                            {log.response != null && (
                              <div>
                                <p className="mb-1.5 text-xs font-medium text-muted">响应</p>
                                <pre className="log-detail-pre">{formatLogData(log.response)}</pre>
                              </div>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              )
            })}

            {!loading && visibleLogs.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-16 text-center">
                  <div className="mx-auto flex max-w-xs flex-col items-center gap-2 text-muted">
                    <span className="inline-flex size-11 items-center justify-center rounded-2xl bg-default/60">
                      <Inbox className="size-5" />
                    </span>
                    <p className="text-sm font-medium text-foreground">
                      {search.trim() ? '没有匹配当前搜索的日志' : '暂无日志'}
                    </p>
                    <p className="text-xs">
                      {search.trim() ? '试试更换关键字或切换日志级别' : '新的实时日志会通过 /api/events 自动出现'}
                    </p>
                  </div>
                </td>
              </tr>
            )}

            {loading && visibleLogs.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-16 text-center text-sm text-muted">
                  正在加载日志...
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// ============ AI 日志详情视图（保留既有全部字段展示） ============

function AIDetailView({
  log,
  contextExpanded,
  setContextExpanded,
}: {
  log: LogEntry
  contextExpanded: Set<string>
  setContextExpanded: React.Dispatch<React.SetStateAction<Set<string>>>
}) {
  const data = (log.data || {}) as Record<string, unknown>
  const systemPrompt = data.systemPrompt as string | undefined
  const personalPrompt = data.personalPrompt as string | null | undefined
  const context = data.context as Array<{ role: string; content: string }> | undefined
  const toolCall = data.toolCall as { tool: string; args?: Record<string, unknown>; success: boolean; message: string } | undefined
  const userMessage = data.userMessage as string | undefined
  const modelResponse = data.modelResponse as string | undefined
  const usage = data.usage as { prompt: number; completion: number } | undefined
  const duration = data.duration as number | undefined
  const error = data.error as string | undefined

  const isContextOpen = contextExpanded.has(log.id)
  const toggleContext = () => {
    setContextExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(log.id)) next.delete(log.id)
      else next.add(log.id)
      return next
    })
  }

  return (
    <div className="space-y-3 text-xs">
      {systemPrompt && (
        <div>
          <div className="mb-1 flex items-center gap-1.5 font-medium text-muted">
            <Wrench className="size-3.5" /> 系统提示词（全局）
          </div>
          <div className="soft-panel whitespace-pre-wrap rounded-xl p-2.5 text-foreground">{systemPrompt}</div>
        </div>
      )}

      {personalPrompt && (
        <div>
          <div className="mb-1 flex items-center gap-1.5 font-medium text-muted">
            <User className="size-3.5" /> 个人提示词
          </div>
          <div className="whitespace-pre-wrap rounded-xl border border-accent/20 bg-accent-soft/50 p-2.5 text-foreground">{personalPrompt}</div>
        </div>
      )}

      {toolCall && (
        <div>
          <div className="mb-1 flex items-center gap-1.5 font-medium text-muted">
            <Wrench className="size-3.5" /> 工具调用
          </div>
          <div className={cn(
            'rounded-xl border p-2.5',
            toolCall.success
              ? 'border-success/30 bg-success-soft/50'
              : 'border-danger/30 bg-danger-soft/50',
          )}>
            <div className="mb-1 flex items-center gap-2">
              <span className="rounded-md bg-default/70 px-1.5 py-0.5 font-mono text-[11px] text-foreground">{toolCall.tool}</span>
              <span className={toolCall.success ? 'font-medium text-success' : 'font-medium text-danger'}>
                {toolCall.success ? '调用成功' : '调用失败'}
              </span>
            </div>
            {toolCall.args && Object.keys(toolCall.args).length > 0 && (
              <div className="mt-1 text-muted">
                <span className="font-medium">参数：</span>
                <span className="font-mono">{JSON.stringify(toolCall.args)}</span>
              </div>
            )}
            <div className="mt-1 whitespace-pre-wrap text-foreground">{toolCall.message}</div>
          </div>
        </div>
      )}

      {context && context.length > 0 && (
        <div>
          <button
            type="button"
            onClick={toggleContext}
            className="flex items-center gap-1.5 font-medium text-muted transition-colors hover:text-foreground"
          >
            {isContextOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            <MessageSquare className="size-3.5" /> 上下文（{context.length} 条）
          </button>
          {isContextOpen && (
            <div className="soft-panel mt-1.5 max-h-48 space-y-1.5 overflow-y-auto rounded-xl p-2.5">
              {context.map((msg, i) => (
                <div key={i} className="flex gap-2">
                  <span className="mt-0.5 shrink-0 text-muted">
                    {msg.role === 'user' ? <User className="size-3.5" /> : <Bot className="size-3.5" />}
                  </span>
                  <span className="whitespace-pre-wrap text-foreground">{msg.content}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {userMessage && (
        <div>
          <div className="mb-1 flex items-center gap-1.5 font-medium text-muted">
            <User className="size-3.5" /> 用户消息
          </div>
          <div className="soft-panel whitespace-pre-wrap rounded-xl p-2.5 text-foreground">{userMessage}</div>
        </div>
      )}

      {modelResponse && (
        <div>
          <div className="mb-1 flex items-center gap-1.5 font-medium text-muted">
            <Bot className="size-3.5" /> 模型回复
          </div>
          <div className="whitespace-pre-wrap rounded-xl border border-success/25 bg-success-soft/45 p-2.5 text-foreground">{modelResponse}</div>
        </div>
      )}

      {error && (
        <div>
          <div className="mb-1 flex items-center gap-1.5 font-medium text-danger">
            <XCircle className="size-3.5" /> 错误
          </div>
          <div className="whitespace-pre-wrap rounded-xl border border-danger/30 bg-danger-soft/50 p-2.5 text-danger">{error}</div>
        </div>
      )}

      <div className="flex flex-wrap gap-4 text-muted">
        {usage && <span>Token: {usage.prompt} + {usage.completion} = {usage.prompt + usage.completion}</span>}
        {duration != null && (
          <span className="inline-flex items-center gap-1">
            <Clock3 className="size-3.5" /> 耗时: {duration}ms
          </span>
        )}
      </div>
    </div>
  )
}
