/** 凭证存储与懒刷新单测（mock 登录 + 内存库） */
import Database from 'better-sqlite3'
import { describe, it, expect, vi, beforeEach } from 'vitest'

;(globalThis as unknown as { __db?: Database.Database }).__db = new Database(':memory:')

import { initDatabase } from '@/lib/db'
import { CookieJar } from '@/lib/school/cas/http'
import { StageError } from '@/lib/school/cas/errors'
import { getSession, saveSession, withValidCredential } from '@/lib/school/sessions'

initDatabase()

const CREDS = { username: 'u1', password: 'pw' }
const SCHOOL = 'csust'

// mock 登录：默认成功，返回装了一个 cookie 的 jar
const loginMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/school/cas/auth', () => ({ login: loginMock }))

import { login } from '@/lib/school/cas/auth' // mock 后的引用

function okJar(name = 't1'): CookieJar {
  const jar = new CookieJar()
  jar.map.set(`vpn.csust.edu.cn|access_token`, name)
  return jar
}

beforeEach(() => {
  loginMock.mockReset()
  loginMock.mockImplementation(async () => okJar())
  initDatabase()
  ;(globalThis as unknown as { __db?: Database.Database }).__db!.exec('DELETE FROM school_sessions')
})

describe('getSession / saveSession', () => {
  it('存取往返，未存返回 null', () => {
    expect(getSession('u1', SCHOOL)).toBeNull()
    saveSession('u1', SCHOOL, { user: 'u1', saved_at: 't', cookies: [['a|b', 'c']] })
    expect(getSession('u1', SCHOOL)?.cookies).toEqual([['a|b', 'c']])
  })
})

describe('withValidCredential 懒刷新', () => {
  it('无凭证 → 登录 → 入库 → 执行', async () => {
    const r = await withValidCredential('u1', SCHOOL, CREDS, async (jar) => jar.header('https://vpn.csust.edu.cn/'))
    expect(r).toBe('access_token=t1')
    expect(loginMock).toHaveBeenCalledTimes(1)
    expect(getSession('u1', SCHOOL)).not.toBeNull()
  })

  it('有凭证直接用（不登录）', async () => {
    saveSession('u1', SCHOOL, { user: 'u1', saved_at: 't', cookies: [['vpn.csust.edu.cn|access_token', 'cached']] })
    const r = await withValidCredential('u1', SCHOOL, CREDS, async (jar) => jar.header('https://vpn.csust.edu.cn/'))
    expect(r).toBe('access_token=cached')
    expect(loginMock).not.toHaveBeenCalled()
  })

  it('凭证过期 → 重登 → 重放一次成功', async () => {
    saveSession('u1', SCHOOL, { user: 'u1', saved_at: 't', cookies: [['vpn.csust.edu.cn|access_token', 'old']] })
    let calls = 0
    const r = await withValidCredential('u1', SCHOOL, CREDS, async (jar) => {
      calls++
      if (calls === 1) throw new StageError('CREDENTIAL_EXPIRED', '过期')
      return jar.header('https://vpn.csust.edu.cn/')
    })
    expect(r).toBe('access_token=t1')
    expect(loginMock).toHaveBeenCalledTimes(1)
    expect(calls).toBe(2)
  })

  it('重放再过期 → 原样上抛（不再第二次重登）', async () => {
    saveSession('u1', SCHOOL, { user: 'u1', saved_at: 't', cookies: [['k', 'v']] })
    const fn = vi.fn(async () => { throw new StageError('CREDENTIAL_EXPIRED', '还是过期') })
    await expect(withValidCredential('u1', SCHOOL, CREDS, fn)).rejects.toThrow(StageError)
    expect(loginMock).toHaveBeenCalledTimes(1)
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('登录遇 CAPTCHA_REQUIRED → 原样上抛且不入库', async () => {
    loginMock.mockRejectedValue(new StageError('CAPTCHA_REQUIRED', '风控'))
    const err = await withValidCredential('u1', SCHOOL, CREDS, async () => 'x').catch((e) => e)
    expect(err.stage).toBe('CAPTCHA_REQUIRED')
    expect(loginMock).toHaveBeenCalledTimes(1)
    expect(getSession('u1', SCHOOL)).toBeNull()
  })

  it('换绑学号：旧会话被弃用并重新登录', async () => {
    saveSession('u1', SCHOOL, { user: 'oldstu', saved_at: 't', cookies: [['k', 'v']] })
    const r = await withValidCredential(
      'u1', SCHOOL, { username: 'newstu', password: 'pw' },
      async (jar) => jar.header('https://vpn.csust.edu.cn/'),
    )
    expect(loginMock).toHaveBeenCalledTimes(1) // 旧会话弃用 → 走登录
    expect(r).toBe('access_token=t1') // fn 收到的是新登录的 jar
    expect(getSession('u1', SCHOOL)?.user).toBe('newstu')
  })

  it('并发同用户只登录一次（互斥合并）', async () => {
    loginMock.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20))
      return okJar('conc')
    })
    const [a, b] = await Promise.all([
      withValidCredential('u1', SCHOOL, CREDS, async (jar) => jar.header('https://vpn.csust.edu.cn/')),
      withValidCredential('u1', SCHOOL, CREDS, async (jar) => jar.header('https://vpn.csust.edu.cn/')),
    ])
    expect(loginMock).toHaveBeenCalledTimes(1)
    expect(a).toBe('access_token=conc')
    expect(b).toBe('access_token=conc')
  })
})
