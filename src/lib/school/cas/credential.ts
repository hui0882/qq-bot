// src/lib/school/cas/credential.ts
// 登录凭证（credential）的序列化与还原。
//
// 凭证 = 登录后的全部会话 Cookie，格式（login 脚本输出、查询脚本 --credential 传入、
// 适合直接存数据库的 JSON 对象）:
//   { "user": "202301150520", "saved_at": "2026-09-05T...", "cookies": [["host|name", "value"], ...] }
//
// 也接受 login 的完整输出对象（内含 credential 字段），自动解包。
// 移植自 docs/script/csust/lib/credential.js（丢弃 CLI 专用 requireCredential）。

import { CookieJar } from './http'
import { StageError } from './errors'

/** 登录凭证（可 JSON 序列化后直接落库） */
export interface CsustCredential {
  user: string
  saved_at: string
  cookies: [string, string][]
}

/** jar → 凭证对象 */
export function credentialFromJar(jar: CookieJar, user: string): CsustCredential {
  return { user, saved_at: new Date().toISOString(), cookies: [...jar.map] }
}

/** 凭证对象 → jar。接受凭证本身或 login 的完整输出（自动取 credential 字段）。 */
export function jarFromCredential(input: unknown): {
  jar: CookieJar
  user: string | null
  saved_at: string | null
} {
  let raw: unknown = input
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      throw new StageError(
        'USAGE_ERROR',
        '--credential 不是合法 JSON：请传入 login 脚本输出的 credential 对象（或其完整输出）',
      )
    }
  }
  const outer = raw as { credential?: unknown } | null | undefined
  let cred: unknown = raw
  if (outer && typeof outer === 'object' && outer.credential) cred = outer.credential

  const obj = cred as { user?: unknown; saved_at?: unknown; cookies?: unknown } | null | undefined
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.cookies)) {
    throw new StageError(
      'USAGE_ERROR',
      '凭证格式无效：应为 login 脚本输出的 credential 对象 {user, saved_at, cookies:[[k,v],...]}',
    )
  }
  const jar = new CookieJar()
  for (const pair of obj.cookies as unknown[]) {
    if (!Array.isArray(pair) || pair.length < 2) {
      throw new StageError('USAGE_ERROR', '凭证 cookies 字段格式无效（应为 [[host|name, value], ...]）')
    }
    jar.map.set(pair[0] as string, pair[1] as string)
  }
  return { jar, user: (obj.user as string) || null, saved_at: (obj.saved_at as string) || null }
}
