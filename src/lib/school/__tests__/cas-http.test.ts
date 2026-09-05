/** cas/http CookieJar 与 cas/errors stageOf 单测（纯内存，不发网络请求） */
import { describe, it, expect } from 'vitest'
import { CookieJar } from '@/lib/school/cas/http'
import { StageError, stageOf } from '@/lib/school/cas/errors'

function mockRes(headers: Record<string, string | string[]>) {
  const h = new Headers()
  for (const [k, v] of Object.entries(headers)) {
    if (Array.isArray(v)) v.forEach((x) => h.append(k, x))
    else h.set(k, v)
  }
  return { headers: h } as unknown as Response
}

describe('CookieJar', () => {
  it('absorb 收集多域名 Set-Cookie，header 按 host 过滤', () => {
    const jar = new CookieJar()
    jar.absorb(
      mockRes({ 'set-cookie': ['CASTGC=abc; Path=/; HttpOnly', 'JSESSIONID=xyz; Path=/'] }),
      'https://authserver.csust.edu.cn/authserver/login',
    )
    jar.absorb(mockRes({ 'set-cookie': ['access_token=vpn1; Path=/'] }), 'https://vpn.csust.edu.cn/x')
    expect(jar.header('https://authserver.csust.edu.cn/other')).toBe('CASTGC=abc; JSESSIONID=xyz')
    expect(jar.header('https://vpn.csust.edu.cn/y')).toBe('access_token=vpn1')
    expect(jar.header('https://other.example.com/')).toBe('')
  })

  it('max-age=0 且空值删除既有 cookie', () => {
    const jar = new CookieJar()
    jar.absorb(mockRes({ 'set-cookie': ['CASTGC=abc'] }), 'https://authserver.csust.edu.cn/x')
    jar.absorb(mockRes({ 'set-cookie': ['CASTGC=; Max-Age=0'] }), 'https://authserver.csust.edu.cn/x')
    expect(jar.has('authserver.csust.edu.cn', 'CASTGC')).toBe(false)
  })

  it('has 精确匹配 host|name', () => {
    const jar = new CookieJar()
    jar.absorb(mockRes({ 'set-cookie': ['access_token=t1'] }), 'https://vpn.csust.edu.cn/x')
    expect(jar.has('vpn.csust.edu.cn', 'access_token')).toBe(true)
    expect(jar.has('vpn.csust.edu.cn', 'other')).toBe(false)
  })
})

describe('stageOf', () => {
  it('StageError 原样返回 stage', () => {
    expect(stageOf(new StageError('CAPTCHA_REQUIRED', 'x'))).toBe('CAPTCHA_REQUIRED')
    expect(stageOf(new StageError('FETCH_ERROR', 'x'))).toBe('FETCH_ERROR')
  })
  it('TimeoutError / 超时文案归类 NETWORK_UNREACHABLE', () => {
    const e = new Error('The operation was aborted due to timeout')
    e.name = 'TimeoutError'
    expect(stageOf(e)).toBe('NETWORK_UNREACHABLE')
    const en = new Error('fetch failed')
    ;(en as Error & { cause?: { code?: string } }).cause = { code: 'ENOTFOUND' }
    expect(stageOf(en)).toBe('NETWORK_UNREACHABLE')
  })
  it('未知错误归类 UNEXPECTED', () => {
    expect(stageOf(new Error('boom'))).toBe('UNEXPECTED')
  })
})
