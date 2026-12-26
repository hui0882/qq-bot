// src/components/theme-switcher.tsx
'use client'

import { useEffect, useState } from 'react'
import { useTheme } from 'next-themes'
import { Monitor, Moon, Sun } from 'lucide-react'
import { cn } from '@/lib/utils'
import { normalizeThemeChoice, THEME_OPTIONS, type ThemeChoice } from '@/lib/ui/theme'

const THEME_ICONS: Record<ThemeChoice, typeof Sun> = {
  light: Sun,
  dark: Moon,
  system: Monitor,
}

/** 浅色 / 暗色 / 跟随系统 三态主题切换（HeroUI 语义色胶囊） */
export function ThemeSwitcher({ className }: { className?: string }) {
  const [mounted, setMounted] = useState(false)
  const { theme, setTheme } = useTheme()

  useEffect(() => {
    setMounted(true)
  }, [])

  const activeTheme: ThemeChoice = mounted ? normalizeThemeChoice(theme) : 'system'

  return (
    <div
      role="group"
      aria-label="主题切换"
      className={cn(
        'inline-flex items-center gap-0.5 rounded-full border border-border/60 bg-default/50 p-1',
        className,
      )}
    >
      {THEME_OPTIONS.map((option) => {
        const Icon = THEME_ICONS[option.value]
        const isActive = mounted && activeTheme === option.value
        return (
          <button
            key={option.value}
            type="button"
            title={option.label}
            aria-label={option.label}
            aria-pressed={isActive}
            onClick={() => setTheme(option.value)}
            className={cn(
              'inline-flex size-7 items-center justify-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
              isActive
                ? 'bg-surface text-foreground shadow-surface'
                : 'text-muted hover:bg-default hover:text-foreground',
            )}
          >
            <Icon className="size-3.5" />
          </button>
        )
      })}
    </div>
  )
}
