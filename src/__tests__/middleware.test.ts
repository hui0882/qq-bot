import { describe, expect, it } from 'vitest'
import { NextRequest } from 'next/server'
import { middleware } from '../middleware'

describe('auth middleware', () => {
  it('未登录访问 / 时直接跳转 /login，避免登录后再经 / 二次跳转', () => {
    const response = middleware(new NextRequest('http://localhost:8090/'))

    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toBe('http://localhost:8090/login')
  })

  it('未登录访问受保护页面时保留站内 from 回跳目标', () => {
    const response = middleware(new NextRequest('http://localhost:8090/cron?tab=active'))

    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toBe('http://localhost:8090/login?from=%2Fcron')
  })

  it('公开登录页直接放行', () => {
    const response = middleware(new NextRequest('http://localhost:8090/login'))

    expect(response.headers.get('x-middleware-next')).toBe('1')
  })

  it('携带登录 Cookie 时放行受保护页面', () => {
    const request = new NextRequest('http://localhost:8090/dashboard', {
      headers: { cookie: 'napcat_token=test-token' },
    })

    const response = middleware(request)

    expect(response.headers.get('x-middleware-next')).toBe('1')
  })

  it('/api/test/inject 无 Cookie 也放行，不被 307 重定向（由路由自身校验 Bearer）', () => {
    const request = new NextRequest('http://localhost:8090/api/test/inject')
    const response = middleware(request)

    expect(response.status).not.toBe(307)
    expect(response.headers.get('x-middleware-next')).toBe('1')
  })
})
