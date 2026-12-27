// src/app/(authenticated)/dashboard/page.tsx
'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import {
  Activity,
  ArrowUpRight,
  Bot,
  Cable,
  CheckCircle2,
  Clock3,
  KeyRound,
  Package,
  PlugZap,
  Radio,
  RefreshCw,
  ScrollText,
  Settings2,
  ToggleLeft,
  ToggleRight,
  UserRound,
  Users,
  Wifi,
  WifiOff,
  XCircle,
  type LucideIcon,
} from 'lucide-react'
import { Chip } from '@heroui/react'
import { DashboardCardSkeleton, PageLoading } from '@/components/loading'
import { cn } from '@/lib/utils'
import { getChannelLabel, getQqbotStatusView, type StatusTone } from '@/lib/ui/channel'
import {
  buildEventsStreamUrl,
  shouldOpenDashboardEventStream,
  shouldReloadOnConnectionChange,
} from '@/lib/events/subscription'

interface ConnectionInfo { status: string; connectedAt: number | null; reconnectCount: number }
interface LoginInfo { user_id: number; nickname: string }
interface StatusInfo { online: boolean; good: boolean }
interface VersionInfo { app_name: string; app_version: string; protocol_version: string }
interface ChannelState {
  active: 'qqbot' | 'napcat'
  configured: 'qqbot' | 'napcat'
  switcherEnabled: boolean
  qqbotStatus: string
  qqbotConfigured: boolean
  napcatStatus: string
}

const TONE_TEXT: Record<StatusTone, string> = {
  success: 'text-success',
  warning: 'text-warning',
  danger: 'text-danger',
  default: 'text-foreground',
}

const TONE_ICON: Record<StatusTone, string> = {
  success: 'bg-success-soft text-success-soft-foreground',
  warning: 'bg-warning-soft text-warning-soft-foreground',
  danger: 'bg-danger-soft text-danger-soft-foreground',
  default: 'bg-default/60 text-default-foreground',
}

const TONE_CHIP: Record<StatusTone, string> = {
  success: 'bg-success-soft text-success-soft-foreground',
  warning: 'bg-warning-soft text-warning-soft-foreground',
  danger: 'bg-danger-soft text-danger-soft-foreground',
  default: 'bg-default/60 text-default-foreground',
}

async function callWsApi(action: string) {
  const res = await fetch('/api/ws', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  })
  return res.json()
}

function SnapshotCard({
  icon: Icon,
  label,
  value,
  hint,
  tone = 'default',
  chipLabel,
}: {
  icon: LucideIcon
  label: string
  value: string
  hint: string
  tone?: StatusTone
  chipLabel?: string
}) {
  return (
    <div className="workbench-card-hover flex flex-col gap-3 rounded-3xl border border-border/60 bg-surface p-5 shadow-surface">
      <div className="flex items-start justify-between gap-3">
        <span className={cn('inline-flex size-10 items-center justify-center rounded-2xl', TONE_ICON[tone])}>
          <Icon className="size-5" />
        </span>
        {chipLabel && (
          <span className={cn('rounded-full px-2.5 py-1 text-[11px] font-medium', TONE_CHIP[tone])}>
            {chipLabel}
          </span>
        )}
      </div>
      <div>
        <p className="text-xs font-medium text-muted">{label}</p>
        <p className={cn('mt-1 text-xl font-semibold tracking-tight', TONE_TEXT[tone])}>{value}</p>
        <p className="mt-1 text-xs leading-5 text-muted">{hint}</p>
      </div>
    </div>
  )
}

function CapabilityCard({
  href,
  icon: Icon,
  title,
  description,
  tone,
}: {
  href: string
  icon: LucideIcon
  title: string
  description: string
  tone: string
}) {
  return (
    <Link
      href={href}
      className="group block outline-none focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-focus"
    >
      <div className="workbench-card-hover flex h-full items-start gap-4 rounded-3xl border border-border/60 bg-surface p-5 shadow-surface group-hover:border-accent/40">
        <span className={cn('inline-flex size-11 shrink-0 items-center justify-center rounded-2xl', tone)}>
          <Icon className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground">{title}</h3>
            <ArrowUpRight className="size-4 shrink-0 text-muted transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-accent" />
          </div>
          <p className="mt-1.5 text-xs leading-5 text-muted">{description}</p>
        </div>
      </div>
    </Link>
  )
}

