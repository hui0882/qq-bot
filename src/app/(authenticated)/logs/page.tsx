// src/app/(authenticated)/logs/page.tsx
'use client'

import { useState } from 'react'
import { Button, Input } from '@heroui/react'
import { Download, Search, X } from 'lucide-react'
import { LogViewer } from '@/components/log-viewer'
import { LogExporter } from '@/components/log-exporter'
import { cn } from '@/lib/utils'
import { LOG_LEVEL_META, LOG_LEVEL_ORDER, type LogType } from '@/lib/ui/logs'

type LogFilter = LogType | undefined

const ALL_FILTER_ACTIVE = 'bg-foreground text-background shadow-sm'

const FILTER_OPTIONS: { value: LogFilter; label: string; activeClass: string }[] = [
  { value: undefined, label: '全部', activeClass: ALL_FILTER_ACTIVE },
  ...LOG_LEVEL_ORDER.map((type) => ({
    value: type as LogFilter,
    label: LOG_LEVEL_META[type].label,
    activeClass: LOG_LEVEL_META[type].activeClass,
  })),
]

export default function LogsPage() {
  const [filter, setFilter] = useState<LogFilter>(undefined)
  const [search, setSearch] = useState('')
  const [showExporter, setShowExporter] = useState(false)

  return (
    <div className="space-y-5 animate-fade-in">
      {/* 页头 */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-medium uppercase tracking-[0.18em] text-muted">Observability</p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-foreground">实时日志</h1>
          <p className="mt-1 text-sm text-muted">
            对接既有的 <code className="rounded bg-default/70 px-1.5 py-0.5 font-mono text-[11px]">/api/logs</code> 与 SSE 实时流，支持级别筛选、搜索、自动滚动、清空与导出
          </p>
        </div>
        <Button
          variant={showExporter ? 'secondary' : 'primary'}
          onPress={() => setShowExporter((v) => !v)}
        >
          <Download className="size-4" />
          {showExporter ? '收起导出' : '导出日志'}
        </Button>
      </div>

      {/* 柔和胶囊筛选 + 搜索 */}
      <div className="rounded-[1.75rem] border border-border/60 bg-surface p-4 shadow-surface sm:p-5">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div
            role="group"
            aria-label="日志级别筛选"
            className="flex flex-wrap items-center gap-1.5 rounded-full border border-border/50 bg-default/40 p-1"
          >
            {FILTER_OPTIONS.map((option) => {
              const isActive = filter === option.value
              return (
                <button
                  key={option.value ?? 'all'}
                  type="button"
                  aria-pressed={isActive}
                  onClick={() => setFilter(option.value)}
                  className={cn(
                    'rounded-full px-3.5 py-1.5 text-sm font-medium transition-colors',
                    isActive
                      ? option.activeClass
                      : 'text-muted hover:bg-default hover:text-foreground',
                  )}
                >
                  {option.label}
                </button>
              )
            })}
          </div>

          <div className="relative w-full lg:w-80">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 z-10 size-4 -translate-y-1/2 text-muted" />
            <Input
              aria-label="搜索日志"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索 action / 数据 / 状态..."
              className="pl-9 pr-9"
            />
            {search && (
              <button
                type="button"
                aria-label="清除搜索"
                onClick={() => setSearch('')}
                className="absolute right-2.5 top-1/2 z-10 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-full text-muted transition-colors hover:bg-default hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 导出面板 */}
      {showExporter && <LogExporter />}

      {/* 日志列表（/api/logs + /api/events SSE） */}
      <LogViewer filter={filter} search={search} />
    </div>
  )
}
