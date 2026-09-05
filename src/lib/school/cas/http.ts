// src/lib/school/cas/http.ts
// HTTP 基础设施: CookieJar、带超时/手动重定向的 fetch、调试转储。
// 所有模块共享；DEBUG 由环境变量 CSUST_DEBUG=1 开启。
// 移植自 docs/script/csust/lib/http.js，行为保持等价。

import { writeFileSync } from 'node:fs'

export const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
export const TIMEOUT_MS = 15000 // 每个请求 15s 超时
export const DEBUG = process.env.CSUST_DEBUG === '1'

let debugSeq = 0
export async function debugDump(label: string, res: Response): Promise<void> {
  if (!DEBUG) return
  try {
    const body = await res.clone().text()
    const file = `/tmp/csust_debug_${String(++debugSeq).padStart(2, '0')}_${label.replace(/[^a-zA-Z0-9_-]/g, '_')}.html`
    writeFileSync(file, body)
    console.warn(`[debug] ${label} -> ${file} (${body.length} bytes)`)
  } catch {
    /* ignore */
  }
}

export function debugLog(...args: unknown[]): void {
  if (!DEBUG) return
  console.warn('[debug] ' + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * CookieJar（多域名，key = host|name 精确匹配）。
 * 可序列化为 [["host|name","value"],...] 数组，用于登录凭证的传输/存储。
 */
export class CookieJar {
  map: Map<string, string>

  constructor() {
    this.map = new Map()
  }

  absorb(res: Response, urlStr: string): void {
    let host: string
    try {
      host = new URL(urlStr).hostname
    } catch {
      return
    }
    const setCookies =
      typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    for (const sc of setCookies) {
      const pair = sc.split(';')[0]
      const idx = pair.indexOf('=')
      if (idx <= 0) continue
      const name = pair.slice(0, idx).trim()
      const val = pair.slice(idx + 1).trim()
      const expired = /max-age=0/i.test(sc) || /expires=Thu, 01 Jan 1970/i.test(sc)
      if (expired && !val) this.map.delete(`${host}|${name}`)
      else this.map.set(`${host}|${name}`, val)
    }
  }

  header(urlStr: string): string {
    let host: string
    try {
      host = new URL(urlStr).hostname
    } catch {
      return ''
    }
    return [...this.map]
      .filter(([k]) => k.startsWith(host + '|'))
      .map(([k, v]) => `${k.slice(host.length + 1)}=${v}`)
      .join('; ')
  }

  has(host: string, name: string): boolean {
    return this.map.has(`${host}|${name}`)
  }
}

/**
 * 发起请求（手动重定向），返回最终响应。
 * 注意：重定向超限抛出的裸 Error（文案「请求重定向次数超限」）被电费模块用于识别瞬态闭环，不可改动。
 */
export async function request(
  jar: CookieJar,
  label: string,
  url: string,
  opts: RequestInit = {},
  maxHops = 14,
): Promise<{ res: Response; finalUrl: string; hops: number }> {
  let cur = url
  let res: Response
  for (let i = 0; i <= maxHops; i++) {
    res = await fetch(cur, {
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...opts,
      headers: { 'User-Agent': UA, Cookie: jar.header(cur), ...(opts.headers || {}) },
    })
    jar.absorb(res, cur)
    if (DEBUG) await debugDump(label, res)
    const loc = res.headers.get('location')
    if (res.status !== 301 && res.status !== 302 && res.status !== 303 && res.status !== 307 && res.status !== 308) {
      return { res, finalUrl: cur, hops: i }
    }
    if (i === maxHops) throw new Error(`请求重定向次数超限: ${label} ${cur}`)
    cur = new URL(loc as string, cur).toString()
  }
  throw new Error(`请求失败: ${label}`)
}

/** 单次请求（不跟随重定向），用于需要检查 302 Location 的场景 */
export async function fetchOnce(
  jar: CookieJar,
  label: string,
  url: string,
  opts: RequestInit = {},
): Promise<Response> {
  const res = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    ...opts,
    headers: { 'User-Agent': UA, Cookie: jar.header(url), ...(opts.headers || {}) },
  })
  jar.absorb(res, url)
  if (DEBUG) await debugDump(label, res)
  return res
}

/** 从 startUrl 开始跟随重定向链（GET 语义，不抛异常，由调用方按状态判断结果） */
export async function followChain(
  jar: CookieJar,
  label: string,
  startUrl: string,
  maxHops = 12,
): Promise<{ res: Response | null; finalUrl: string }> {
  let cur = startUrl
  let res: Response | null = null
  for (let i = 0; i < maxHops; i++) {
    res = await fetch(cur, {
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'User-Agent': UA, Cookie: jar.header(cur) },
    })
    jar.absorb(res, cur)
    if (DEBUG) await debugDump(label, res)
    const loc = res.headers.get('location')
    if (!loc || ![301, 302, 303, 307, 308].includes(res.status)) return { res, finalUrl: cur }
    cur = new URL(loc, cur).toString()
  }
  return { res, finalUrl: cur }
}

export const textOf = async (res: Response): Promise<string> => res.text()