export default function DashboardPage() {
  const [connInfo, setConnInfo] = useState<ConnectionInfo | null>(null)
  const [loginInfo, setLoginInfo] = useState<LoginInfo | null>(null)
  const [statusInfo, setStatusInfo] = useState<StatusInfo | null>(null)
  const [versionInfo, setVersionInfo] = useState<VersionInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [apiError, setApiError] = useState<string | null>(null)
  const [channelState, setChannelState] = useState<ChannelState | null>(null)
  const [channelChecked, setChannelChecked] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const lastConnectionStatusRef = useRef<string | null>(null)

  const loadChannel = useCallback(async () => {
    try {
      const res = await fetch('/api/channel')
      const data = await res.json()
      if (data.success) {
        setChannelState(data.data)
        return data.data as ChannelState
      }
    } catch { /* ignore */ }
    return null
  }, [])

  const loadData = useCallback(async () => {
    setLoading(true)
    setApiError(null)
    try {
      const [loginRes, statusRes, versionRes] = await Promise.all([
        callWsApi('get_login_info'),
        callWsApi('get_status'),
        callWsApi('get_version_info'),
      ])
      const anyFailed = [loginRes, statusRes, versionRes].some(
        (r) => r.status === 'failed' || r.message?.includes('not connected'),
      )
      if (anyFailed) setApiError('无法获取数据 — WebSocket 未连接')
      if (loginRes?.data && loginRes.status !== 'failed') setLoginInfo(loginRes.data)
      if (statusRes?.data && statusRes.status !== 'failed') setStatusInfo(statusRes.data)
      if (versionRes?.data && versionRes.status !== 'failed') setVersionInfo(versionRes.data)
    } catch {
      setApiError('请求失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    let eventSource: EventSource | null = null
    let cancelled = false
    lastConnectionStatusRef.current = null

    const init = async () => {
      const state = await loadChannel()
      if (cancelled) return
      setChannelChecked(true)
      // 默认走 QQ 官方机器人通道，不展示 NapCat 连接状态
      if (!shouldOpenDashboardEventStream(state?.active)) {
        setLoading(false)
        return
      }

      // 仅 NapCat 面板订阅轻量连接状态，不接收无关日志广播
      eventSource = new EventSource(buildEventsStreamUrl({ channel: 'status' }))
      eventSource.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data)
          if (msg.type === 'connection_status') {
            const nextStatus = typeof msg.data?.status === 'string' ? msg.data.status : null
            const previousStatus = lastConnectionStatusRef.current
            lastConnectionStatusRef.current = nextStatus
            setConnInfo(msg.data)
            if (shouldReloadOnConnectionChange(previousStatus, nextStatus)) {
              void loadData()
            } else if (nextStatus === 'disconnected' || nextStatus === 'error') {
              setLoading(false)
              setApiError('WebSocket 未连接 — 请检查连接配置')
            }
          }
        } catch { /* ignore */ }
      }
      void loadData()
    }
    void init()
    return () => {
      cancelled = true
      eventSource?.close()
    }
  }, [loadChannel, loadData])

  const handleQqbotRefresh = async () => {
    setRefreshing(true)
    try {
      const state = await loadChannel()
      if (state?.active === 'napcat') window.location.reload()
    } finally {
      setRefreshing(false)
    }
  }

  const isConnected = connInfo?.status === 'connected'
  const isError = connInfo?.status === 'error' || connInfo?.status === 'disconnected'

  const qqbotView = getQqbotStatusView(channelState?.qqbotStatus)
  const activeChannelLabel = channelState ? getChannelLabel(channelState.active) : '检测中'
  const switcherEnabled = channelState?.switcherEnabled === true

  const snapshot = (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <SnapshotCard
        icon={Radio}
        label="当前生效通道"
        value={activeChannelLabel}
        hint={channelState ? `配置记录：${getChannelLabel(channelState.configured)}` : '正在读取 /api/channel'}
        tone={channelState?.active === 'napcat' ? 'warning' : 'success'}
        chipLabel={channelState ? '已激活' : '检测中'}
      />
      <SnapshotCard
        icon={qqbotView.tone === 'success' ? Wifi : WifiOff}
        label="QQ 官方机器人"
        value={qqbotView.label}
        hint={qqbotView.description}
        tone={qqbotView.tone}
        chipLabel={channelState?.qqbotConfigured ? '凭证就绪' : '待配置'}
      />
      <SnapshotCard
        icon={KeyRound}
        label="官方凭证"
        value={channelState?.qqbotConfigured ? '已配置' : '未配置'}
        hint="AppID 与 ClientSecret 仅保存在服务端，页面仅展示脱敏状态"
        tone={channelState?.qqbotConfigured ? 'success' : 'warning'}
        chipLabel={channelState?.qqbotConfigured ? '安全' : '需填写'}
      />
      <SnapshotCard
        icon={switcherEnabled ? ToggleRight : ToggleLeft}
        label="通道切换器"
        value={switcherEnabled ? '已开启' : '未开启'}
        hint={switcherEnabled ? '可在设置页在官方与 NapCat 间切换' : '固定使用 QQ 官方机器人单聊模式'}
        tone={switcherEnabled ? 'warning' : 'default'}
        chipLabel={switcherEnabled ? '可切换' : '已锁定'}
      />
    </div>
  )

  if (channelState?.active === 'qqbot') {
    return (
      <div className="space-y-6 animate-fade-in">
        {/* 柔和渐变 Hero 状态卡 */}
        <section className="hero-gradient rounded-[2rem] p-6 sm:p-8">
          <div className="flex flex-col gap-6 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:gap-5">
              <div className="icon-gradient inline-flex size-16 shrink-0 items-center justify-center rounded-3xl">
                <Bot className="size-8" />
              </div>
              <div className="min-w-0">
                <p className="text-xs font-medium uppercase tracking-[0.18em] text-muted">QQ 官方机器人通道</p>
                <h1 className="mt-1.5 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
                  运行概览
                </h1>
                <p className="mt-2 max-w-2xl text-sm leading-6 text-muted">
                  官方 QQ 机器人单聊模式运行中。以下为通道健康快照与常用能力入口，所有配置均通过既有服务端接口完成。
                </p>
                <div className="mt-4 flex flex-wrap items-center gap-2">
                  <Chip color={qqbotView.tone === 'default' ? 'default' : qqbotView.tone} size="md" variant="soft">
                    <span className={cn('mr-1 inline-block size-2 rounded-full', qqbotView.tone === 'success' ? 'bg-success' : qqbotView.tone === 'warning' ? 'bg-warning' : qqbotView.tone === 'danger' ? 'bg-danger' : 'bg-muted')} />
                    {qqbotView.label}
                  </Chip>
                  <Chip color={channelState.qqbotConfigured ? 'success' : 'warning'} size="md" variant="soft">
                    {channelState.qqbotConfigured ? '凭证已配置' : '凭证未配置'}
                  </Chip>
                  <Chip color={switcherEnabled ? 'warning' : 'default'} size="md" variant="soft">
                    {switcherEnabled ? '通道切换器已开启' : '联系人入口已隐藏'}
                  </Chip>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={handleQqbotRefresh}
                disabled={refreshing}
                className="inline-flex h-10 items-center gap-2 rounded-3xl border border-border/70 bg-surface/80 px-4 text-sm font-medium text-foreground transition-colors hover:bg-default disabled:opacity-60"
              >
                <RefreshCw className={cn('size-4', refreshing && 'animate-spin')} />
                刷新状态
              </button>
              <Link
                href="/settings"
                className="inline-flex h-10 items-center gap-2 rounded-3xl bg-accent px-4 text-sm font-medium text-accent-foreground shadow-sm transition-opacity hover:opacity-90"
              >
                <Settings2 className="size-4" />
                前往设置
              </Link>
            </div>
          </div>

          {channelState.qqbotStatus !== 'connected' && (
            <div className="mt-5 flex items-start gap-3 rounded-2xl border border-warning/30 bg-warning-soft/70 px-4 py-3 text-sm text-warning-soft-foreground">
              <PlugZap className="mt-0.5 size-4 shrink-0" />
              <div>
                <p className="font-medium">官方机器人当前 {qqbotView.label}</p>
                <p className="mt-0.5 text-xs opacity-80">
                  {channelState.qqbotConfigured
                    ? '请检查网络状态或稍后刷新；配置修改会触发热重载。'
                    : '请先到「系统设置 → 消息通道」填写 AppID 与 ClientSecret。'}
                </p>
              </div>
            </div>
          )}
        </section>

        {/* 健康快照网格 */}
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-foreground">健康快照</h2>
            <span className="text-xs text-muted">数据来源：/api/channel</span>
          </div>
          {snapshot}
        </section>

        {/* 模块能力卡片 */}
        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-foreground">模块能力</h2>
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            <CapabilityCard
              href="/cron"
              icon={Clock3}
              title="定时任务"
              description="单次 / 循环 / 间隔任务管理，支持启停、立即试跑与执行历史。"
              tone="bg-accent-soft text-accent-soft-foreground"
            />
            <CapabilityCard
              href="/logs"
              icon={ScrollText}
              title="实时日志"
              description="SSE 实时流查看请求、事件、系统、AI 与工具日志，可按级别筛选与导出。"
              tone="bg-success-soft text-success-soft-foreground"
            />
            <CapabilityCard
              href="/settings"
              icon={Settings2}
              title="系统设置"
              description="官方通道凭证脱敏管理、AI 聊天、语音回复、认证与日志策略。"
              tone="bg-warning-soft text-warning-soft-foreground"
            />
            {channelState.switcherEnabled && (
              <CapabilityCard
                href="/contacts"
                icon={Users}
                title="联系人 / 群管理"
                description="旧 NapCat 通道的好友、群组与成员管理能力（当前已开启切换器）。"
                tone="bg-default/70 text-default-foreground"
              />
            )}
          </div>
        </section>
      </div>
    )
  }

  // 通道状态尚未返回 / 读取失败：不展示旧 NapCat 面板
  if (!channelState) {
    if (!channelChecked || loading) {
      return <PageLoading text="正在检测通道状态..." />
    }
    return (
      <div className="space-y-4 animate-fade-in">
        <section className="hero-gradient rounded-[2rem] p-6 sm:p-8">
          <div className="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-4">
              <div className="icon-gradient inline-flex size-14 shrink-0 items-center justify-center rounded-3xl">
                <Cable className="size-7" />
              </div>
              <div>
                <p className="text-xs font-medium uppercase tracking-[0.18em] text-muted">Channel status</p>
                <h1 className="mt-1 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">运行概览</h1>
                <p className="mt-1.5 text-sm text-muted">暂时无法读取通道状态，请确认登录状态后重新加载。</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex h-10 items-center gap-2 rounded-3xl bg-accent px-4 text-sm font-medium text-accent-foreground shadow-sm transition-opacity hover:opacity-90"
            >
              <RefreshCw className="size-4" />
              重新加载
            </button>
          </div>
        </section>
      </div>
    )
  }

  // ============ 旧 NapCat 面板（仅 active === 'napcat' 时展示） ============

  return (
    <div className="space-y-6 animate-fade-in">
      {/* NapCat Hero 状态卡 */}
      <section className="hero-gradient rounded-[2rem] p-6 sm:p-8">
        <div className="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-4">
            <div className="icon-gradient inline-flex size-14 shrink-0 items-center justify-center rounded-3xl">
              <Cable className="size-7" />
            </div>
            <div>
              <p className="text-xs font-medium uppercase tracking-[0.18em] text-muted">NapCat 兼容接入通道</p>
              <h1 className="mt-1 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">运行概览</h1>
              <p className="mt-1.5 text-sm text-muted">NapCat 服务运行状态与连接健康度</p>
            </div>
          </div>
          <button
            type="button"
            onClick={loadData}
            disabled={loading}
            className="inline-flex h-10 items-center gap-2 rounded-3xl bg-accent px-4 text-sm font-medium text-accent-foreground shadow-sm transition-opacity hover:opacity-90 disabled:opacity-60"
          >
            <RefreshCw className={cn('size-4', loading && 'animate-spin')} />
            刷新
          </button>
        </div>
      </section>

      {snapshot}

      {/* 连接错误 / 连接中提示 */}
      {isError && (
        <div className="flex items-start gap-3 rounded-3xl border border-danger/30 bg-danger-soft/60 p-4 animate-slide-in-up">
          <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-full bg-danger-soft text-danger-soft-foreground">
            <XCircle className="size-5" />
          </span>
          <div>
            <p className="font-medium text-danger">连接失败</p>
            <p className="text-sm text-muted">无法连接到 WebSocket 服务器</p>
          </div>
        </div>
      )}

      {connInfo?.status === 'connecting' && (
        <div className="flex items-start gap-3 rounded-3xl border border-warning/30 bg-warning-soft/60 p-4 animate-slide-in-up">
          <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-full bg-warning-soft text-warning-soft-foreground">
            <RefreshCw className="size-5 animate-spin" />
          </span>
          <div>
            <p className="font-medium text-warning">正在连接...</p>
            <p className="text-sm text-muted">正在尝试连接到 NapCat 服务</p>
          </div>
        </div>
      )}

      {/* 旧 NapCat 状态面板（仅在 NapCat 通道时展示） */}
      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-foreground">NapCat 连接面板</h2>
        {loading && !connInfo ? (
          <div className="grid gap-4 md:grid-cols-2">
            <DashboardCardSkeleton />
            <DashboardCardSkeleton />
            <DashboardCardSkeleton />
            <DashboardCardSkeleton />
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {/* Connection Card */}
            <div className="workbench-card-hover rounded-3xl border border-border/60 bg-surface p-6 shadow-surface">
              <div className="mb-4 flex items-center gap-3">
                <span className={cn('inline-flex size-11 items-center justify-center rounded-2xl', isConnected ? 'bg-success-soft text-success-soft-foreground' : 'bg-danger-soft text-danger-soft-foreground')}>
                  {isConnected ? <Wifi className="size-5" /> : <WifiOff className="size-5" />}
                </span>
                <div>
                  <h3 className="text-xs font-medium text-muted">连接状态</h3>
                  <p className={cn('text-lg font-semibold', isConnected ? 'text-success' : 'text-danger')}>
                    {isConnected ? '已连接' : connInfo?.status === 'connecting' ? '连接中' : '未连接'}
                  </p>
                </div>
              </div>
              <div className="space-y-1.5 text-sm text-muted">
                {connInfo?.connectedAt && <p>连接时间：{new Date(connInfo.connectedAt).toLocaleString('zh-CN')}</p>}
                <p>重连次数：{connInfo?.reconnectCount || 0}</p>
              </div>
            </div>

            {/* Login Card */}
            <div className="workbench-card-hover rounded-3xl border border-border/60 bg-surface p-6 shadow-surface">
              <div className="mb-4 flex items-center gap-3">
                <span className="inline-flex size-11 items-center justify-center rounded-2xl bg-accent-soft text-accent-soft-foreground">
                  <UserRound className="size-5" />
                </span>
                <div>
                  <h3 className="text-xs font-medium text-muted">登录信息</h3>
                  {loginInfo ? (
                    <p className="text-lg font-semibold text-foreground">{loginInfo.nickname}</p>
                  ) : (
                    <p className="text-muted">未获取</p>
                  )}
                </div>
              </div>
              {loginInfo && <p className="text-sm text-muted">QQ 号：{loginInfo.user_id}</p>}
            </div>

            {/* Status Card */}
            <div className="workbench-card-hover rounded-3xl border border-border/60 bg-surface p-6 shadow-surface">
              <div className="mb-4 flex items-center gap-3">
                <span className={cn('inline-flex size-11 items-center justify-center rounded-2xl', statusInfo?.online ? 'bg-success-soft text-success-soft-foreground' : 'bg-danger-soft text-danger-soft-foreground')}>
                  {statusInfo?.online ? <CheckCircle2 className="size-5" /> : <XCircle className="size-5" />}
                </span>
                <div>
                  <h3 className="text-xs font-medium text-muted">运行状态</h3>
                  <p className="text-lg font-semibold text-foreground">{statusInfo?.online ? '在线' : '离线'}</p>
                </div>
              </div>
              <p className="text-sm text-muted">状态：{statusInfo?.good ? '正常' : '异常'}</p>
            </div>

            {/* Version Card */}
            <div className="workbench-card-hover rounded-3xl border border-border/60 bg-surface p-6 shadow-surface">
              <div className="mb-4 flex items-center gap-3">
                <span className="inline-flex size-11 items-center justify-center rounded-2xl bg-accent-soft text-accent-soft-foreground">
                  <Package className="size-5" />
                </span>
                <div>
                  <h3 className="text-xs font-medium text-muted">版本信息</h3>
                  {versionInfo ? (
                    <p className="text-lg font-semibold text-foreground">{versionInfo.app_version}</p>
                  ) : (
                    <p className="text-muted">未获取</p>
                  )}
                </div>
              </div>
              {versionInfo && (
                <div className="space-y-1 text-sm text-muted">
                  <p>应用：{versionInfo.app_name}</p>
                  <p>协议：{versionInfo.protocol_version}</p>
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {apiError && isConnected && (
        <div className="flex items-start gap-3 rounded-3xl border border-warning/30 bg-warning-soft/60 p-4 text-sm text-warning-soft-foreground animate-fade-in">
          <Activity className="mt-0.5 size-4 shrink-0" />
          <p>{apiError}</p>
        </div>
      )}
    </div>
  )
}
