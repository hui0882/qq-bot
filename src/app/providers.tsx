// src/app/providers.tsx
'use client'

import { Toast } from '@heroui/react'
import { ThemeProvider as NextThemesProvider } from 'next-themes'

/**
 * 客户端主题底座：
 * - next-themes：attribute="class"、defaultTheme="system"、enableSystem，支持浅 / 暗 / 跟随系统
 * - 挂载全局 Toast.Provider（top 居中），供 cron / logs / settings 的 Toast 反馈使用
 */
export function ThemeProvider({ children }: { children: React.ReactNode }) {
  return (
    <NextThemesProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      disableTransitionOnChange
    >
      <Toast.Provider placement="top" />
      {children}
    </NextThemesProvider>
  )
}
