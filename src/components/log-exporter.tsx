// src/components/log-exporter.tsx
'use client'

import { useState } from 'react'
import { Alert, Button, Input, Spinner, toast } from '@heroui/react'
import { Database, Download, FileJson, Filter } from 'lucide-react'
import { cn } from '@/lib/utils'

type ExportSource = 'buffer' | 'file' | 'db'
type ExportFormat = 'json' | 'jsonl'
type LogType = '' | 'request' | 'event' | 'system' | 'ai'

const SOURCE_HINTS: Record<ExportSource, string> = {
  file: '从 data/logs/ 目录读取 JSONL 文件',
  db: '从 SQLite 数据库读取',
  buffer: '从内存缓冲区读取（最近的日志）',
}

const selectClass =
  'h-10 w-full rounded-field border border-border bg-field px-3 text-sm text-field-foreground outline-none transition-colors focus:border-focus focus:ring-2 focus:ring-focus/25'

export function LogExporter() {
  const [source, setSource] = useState<ExportSource>('file')
  const [format, setFormat] = useState<ExportFormat>('jsonl')
  const [logType, setLogType] = useState<LogType>('')
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')
  const [isExporting, setIsExporting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [exportedInfo, setExportedInfo] = useState<string | null>(null)

  const handleExport = async () => {
    setIsExporting(true)
    setError(null)
    setExportedInfo(null)

    try {
      const params = new URLSearchParams()
      params.set('source', source)
      params.set('format', format)
      if (logType) params.set('type', logType)
      if (startDate) params.set('startDate', startDate)
      if (endDate) params.set('endDate', endDate)

      const response = await fetch(`/api/logs/export?${params.toString()}`)

      if (!response.ok) {
        const data = await response.json()
        throw new Error(data.message || '导出失败')
      }

      // 获取文件名
      const disposition = response.headers.get('Content-Disposition')
      const filenameMatch = disposition?.match(/filename="(.+)"/)
      const filename = filenameMatch?.[1] || `napcat-logs.${format}`

      // 下载文件
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filename
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)

      // 显示导出数量（Toast + 面板内联提示）
      const count = response.headers.get('X-Log-Count')
      const summary = count ? `成功导出 ${count} 条日志` : `已导出 ${filename}`
      setExportedInfo(summary)
      toast.success(summary, { description: filename })
    } catch (err) {
      const message = err instanceof Error ? err.message : '导出失败'
      setError(message)
      toast.danger('日志导出失败', { description: message })
    } finally {
      setIsExporting(false)
    }
  }

  return (
    <div className="rounded-[1.75rem] border border-border/60 bg-surface p-5 shadow-surface sm:p-6">
      <div className="mb-4 flex items-center gap-3">
        <span className="inline-flex size-10 items-center justify-center rounded-2xl bg-accent-soft text-accent-soft-foreground">
          <FileJson className="size-5" />
        </span>
        <div>
          <h3 className="text-sm font-semibold text-foreground">导出日志</h3>
          <p className="text-xs text-muted">按数据源、级别与日期范围导出，下载文件由服务端生成</p>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {/* 数据源 */}
        <div className="space-y-2">
          <label htmlFor="export-source" className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <Database className="size-3.5 text-muted" /> 数据源
          </label>
          <select
            id="export-source"
            value={source}
            onChange={(e) => setSource(e.target.value as ExportSource)}
            className={selectClass}
          >
            <option value="file">日志文件</option>
            <option value="db">数据库</option>
            <option value="buffer">内存缓冲区</option>
          </select>
          <p className="text-xs text-muted">{SOURCE_HINTS[source]}</p>
        </div>

        {/* 日志类型 */}
        <div className="space-y-2">
          <label htmlFor="export-type" className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <Filter className="size-3.5 text-muted" /> 日志类型
          </label>
          <select
            id="export-type"
            value={logType}
            onChange={(e) => setLogType(e.target.value as LogType)}
            className={selectClass}
          >
            <option value="">全部类型</option>
            <option value="request">请求 (request)</option>
            <option value="event">事件 (event)</option>
            <option value="system">系统 (system)</option>
            <option value="ai">AI</option>
          </select>
          <p className="text-xs text-muted">不选择时导出所有级别</p>
        </div>

        {/* 开始日期 */}
        <div className="space-y-2">
          <label htmlFor="export-start" className="text-sm font-medium text-foreground">开始日期</label>
          <Input
            id="export-start"
            type="date"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
            className="w-full"
          />
        </div>

        {/* 结束日期 */}
        <div className="space-y-2">
          <label htmlFor="export-end" className="text-sm font-medium text-foreground">结束日期</label>
          <Input
            id="export-end"
            type="date"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
            className="w-full"
          />
        </div>
      </div>

      {/* 导出格式 */}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <span className="text-sm font-medium text-foreground">导出格式</span>
        <div className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-default/50 p-1">
          {([
            { value: 'jsonl', label: 'JSONL', hint: '每行一条 JSON，适合大数据量' },
            { value: 'json', label: 'JSON', hint: '格式化 JSON 数组，便于查看' },
          ] as const).map((option) => (
            <button
              key={option.value}
              type="button"
              title={option.hint}
              aria-pressed={format === option.value}
              onClick={() => setFormat(option.value)}
              className={cn(
                'rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors',
                format === option.value
                  ? 'bg-accent text-accent-foreground shadow-sm'
                  : 'text-muted hover:bg-default hover:text-foreground',
              )}
            >
              {option.label}
            </button>
          ))}
        </div>
        <span className="text-xs text-muted">
          {format === 'jsonl' ? '每行一条 JSON，适合大数据量' : '格式化 JSON 数组，便于查看'}
        </span>
      </div>

      {error && (
        <Alert status="danger" className="mt-4">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{error}</Alert.Title>
          </Alert.Content>
        </Alert>
      )}

      {exportedInfo && !error && (
        <Alert status="success" className="mt-4">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{exportedInfo}</Alert.Title>
          </Alert.Content>
        </Alert>
      )}

      <div className="mt-4">
        <Button onPress={handleExport} isDisabled={isExporting}>
          {isExporting ? (
            <>
              <Spinner size="sm" color="current" />
              导出中...
            </>
          ) : (
            <>
              <Download className="size-4" />
              导出并下载
            </>
          )}
        </Button>
      </div>
    </div>
  )
}
