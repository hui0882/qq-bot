// src/components/app-shell.tsx
'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useMemo, useState } from 'react'
import {
  Bot,
  Clock3,
  LayoutDashboard,
  ScrollText,
  Settings,
  Users,
  type LucideIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { ThemeSwitcher } from '@/components/theme-switcher'
import {
  getQqbotStatusView,
  isContactsNavVisible,
  type ChannelState,
  type StatusTone,
} from '@/lib/ui/channel'

interface NavItem {
  href: string
  label: string
  icon: LucideIcon
  requiresSwitcher?: boolean
}

const NAV_ITEMS: NavItem[] = [
  { href: '/dashboard', label: '运行概览', icon: LayoutDashboard },
  { href: '/contacts', label: '联系人', icon: Users, requiresSwitcher: true },
  { href: '/logs', label: '实时日志', icon: ScrollText },
  { href: '/cron', label: '定时任务', icon: Clock3 },
  { href: '/settings', label: '系统设置', icon: Settings },
]

const TONE_CHIP: Record<StatusTone, string> = {
  success: 'bg-success-soft text-success-soft-foreground',
  warning: 'bg-warning-soft text-warning-soft-foreground',
  danger: 'bg-danger-soft text-danger-soft-foreground',
  default: 'bg-default/60 text-default-foreground',
}

const TONE_DOT: Record<StatusTone, string> = {
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
  default: 'bg-muted',
}

function ChannelStatusChip({ channel }: { channel: ChannelState | null }) {
  const loading = !channel
  const view = loading
    ? { label: '读取通道', tone: 'default' as StatusTone, description: '正在读取 QQ 官方机器人通道状态' }
    : getQqbotStatusView(channel.qqbotStatus)

  return (
    <span
      title={view.description}
      className={cn(
        'inline-flex items-center gap-2 whitespace-nowrap rounded-full px-3 py-1.5 text-xs font-medium',
        TONE_CHIP[view.tone],
      )}
    >
      <span className={cn('relative inline-flex size-2 rounded-full', TONE_DOT[view.tone])}>
        {view.tone === 'success' && (
          <span className="absolute inset-0 animate-ping rounded-full bg-success opacity-60" />
        )}
      </span>
      <span>QQ 官方 · {view.label}</span>
    </span>
  )
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const [channel, setChannel] = useState<ChannelState | null>(null)

  useEffect(() => {
    let cancelled = false

    const loadChannel = async () => {
      try {
        const res = await fetch('/api/channel')
        if (!res.ok) return
        const data = await res.json()
        if (!cancelled && data?.success && data.data) {
          setChannel(data.data as ChannelState)
        }
      } catch {
        // 保留上一次状态；失败时不改变导航可见性
      }
    }

    void loadChannel()
    const timer = window.setInterval(loadChannel, 30_000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [pathname])

  const contactsVisible = isContactsNavVisible(channel)
  const visibleNav = useMemo(
    () => NAV_ITEMS.filter((item) => !item.requiresSwitcher || contactsVisible),
    [contactsVisible],
  )

  return (
    <div className="min-h-screen">
      {/* 柔和圆角顶栏：胶囊导航 + 官方在线状态芯片 + 主题切换 */}
      <header className="sticky top-0 z-40 px-3 pt-3 sm:px-5 sm:pt-4">
        <div className="glass-topbar mx-auto flex max-w-7xl flex-col gap-3 rounded-[1.75rem] px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex items-center justify-between gap-3">
            <Link
              href="/dashboard"
              className="group inline-flex items-center gap-2.5 rounded-2xl outline-none focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-focus"
            >
              <span className="icon-gradient inline-flex size-9 items-center justify-center rounded-2xl transition-transform group-hover:-rotate-3">
                <Bot className="size-5" />
              </span>
              <span className="flex flex-col leading-tight">
                <span className="text-sm font-semibold tracking-tight text-foreground">NapCat</span>
                <span className="text-[11px] text-muted">个人智能助手工作台</span>
              </span>
            </Link>

            <div className="flex items-center gap-2 lg:hidden">
              <ChannelStatusChip channel={channel} />
              <ThemeSwitcher />
            </div>
          </div>

          <nav
            aria-label="主导航"
            className="order-3 flex items-center gap-1 overflow-x-auto rounded-full border border-border/50 bg-default/40 p-1 lg:order-none"
          >
            {visibleNav.map((item) => {
              const isActive = pathname === item.href || pathname.startsWith(`${item.href}/`)
              const Icon = item.icon
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-current={isActive ? 'page' : undefined}
                  className={cn(
                    'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-3.5 py-1.5 text-sm font-medium transition-colors',
                    isActive
                      ? 'bg-accent text-accent-foreground shadow-sm'
                      : 'text-muted hover:bg-default hover:text-foreground',
                  )}
                >
                  <Icon className="size-4" />
                  <span>{item.label}</span>
                </Link>
              )
            })}
          </nav>

          <div className="hidden items-center gap-2 lg:flex">
            <ChannelStatusChip channel={channel} />
            <ThemeSwitcher />
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-7xl px-3 py-6 sm:px-5 lg:px-6 lg:py-8">
        {children}
      </main>
    </div>
  )
}
