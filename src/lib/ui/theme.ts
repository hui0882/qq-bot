// src/lib/ui/theme.ts
// 主题选择纯逻辑（用于主题切换按钮与单测）

export const THEME_OPTIONS = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '暗色' },
  { value: 'system', label: '跟随系统' },
] as const

export type ThemeChoice = (typeof THEME_OPTIONS)[number]['value']
export type ResolvedTheme = 'light' | 'dark'

export function normalizeThemeChoice(theme: string | null | undefined): ThemeChoice {
  return theme === 'light' || theme === 'dark' || theme === 'system' ? theme : 'system'
}

export function getThemeOptionLabel(choice: string | null | undefined): string {
  const normalized = normalizeThemeChoice(choice)
  return THEME_OPTIONS.find((option) => option.value === normalized)?.label ?? '跟随系统'
}

/** 当前实际呈现的主题（system 时以 resolvedTheme 为准，默认浅色） */
export function resolveActiveTheme(
  theme: string | null | undefined,
  resolvedTheme: string | null | undefined,
): ResolvedTheme {
  if (theme === 'light' || theme === 'dark') return theme
  return resolvedTheme === 'dark' ? 'dark' : 'light'
}
