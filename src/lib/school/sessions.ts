// src/lib/school/sessions.ts
// 登录凭证存储（school_sessions，按 QQ 号）+ 懒刷新编排。
// 风控约束：只在无凭证或明确 CREDENTIAL_EXPIRED 时登录；CAPTCHA/账密错误绝不重试；
// 同用户并发登录用 Promise 互斥合并，避免双 login 互踢会话。

import { db } from '@/lib/db'
import { CookieJar } from './cas/http'
import { StageError } from './cas/errors'
import { credentialFromJar, jarFromCredential, type CsustCredential } from './cas/credential'
import { login } from './cas/auth'

export function getSession(userId: string, school: string): CsustCredential | null {
  const row = db.prepare('SELECT credential, saved_at FROM school_sessions WHERE user_id = ? AND school = ?')
    .get(userId, school) as { credential: string; saved_at: number } | undefined
  if (!row) return null
  try {
    const parsed = JSON.parse(row.credential) as CsustCredential
    return parsed?.cookies ? parsed : null
  } catch {
    return null
  }
}

export function saveSession(userId: string, school: string, credential: CsustCredential): void {
  const now = Date.now()
  db.prepare(
    `INSERT INTO school_sessions (user_id, school, credential, saved_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, school) DO UPDATE SET credential = ?, saved_at = ?, updated_at = ?`,
  ).run(userId, school, JSON.stringify(credential), now, now, JSON.stringify(credential), now, now)
}

export function deleteSession(userId: string, school: string): void {
  db.prepare('DELETE FROM school_sessions WHERE user_id = ? AND school = ?').run(userId, school)
}

// ---- 按用户互斥的登录 ----
// 单校假设：互斥键仅含 userId。当前仅 'csust' 一校无影响；未来多校需改为
// per-user 登录队列（跨校串行防互踢）+ 按 (userId, school) 持久化，而非简单加 school 进键。
const loginInflight = new Map<string, Promise<CsustCredential>>()

async function loginAndSave(userId: string, school: string, creds: { username: string; password: string }): Promise<CsustCredential> {
  const inflight = loginInflight.get(userId)
  if (inflight) return inflight
  const p = (async () => {
    const jar = await login(creds.username, creds.password)
    const credential = credentialFromJar(jar, creds.username)
    saveSession(userId, school, credential)
    return credential
  })().finally(() => loginInflight.delete(userId))
  loginInflight.set(userId, p)
  return p
}

/**
 * 凭证懒刷新：无凭证先登录；fn 抛 CREDENTIAL_EXPIRED 时重登并重放一次。
 * CAPTCHA_REQUIRED / LOGIN_FAILED / 网络错误原样上抛，绝不自动重试登录。
 */
export async function withValidCredential<T>(
  userId: string,
  school: string,
  creds: { username: string; password: string },
  fn: (jar: CookieJar) => Promise<T>,
): Promise<T> {
  let jar: CookieJar | null = null
  let stored = getSession(userId, school)
  // /set-config 换绑到不同学号后，旧学生会话不能再用（可能导入错误学生的课表）
  if (stored && stored.user && creds.username && stored.user !== creds.username) {
    deleteSession(userId, school)
    stored = null
  }
  if (stored) jar = jarFromCredential(stored).jar
  if (!jar) jar = jarFromCredential(await loginAndSave(userId, school, creds)).jar
  try {
    return await fn(jar)
  } catch (e) {
    if (e instanceof StageError && e.stage === 'CREDENTIAL_EXPIRED') {
      jar = jarFromCredential(await loginAndSave(userId, school, creds)).jar
      return await fn(jar)
    }
    throw e
  }
}
