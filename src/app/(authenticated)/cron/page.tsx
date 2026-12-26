// src/app/(authenticated)/cron/page.tsx
'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert,
  Button,
  Chip,
  Input,
  Modal,
  Skeleton,
  Spinner,
  Switch,
  TextArea,
  toast,
} from '@heroui/react'
import {
  Activity,
  CalendarClock,
  CheckCircle2,
  Clock3,
  History,
  LoaderCircle,
  MessageSquare,
  Pencil,
  Plus,
  RefreshCw,
  Timer,
  Trash2,
  TriangleAlert,
  X,
  XCircle,
  Zap,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import {
  buildCronCreatePayload,
  buildCronEditUpdates,
  filterCronTasks,
  formatCronSchedule,
  formatTaskDuration,
  formatTaskTime,
  getCronCardTimeLine,
  getCronTaskStatusMeta,
  getCronTaskType,
  getCronTaskTypeLabel,
  getExecutionScheduledAt,
  getExecutionStatusMeta,
  isOneTimeCronTask,
  isTerminalCronTask,
  summarizeCronTasks,
  validateCronCreateForm,
  type ChipTone,
  type CronTab,
} from '@/lib/ui/cron'

interface CronTask {
  id: string
  userId: string
  name: string
  description?: string
  scheduleRaw: string
  scheduleType: string
  scheduleCron?: string
  scheduleInterval?: number
  scheduleAt?: number
  endTime?: number
  prompt: string
  tools?: string[]
  outputFormat: string
  enabled: boolean
  /** 系统终态：completed=单次执行完成 / expired=已过期；缺省=进行中（与 enabled 正交） */
  status?: string
  nextRunAt?: number
  lastRunAt?: number
  lastRunStatus?: string
  lastRunError?: string
  runCount: number
  silent: boolean
  createdAt: number
  updatedAt: number
}

interface TaskExecution {
  id: string
  taskId?: string
  task_id?: string
  status: string
  result?: string
  error?: string
  duration?: number
  attempts: number
  scheduledAt?: number
  scheduled_at?: number
  startedAt?: number
  started_at?: number
  completedAt?: number
  completed_at?: number
}

/** 引擎运行状态（GET /api/cron-engine/status 返回的 data） */
interface EngineStatusInfo {
  running: boolean
  buffered: number
  runningCount: number
  totalTasks: number
  enabledTasks: number
}

interface Notice {
  text: string
  tone: 'success' | 'warning' | 'danger' | 'accent' | 'default'
}

interface CreateForm {
  name: string
  schedule: string
  prompt: string
  silent: boolean
  outputFormat: string
  endTime: string
}

interface EditForm {
  name: string
  schedule: string
  prompt: string
  silent: boolean
  outputFormat: string
}

const EMPTY_CREATE_FORM: CreateForm = {
  name: '',
  schedule: '',
  prompt: '',
  silent: false,
  outputFormat: 'text',
  endTime: '',
}

// 带错误处理的 JSON 请求辅助函数
// 非 2xx 或响应不是 JSON（如 404 返回的 HTML 页面）时返回 null，
// 避免 res.json() 解析 HTML 抛出 SyntaxError
async function fetchJson(url: string, init?: RequestInit): Promise<any | null> {
  try {
    const res = await fetch(url, init)
    if (!res.ok) {
      console.error(`请求失败 ${init?.method || 'GET'} ${url}: HTTP ${res.status}`)
      return null
    }
    const contentType = res.headers.get('content-type') || ''
    if (!contentType.includes('application/json')) {
      console.error(`响应不是 JSON ${url}: content-type=${contentType}`)
      return null
    }
    return await res.json()
  } catch (e) {
    console.error(`请求异常 ${init?.method || 'GET'} ${url}:`, e)
    return null
  }
}

const CHIP_COLOR: Record<ChipTone, 'accent' | 'success' | 'warning' | 'danger' | 'default'> = {
  accent: 'accent',
  success: 'success',
  warning: 'warning',
  danger: 'danger',
  default: 'default',
}

const STAT_ITEMS: { key: keyof ReturnType<typeof summarizeCronTasks>; label: string; tone: string }[] = [
  { key: 'active', label: '活跃', tone: 'text-success' },
  { key: 'paused', label: '已暂停', tone: 'text-warning' },
  { key: 'pending', label: '待执行', tone: 'text-accent' },
  { key: 'completed', label: '已完成', tone: 'text-foreground' },
  { key: 'expired', label: '已过期', tone: 'text-muted' },
]

function ExecutionStatusIcon({ status }: { status: string }) {
  switch (status) {
    case 'success':
      return <CheckCircle2 className="size-4 text-success" />
    case 'failed':
      return <XCircle className="size-4 text-danger" />
    case 'running':
      return <LoaderCircle className="size-4 animate-spin text-accent" />
    case 'skipped':
    case 'cancelled':
      return <TriangleAlert className="size-4 text-warning" />
    default:
      return <Clock3 className="size-4 text-muted" />
  }
}

function ExecutionCard({ execution }: { execution: TaskExecution }) {
  const meta = getExecutionStatusMeta(execution.status)
  const scheduledAt = getExecutionScheduledAt(execution)
  return (
    <div className="soft-panel rounded-2xl p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ExecutionStatusIcon status={execution.status} />
          <Chip color={CHIP_COLOR[meta.tone]} size="sm" variant="soft">{meta.label}</Chip>
          <span className="text-xs text-muted">{formatTaskTime(scheduledAt)}</span>
        </div>
        <span className="text-xs text-muted">
          耗时 {formatTaskDuration(execution.duration)} · 尝试 {execution.attempts} 次
        </span>
      </div>
      {execution.result && (
        <div className="mt-2.5 rounded-xl border border-success/20 bg-success-soft/40 p-2.5 text-xs">
          <p className="mb-1 font-medium text-success">执行结果</p>
          <p className="whitespace-pre-wrap text-foreground">{execution.result}</p>
        </div>
      )}
      {execution.error && (
        <div className="mt-2.5 rounded-xl border border-danger/25 bg-danger-soft/45 p-2.5 text-xs">
          <p className="mb-1 font-medium text-danger">错误信息</p>
          <p className="whitespace-pre-wrap text-danger">{execution.error}</p>
        </div>
      )}
    </div>
  )
}

export default function CronPage() {
  const [tasks, setTasks] = useState<CronTask[]>([])
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [selectedTask, setSelectedTask] = useState<CronTask | null>(null)
  const [executions, setExecutions] = useState<TaskExecution[]>([])
  const [loading, setLoading] = useState(true)
  const [detailLoading, setDetailLoading] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [activeTab, setActiveTab] = useState<CronTab>('all')
  const [engineStatus, setEngineStatus] = useState<EngineStatusInfo | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const [runningTaskId, setRunningTaskId] = useState<string | null>(null)
  const [togglingTaskId, setTogglingTaskId] = useState<string | null>(null)

  // 新建任务
  const [showCreateModal, setShowCreateModal] = useState(false)
  const [createForm, setCreateForm] = useState<CreateForm>(EMPTY_CREATE_FORM)
  const [creating, setCreating] = useState(false)

  // 编辑任务
  const [editingTask, setEditingTask] = useState<CronTask | null>(null)
  const [editForm, setEditForm] = useState<EditForm>({
    name: '',
    schedule: '',
    prompt: '',
    silent: false,
    outputFormat: 'text',
  })
  const [savingEdit, setSavingEdit] = useState(false)

  // 执行历史弹窗
  const [historyTask, setHistoryTask] = useState<CronTask | null>(null)
  const [historyExecutions, setHistoryExecutions] = useState<TaskExecution[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)

  // 加载所有定时任务
  const loadTasks = useCallback(async () => {
    try {
      const data = await fetchJson('/api/cron-engine/tasks')
      if (data && data.success) {
        setTasks(data.data || [])
      }
    } catch (e) {
      console.error('fetchTasks error:', e)
    }
  }, [])

  // 加载引擎运行状态（健康徽章数据源）
  const loadEngineStatus = useCallback(async () => {
    const data = await fetchJson('/api/cron-engine/status')
    if (data && data.success) {
      setEngineStatus(data.data as EngineStatusInfo)
    } else {
      // 请求失败或返回异常 → 视为离线
      setEngineStatus(null)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      setLoading(true)
      try {
        await Promise.all([loadTasks(), loadEngineStatus()])
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [loadTasks, loadEngineStatus])

  // 获取任务详情
  const fetchTaskDetail = useCallback(async (taskId: string) => {
    setDetailLoading(true)
    try {
      const data = await fetchJson(`/api/cron-engine/tasks/${taskId}`)
      if (data && data.success) {
        setSelectedTask(data.data.task)
        setSelectedTaskId(taskId)
        setExecutions(data.data.executions || [])
      } else {
        setNotice({ text: data ? data.message : '获取任务详情失败', tone: 'danger' })
      }
    } catch {
      setNotice({ text: '获取任务详情失败', tone: 'danger' })
    } finally {
      setDetailLoading(false)
    }
  }, [])

  // 立即执行（立即试跑）
  const handleRun = async (task: CronTask) => {
    setRunningTaskId(task.id)
    try {
      const data = await fetchJson(`/api/cron-engine/tasks/${task.id}/run`, { method: 'POST' })
      if (!data) {
        setNotice({ text: '执行失败', tone: 'danger' })
        toast.danger('立即试跑失败', { description: '请求异常或服务不可用' })
        return
      }
      if (data.success) {
        const failed = data.data?.status === 'failed'
        if (failed) {
          toast.danger(data.message || '任务执行失败', {
            description: data.data?.error || '请展开任务详情查看执行日志',
          })
          setNotice({ text: data.data?.error || data.message || '任务执行失败', tone: 'danger' })
        } else {
          toast.success(data.message || '任务执行完成', {
            description: data.data?.result ? String(data.data.result).slice(0, 80) : undefined,
          })
          setNotice({ text: data.message || '任务执行完成', tone: 'success' })
        }
        await Promise.all([loadTasks(), loadEngineStatus()])
        if (selectedTaskId === task.id) await fetchTaskDetail(task.id)
        if (historyTask?.id === task.id) await loadHistory(task.id)
      } else {
        setNotice({ text: data.message || '执行失败', tone: 'danger' })
        toast.danger(data.message || '执行失败')
      }
    } catch {
      setNotice({ text: '执行失败', tone: 'danger' })
      toast.danger('立即试跑失败')
    } finally {
      setRunningTaskId(null)
    }
  }

  // 启停切换
  const handleToggle = async (task: CronTask) => {
    setTogglingTaskId(task.id)
    try {
      const data = await fetchJson(`/api/cron-engine/tasks/${task.id}/toggle`, { method: 'POST' })
      if (data && data.success) {
        toast.success(data.message || '操作成功', { description: task.name })
        setNotice({ text: data.message || '操作成功', tone: 'success' })
        await Promise.all([loadTasks(), loadEngineStatus()])
        if (selectedTaskId === task.id) await fetchTaskDetail(task.id)
      } else {
        const msg = data ? data.message : '操作失败'
        setNotice({ text: msg, tone: 'danger' })
        toast.danger(msg)
      }
    } catch {
      setNotice({ text: '操作失败', tone: 'danger' })
      toast.danger('操作失败')
    } finally {
      setTogglingTaskId(null)
    }
  }

  // 删除任务
  const handleDelete = async (task: CronTask) => {
    if (!window.confirm(`确定删除「${task.name}」?`)) return
    try {
      const data = await fetchJson(`/api/cron-engine/tasks/${task.id}`, { method: 'DELETE' })
      if (data && data.success) {
        toast.success(data.message || '删除成功')
        setNotice({ text: data.message || '删除成功', tone: 'success' })
        await Promise.all([loadTasks(), loadEngineStatus()])
        if (selectedTaskId === task.id) {
          setSelectedTask(null)
          setSelectedTaskId(null)
          setExecutions([])
        }
      } else {
        const msg = data ? data.message : '删除失败'
        setNotice({ text: msg, tone: 'danger' })
        toast.danger(msg)
      }
    } catch {
      setNotice({ text: '删除失败', tone: 'danger' })
      toast.danger('删除失败')
    }
  }

  // 打开编辑模态框
  const openEditModal = (task: CronTask) => {
    setEditingTask(task)
    setEditForm({
      name: task.name,
      schedule: task.scheduleRaw,
      prompt: task.prompt,
      silent: task.silent,
      outputFormat: task.outputFormat,
    })
  }

  // 提交编辑
  const handleEditSubmit = async () => {
    if (!editingTask) return
    const updates = buildCronEditUpdates(editingTask, editForm)
    if (Object.keys(updates).length === 0) {
      toast.info('没有修改任何内容')
      setEditingTask(null)
      return
    }
    setSavingEdit(true)
    try {
      const data = await fetchJson(`/api/cron-engine/tasks/${editingTask.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      })
      if (data && data.success) {
        toast.success(data.message || '任务更新成功', { description: editingTask.name })
        setNotice({ text: data.message || '任务更新成功', tone: 'success' })
        await Promise.all([loadTasks(), loadEngineStatus()])
        if (selectedTaskId === editingTask.id) await fetchTaskDetail(editingTask.id)
        setEditingTask(null)
      } else {
        const msg = data ? data.message : '更新任务失败'
        setNotice({ text: msg, tone: 'danger' })
        toast.danger(msg)
      }
    } catch {
      setNotice({ text: '更新任务失败', tone: 'danger' })
      toast.danger('更新任务失败')
    } finally {
      setSavingEdit(false)
    }
  }

  // 打开新建弹窗
  const openCreateModal = () => {
    setCreateForm(EMPTY_CREATE_FORM)
    setShowCreateModal(true)
  }

  const closeCreateModal = () => {
    setShowCreateModal(false)
    setCreateForm(EMPTY_CREATE_FORM)
  }

  // 提交创建
  const handleCreateSubmit = async () => {
    const validationError = validateCronCreateForm(createForm)
    if (validationError) {
      setNotice({ text: validationError, tone: 'warning' })
      toast.warning(validationError)
      return
    }
    setCreating(true)
    try {
      const data = await fetchJson('/api/cron-engine/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildCronCreatePayload(createForm)),
      })
      if (data && data.success) {
        toast.success(data.message || '任务创建成功', { description: createForm.name })
        setNotice({ text: data.message || '任务创建成功', tone: 'success' })
        await Promise.all([loadTasks(), loadEngineStatus()])
        closeCreateModal()
      } else {
        const msg = data ? data.message : '创建任务失败'
        setNotice({ text: msg, tone: 'danger' })
        toast.danger(msg)
      }
    } catch {
      setNotice({ text: '创建任务失败', tone: 'danger' })
      toast.danger('创建任务失败')
    } finally {
      setCreating(false)
    }
  }

  // 执行历史
  const loadHistory = useCallback(async (taskId: string) => {
    setHistoryLoading(true)
    try {
      const data = await fetchJson(`/api/cron-engine/tasks/${taskId}`)
      if (data && data.success) {
        setHistoryExecutions(data.data.executions || [])
      } else {
        toast.danger(data ? data.message : '获取执行历史失败')
      }
    } catch {
      toast.danger('获取执行历史失败')
    } finally {
      setHistoryLoading(false)
    }
  }, [])

  const openHistoryModal = (task: CronTask) => {
    setHistoryTask(task)
    setHistoryExecutions([])
    void loadHistory(task.id)
  }

  // 刷新按钮（同时刷新任务列表与引擎健康徽章）
  const handleRefresh = async () => {
    setRefreshing(true)
    try {
      await Promise.all([loadTasks(), loadEngineStatus()])
      if (selectedTaskId) await fetchTaskDetail(selectedTaskId)
      toast.info('已刷新任务列表与引擎状态')
    } finally {
      setRefreshing(false)
    }
  }

  // 统计数据
  const stats = useMemo(() => summarizeCronTasks(tasks), [tasks])

  // 筛选任务
  const filteredTasks = useMemo(() => filterCronTasks(tasks, activeTab), [tasks, activeTab])

  const tabItems: { value: CronTab; label: string; count: number }[] = [
    { value: 'all', label: '全部', count: stats.total },
    { value: 'oneTime', label: '单次任务', count: tasks.filter((t) => getCronTaskType(t) === 'oneTime').length },
    { value: 'cron', label: '循环任务', count: tasks.filter((t) => getCronTaskType(t) === 'cron').length },
    { value: 'interval', label: '间隔任务', count: tasks.filter((t) => getCronTaskType(t) === 'interval').length },
  ]

  return (
    <div className="space-y-5 animate-fade-in">
      {/* 页头 */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <p className="text-xs font-medium uppercase tracking-[0.18em] text-muted">Automation</p>
          <div className="mt-1 flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight text-foreground">定时任务</h1>
            <Chip
              color={engineStatus?.running ? 'success' : 'danger'}
              size="md"
              variant="soft"
            >
              {engineStatus?.running
                ? `引擎运行中 · 积压 ${engineStatus.buffered}`
                : '引擎离线'}
            </Chip>
            {engineStatus?.running && (
              <span className="text-xs text-muted">
                执行中 {engineStatus.runningCount} · 启用 {engineStatus.enabledTasks}/{engineStatus.totalTasks}
              </span>
            )}
          </div>
          <p className="mt-1 text-sm text-muted">
            单次 / 循环 / 间隔任务统一编排，支持 Switch 启停、立即试跑、编辑与执行历史
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" onPress={handleRefresh} isDisabled={refreshing}>
            {refreshing ? <Spinner size="sm" color="current" /> : <RefreshCw className="size-4" />}
            刷新
          </Button>
          <Button onPress={openCreateModal}>
            <Plus className="size-4" />
            新建任务
          </Button>
        </div>
      </div>

      {/* 操作反馈 */}
      {notice && (
        <Alert status={notice.tone} className="animate-fade-in">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{notice.text}</Alert.Title>
          </Alert.Content>
          <Button isIconOnly size="sm" variant="ghost" aria-label="关闭提示" onPress={() => setNotice(null)}>
            <X className="size-4" />
          </Button>
        </Alert>
      )}

      {/* 统计快照 */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {STAT_ITEMS.map((item) => (
          <div key={item.key} className="rounded-2xl border border-border/60 bg-surface px-4 py-3 shadow-surface">
            <p className="text-xs text-muted">{item.label}</p>
            <p className={cn('mt-1 text-xl font-semibold tracking-tight', item.tone)}>{stats[item.key]}</p>
          </div>
        ))}
      </div>

      {/* 标签页（柔和胶囊） */}
      <div className="flex flex-wrap items-center gap-1.5 rounded-full border border-border/50 bg-default/40 p-1 w-fit max-w-full overflow-x-auto">
        {tabItems.map((tab) => (
          <button
            key={tab.value}
            type="button"
            aria-pressed={activeTab === tab.value}
            onClick={() => setActiveTab(tab.value)}
            className={cn(
              'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-4 py-1.5 text-sm font-medium transition-colors',
              activeTab === tab.value
                ? 'bg-accent text-accent-foreground shadow-sm'
                : 'text-muted hover:bg-default hover:text-foreground',
            )}
          >
            {tab.label}
            <span className={cn('rounded-full px-1.5 text-[11px]', activeTab === tab.value ? 'bg-accent-foreground/20' : 'bg-default')}>
              {tab.count}
            </span>
          </button>
        ))}
      </div>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
        {/* 任务列表 */}
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <Activity className="size-4 text-accent" />
              任务列表
            </h2>
            <span className="text-xs text-muted">{filteredTasks.length} 个任务</span>
          </div>

          {loading ? (
            <div className="space-y-3">
              {[0, 1, 2].map((i) => (
                <div key={i} className="space-y-3 rounded-3xl border border-border/60 bg-surface p-4">
                  <Skeleton className="h-5 w-40 rounded-lg" />
                  <Skeleton className="h-4 w-56 rounded-lg" />
                  <Skeleton className="h-4 w-full rounded-lg" />
                </div>
              ))}
            </div>
          ) : filteredTasks.length === 0 ? (
            <div className="flex flex-col items-center gap-3 rounded-3xl border border-dashed border-border/70 bg-surface/70 px-6 py-14 text-center">
              <span className="inline-flex size-12 items-center justify-center rounded-2xl bg-accent-soft text-accent-soft-foreground">
                <CalendarClock className="size-6" />
              </span>
              <div>
                <p className="text-sm font-medium text-foreground">暂无定时任务</p>
                <p className="mt-1 text-xs text-muted">创建一个单次、循环或间隔任务，让智能助手准时执行</p>
              </div>
              <Button size="sm" onPress={openCreateModal}>
                <Plus className="size-4" />
                新建任务
              </Button>
            </div>
          ) : (
            <div className="space-y-3">
              {filteredTasks.map((task) => {
                const meta = getCronTaskStatusMeta(task)
                const terminal = isTerminalCronTask(task)
                const oneTime = isOneTimeCronTask(task)
                const isSelected = selectedTaskId === task.id
                const timeLine = getCronCardTimeLine(task)

                return (
                  <div
                    key={task.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => fetchTaskDetail(task.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        void fetchTaskDetail(task.id)
                      }
                    }}
                    className={cn(
                      'workbench-card-hover cursor-pointer rounded-3xl border p-4 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus sm:p-5',
                      isSelected
                        ? 'border-accent/60 bg-accent-soft/25 shadow-surface'
                        : 'border-border/60 bg-surface hover:border-accent/35',
                      terminal && !isSelected && 'opacity-70',
                    )}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="truncate text-sm font-semibold text-foreground">{task.name}</h3>
                          <Chip color={CHIP_COLOR[meta.tone]} size="sm" variant="soft">{meta.label}</Chip>
                          <Chip color="default" size="sm" variant="soft">{getCronTaskTypeLabel(getCronTaskType(task))}</Chip>
                        </div>

                        <p className="mt-2 flex items-center gap-1.5 text-xs text-muted">
                          <CalendarClock className="size-3.5 shrink-0" />
                          {formatCronSchedule(task)}
                        </p>
                        {timeLine && (
                          <p className="mt-1 flex items-center gap-1.5 text-xs text-muted">
                            <Clock3 className="size-3.5 shrink-0" />
                            {timeLine}
                          </p>
                        )}
                        <p className="mt-2 flex items-start gap-1.5 text-xs leading-5 text-muted">
                          <MessageSquare className="mt-0.5 size-3.5 shrink-0" />
                          <span className="line-clamp-2">
                            {task.prompt.slice(0, 70)}{task.prompt.length > 70 ? '...' : ''}
                          </span>
                        </p>
                      </div>

                      <div className="flex shrink-0 flex-col items-end gap-1.5 text-right">
                        {!oneTime && (
                          <span className="text-xs text-muted">已执行 {task.runCount} 次</span>
                        )}
                        {task.lastRunStatus && (
                          <span className={cn(
                            'text-[11px] font-medium',
                            task.lastRunStatus === 'success' ? 'text-success' : task.lastRunStatus === 'failed' ? 'text-danger' : 'text-muted',
                          )}>
                            最近：{task.lastRunStatus === 'success' ? '成功' : task.lastRunStatus === 'failed' ? '失败' : task.lastRunStatus}
                          </span>
                        )}
                      </div>
                    </div>

                    <div
                      className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/50 pt-3"
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                    >
                      {/* Switch 启停 */}
                      <Switch
                        size="sm"
                        isSelected={task.enabled}
                        isDisabled={terminal || togglingTaskId === task.id}
                        onChange={() => { void handleToggle(task) }}
                        aria-label={`切换「${task.name}」启停状态`}
                      >
                        <Switch.Content>
                          <Switch.Control>
                            <Switch.Thumb />
                          </Switch.Control>
                          <span className="text-xs font-medium text-muted">
                            {terminal ? '已锁定' : task.enabled ? '已启用' : '已暂停'}
                          </span>
                        </Switch.Content>
                      </Switch>

                      <div className="ml-auto flex flex-wrap items-center gap-1.5">
                        <Button size="sm" variant="tertiary" onPress={() => openEditModal(task)}>
                          <Pencil className="size-3.5" />编辑
                        </Button>
                        <Button size="sm" variant="tertiary" onPress={() => openHistoryModal(task)}>
                          <History className="size-3.5" />执行历史
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          onPress={() => { void handleRun(task) }}
                          isDisabled={runningTaskId === task.id}
                        >
                          {runningTaskId === task.id ? <Spinner size="sm" color="current" /> : <Zap className="size-3.5" />}
                          立即试跑
                        </Button>
                        <Button size="sm" variant="danger-soft" onPress={() => { void handleDelete(task) }}>
                          <Trash2 className="size-3.5" />删除
                        </Button>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>

        {/* 任务详情 */}
        <section className="space-y-3 xl:sticky xl:top-28 xl:self-start">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <Timer className="size-4 text-accent" />
              任务详情
            </h2>
            {detailLoading && <LoaderCircle className="size-4 animate-spin text-muted" />}
          </div>

          {selectedTask ? (
            <div className="space-y-4 rounded-[1.75rem] border border-border/60 bg-surface p-5 shadow-surface">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="truncate text-base font-semibold text-foreground">{selectedTask.name}</h3>
                  <p className="mt-1 text-xs text-muted">{getCronTaskTypeLabel(getCronTaskType(selectedTask))} · {formatCronSchedule(selectedTask)}</p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Chip color={CHIP_COLOR[getCronTaskStatusMeta(selectedTask).tone]} size="sm" variant="soft">
                    {getCronTaskStatusMeta(selectedTask).label}
                  </Chip>
                  <Button size="sm" variant="tertiary" isIconOnly aria-label="打开执行历史" onPress={() => openHistoryModal(selectedTask)}>
                    <History className="size-4" />
                  </Button>
                </div>
              </div>

              {/* 基本信息 */}
              <div className="soft-panel rounded-2xl p-4">
                <h4 className="mb-3 text-xs font-semibold uppercase tracking-wider text-muted">基本信息</h4>
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
                  <dt className="text-muted">任务 ID</dt>
                  <dd className="break-all font-mono text-xs text-foreground">{selectedTask.id}</dd>
                  <dt className="text-muted">用户 ID</dt>
                  <dd className="text-foreground">{selectedTask.userId}</dd>
                  <dt className="text-muted">调度规则</dt>
                  <dd className="text-foreground">{formatCronSchedule(selectedTask)}</dd>
                  <dt className="text-muted">静默模式</dt>
                  <dd className="text-foreground">{selectedTask.silent ? '是' : '否'}</dd>
                  <dt className="text-muted">创建时间</dt>
                  <dd className="text-foreground">{formatTaskTime(selectedTask.createdAt)}</dd>
                  {isTerminalCronTask(selectedTask) ? (
                    <>
                      <dt className="text-muted">
                        {getCronTaskStatusMeta(selectedTask).label === '已完成' ? '完成时间' : '过期时间'}
                      </dt>
                      <dd className="text-foreground">{formatTaskTime(selectedTask.lastRunAt)}</dd>
                    </>
                  ) : (
                    <>
                      <dt className="text-muted">下次执行</dt>
                      <dd className="text-foreground">{formatTaskTime(selectedTask.nextRunAt)}</dd>
                    </>
                  )}
                  <dt className="text-muted">上次执行</dt>
                  <dd className="text-foreground">{formatTaskTime(selectedTask.lastRunAt)}</dd>
                  <dt className="text-muted">执行次数</dt>
                  <dd className="text-foreground">{selectedTask.runCount} 次</dd>
                </dl>
              </div>

              {/* 提示词 */}
              <div className="soft-panel rounded-2xl p-4">
                <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted">提示词</h4>
                <p className="whitespace-pre-wrap text-sm leading-6 text-foreground">{selectedTask.prompt}</p>
              </div>

              {/* 执行日志 */}
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted">
                    执行日志（{executions.length} 条）
                  </h4>
                  <Button size="sm" variant="tertiary" onPress={() => openHistoryModal(selectedTask)}>
                    <History className="size-3.5" />全部历史
                  </Button>
                </div>
                {executions.length === 0 ? (
                  <p className="rounded-2xl border border-dashed border-border/70 px-4 py-6 text-center text-xs text-muted">
                    暂无执行记录
                  </p>
                ) : (
                  <div className="max-h-80 space-y-2.5 overflow-y-auto pr-1">
                    {executions.map((exec) => (
                      <ExecutionCard key={exec.id} execution={exec} />
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2 rounded-[1.75rem] border border-dashed border-border/70 bg-surface/70 px-6 py-14 text-center">
              <span className="inline-flex size-11 items-center justify-center rounded-2xl bg-default/60 text-muted">
                <Timer className="size-5" />
              </span>
              <p className="text-sm font-medium text-foreground">点击左侧任务查看详情</p>
              <p className="text-xs text-muted">可查看调度规则、提示词与最近 20 条执行记录</p>
            </div>
          )}
        </section>
      </div>

      {/* ============ 新建任务弹窗 ============ */}
      <Modal.Backdrop
        isOpen={showCreateModal}
        onOpenChange={(open) => { if (!open) closeCreateModal() }}
      >
        <Modal.Container>
          <Modal.Dialog className="sm:max-w-lg">
            <Modal.CloseTrigger />
            <Modal.Header>
              <Modal.Icon className="bg-accent-soft text-accent-soft-foreground">
                <Plus className="size-5" />
              </Modal.Icon>
              <Modal.Heading>新建定时任务</Modal.Heading>
            </Modal.Header>
            <Modal.Body className="space-y-4">
              <div className="space-y-1.5">
                <label htmlFor="cron-create-name" className="text-sm font-medium text-foreground">任务名称 *</label>
                <Input
                  id="cron-create-name"
                  value={createForm.name}
                  onChange={(e) => setCreateForm({ ...createForm, name: e.target.value })}
                  placeholder="例如：每日早报"
                  className="w-full"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="cron-create-schedule" className="text-sm font-medium text-foreground">调度规则 *</label>
                <Input
                  id="cron-create-schedule"
                  value={createForm.schedule}
                  onChange={(e) => setCreateForm({ ...createForm, schedule: e.target.value })}
                  placeholder="0 9 * * * / every 5m / at 15:30"
                  className="w-full font-mono"
                />
                <p className="text-xs text-muted">支持：at（单次）、every（间隔）、cron（表达式）</p>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="cron-create-prompt" className="text-sm font-medium text-foreground">提示词 *</label>
                <TextArea
                  id="cron-create-prompt"
                  value={createForm.prompt}
                  onChange={(e) => setCreateForm({ ...createForm, prompt: e.target.value })}
                  rows={3}
                  placeholder="到点后发送给智能助手的内容"
                  className="w-full"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="cron-create-endtime" className="text-sm font-medium text-foreground">截止时间（间隔任务选填）</label>
                <Input
                  id="cron-create-endtime"
                  type="datetime-local"
                  value={createForm.endTime}
                  onChange={(e) => setCreateForm({ ...createForm, endTime: e.target.value })}
                  className="w-full"
                />
              </div>
              <Switch
                isSelected={createForm.silent}
                onChange={(isSelected) => setCreateForm({ ...createForm, silent: isSelected })}
              >
                <Switch.Content>
                  <Switch.Control>
                    <Switch.Thumb />
                  </Switch.Control>
                  <div>
                    <span className="text-sm font-medium text-foreground">静默模式</span>
                    <p className="text-xs text-muted">只发送状态提示，不发送 AI 回复内容</p>
                  </div>
                </Switch.Content>
              </Switch>
            </Modal.Body>
            <Modal.Footer>
              <Button variant="secondary" onPress={closeCreateModal}>取消</Button>
              <Button onPress={() => { void handleCreateSubmit() }} isDisabled={creating}>
                {creating ? <Spinner size="sm" color="current" /> : <Plus className="size-4" />}
                创建任务
              </Button>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>

      {/* ============ 编辑任务弹窗 ============ */}
      <Modal.Backdrop
        isOpen={editingTask !== null}
        onOpenChange={(open) => { if (!open) setEditingTask(null) }}
      >
        <Modal.Container>
          <Modal.Dialog className="sm:max-w-lg">
            <Modal.CloseTrigger />
            <Modal.Header>
              <Modal.Icon className="bg-accent-soft text-accent-soft-foreground">
                <Pencil className="size-5" />
              </Modal.Icon>
              <Modal.Heading>编辑定时任务</Modal.Heading>
            </Modal.Header>
            <Modal.Body className="space-y-4">
              <div className="space-y-1.5">
                <label htmlFor="cron-edit-name" className="text-sm font-medium text-foreground">任务名称</label>
                <Input
                  id="cron-edit-name"
                  value={editForm.name}
                  onChange={(e) => setEditForm({ ...editForm, name: e.target.value })}
                  className="w-full"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="cron-edit-schedule" className="text-sm font-medium text-foreground">调度规则</label>
                <Input
                  id="cron-edit-schedule"
                  value={editForm.schedule}
                  onChange={(e) => setEditForm({ ...editForm, schedule: e.target.value })}
                  placeholder="0 9 * * * / every 5m / at 15:30"
                  className="w-full font-mono"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="cron-edit-prompt" className="text-sm font-medium text-foreground">提示词</label>
                <TextArea
                  id="cron-edit-prompt"
                  value={editForm.prompt}
                  onChange={(e) => setEditForm({ ...editForm, prompt: e.target.value })}
                  rows={3}
                  className="w-full"
                />
              </div>
              <Switch
                isSelected={editForm.silent}
                onChange={(isSelected) => setEditForm({ ...editForm, silent: isSelected })}
              >
                <Switch.Content>
                  <Switch.Control>
                    <Switch.Thumb />
                  </Switch.Control>
                  <span className="text-sm font-medium text-foreground">静默模式</span>
                </Switch.Content>
              </Switch>
            </Modal.Body>
            <Modal.Footer>
              <Button variant="secondary" onPress={() => setEditingTask(null)}>取消</Button>
              <Button onPress={() => { void handleEditSubmit() }} isDisabled={savingEdit}>
                {savingEdit ? <Spinner size="sm" color="current" /> : <Pencil className="size-4" />}
                保存修改
              </Button>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>

      {/* ============ 执行历史弹窗 ============ */}
      <Modal.Backdrop
        isOpen={historyTask !== null}
        onOpenChange={(open) => { if (!open) setHistoryTask(null) }}
      >
        <Modal.Container>
          <Modal.Dialog className="sm:max-w-2xl">
            <Modal.CloseTrigger />
            <Modal.Header>
              <Modal.Icon className="bg-accent-soft text-accent-soft-foreground">
                <History className="size-5" />
              </Modal.Icon>
              <Modal.Heading>执行历史{historyTask ? ` · ${historyTask.name}` : ''}</Modal.Heading>
            </Modal.Header>
            <Modal.Body>
              {historyTask && (
                <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted">
                  <Chip color={CHIP_COLOR[getCronTaskStatusMeta(historyTask).tone]} size="sm" variant="soft">
                    {getCronTaskStatusMeta(historyTask).label}
                  </Chip>
                  <span className="inline-flex items-center gap-1">
                    <CalendarClock className="size-3.5" />{formatCronSchedule(historyTask)}
                  </span>
                  <Button
                    size="sm"
                    variant="tertiary"
                    onPress={() => { void loadHistory(historyTask.id) }}
                    isDisabled={historyLoading}
                  >
                    {historyLoading ? <Spinner size="sm" color="current" /> : <RefreshCw className="size-3.5" />}
                    刷新历史
                  </Button>
                </div>
              )}

              {historyLoading && historyExecutions.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted">
                  <Spinner size="sm" color="accent" /> 正在加载执行历史...
                </div>
              ) : historyExecutions.length === 0 ? (
                <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-border/70 px-4 py-10 text-center">
                  <Clock3 className="size-5 text-muted" />
                  <p className="text-sm text-muted">暂无执行记录</p>
                </div>
              ) : (
                <div className="max-h-[56vh] space-y-2.5 overflow-y-auto pr-1">
                  {historyExecutions.map((exec) => (
                    <ExecutionCard key={exec.id} execution={exec} />
                  ))}
                </div>
              )}
            </Modal.Body>
            <Modal.Footer>
              <Button variant="secondary" onPress={() => setHistoryTask(null)}>关闭</Button>
              {historyTask && (
                <Button onPress={() => { void handleRun(historyTask) }} isDisabled={runningTaskId === historyTask.id}>
                  {runningTaskId === historyTask.id ? <Spinner size="sm" color="current" /> : <Zap className="size-4" />}
                  立即试跑
                </Button>
              )}
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </div>
  )
}
