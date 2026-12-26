// src/components/loading.tsx
// HeroUI v3 加载与骨架占位组件

import { Skeleton, Spinner } from '@heroui/react'

export function LoadingSkeleton({ className = '' }: { className?: string }) {
  return <Skeleton className={`rounded-xl ${className}`} />
}

export function PageLoading({ text = '加载中...' }: { text?: string }) {
  return (
    <div className="flex min-h-[420px] flex-col items-center justify-center gap-4 animate-fade-in">
      <Spinner size="lg" color="accent" />
      <p className="text-sm text-muted animate-pulse-soft">{text}</p>
    </div>
  )
}

export function CardSkeleton() {
  return (
    <div className="space-y-4 rounded-3xl border border-border/60 bg-surface p-6">
      <Skeleton className="h-5 w-32 rounded-lg" />
      <Skeleton className="h-4 w-full rounded-lg" />
      <Skeleton className="h-4 w-2/3 rounded-lg" />
    </div>
  )
}

export function DashboardCardSkeleton() {
  return (
    <div className="rounded-3xl border border-border/60 bg-surface p-6">
      <div className="mb-4 flex items-center gap-3">
        <Skeleton className="size-11 rounded-2xl" />
        <Skeleton className="h-5 w-28 rounded-lg" />
      </div>
      <Skeleton className="mb-2 h-8 w-36 rounded-lg" />
      <Skeleton className="h-4 w-full rounded-lg" />
    </div>
  )
}
