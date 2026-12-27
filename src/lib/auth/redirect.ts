// src/lib/auth/redirect.ts

export const DEFAULT_POST_LOGIN_PATH = '/dashboard'

const INTERNAL_ORIGIN = 'https://napcat.invalid'
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/

/**
 * 规范化登录后的回跳目标。
 * 仅接受站内单斜杠开头的相对路径，其余一律回退到 /dashboard，防止开放重定向。
 */
export function normalizePostLoginPath(value: string | null | undefined): string {
  if (typeof value !== 'string') return DEFAULT_POST_LOGIN_PATH

  const target = value.trim()
  if (
    !target ||
    target === '/' ||
    !target.startsWith('/') ||
    target.startsWith('//') ||
    target.includes('\\') ||
    CONTROL_CHARACTERS.test(target)
  ) {
    return DEFAULT_POST_LOGIN_PATH
  }

  try {
    const resolved = new URL(target, INTERNAL_ORIGIN)
    if (
      resolved.origin !== INTERNAL_ORIGIN ||
      resolved.pathname.startsWith('//') ||
      resolved.pathname === '/'
    ) {
      return DEFAULT_POST_LOGIN_PATH
    }

    return `${resolved.pathname}${resolved.search}${resolved.hash}`
  } catch {
    return DEFAULT_POST_LOGIN_PATH
  }
}
