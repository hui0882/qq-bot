/** credential 契约 + CAS 登录分支单测（stub 全局 fetch，不发真实网络请求） */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { credentialFromJar, jarFromCredential } from '@/lib/school/cas/credential'
import { CookieJar } from '@/lib/school/cas/http'
import { login, encryptCasPassword } from '@/lib/school/cas/auth'
import { StageError } from '@/lib/school/cas/errors'

describe('credential 契约', () => {
  it('credentialFromJar → jarFromCredential 往返一致', () => {
    const jar = new CookieJar()
    jar.absorb(
      { headers: new Headers({ 'set-cookie': 'access_token=t1' }) } as unknown as Response,
      'https://vpn.csust.edu.cn/x',
    )
    const cred = credentialFromJar(jar, '202301150520')
    expect(cred.user).toBe('202301150520')
    expect(cred.cookies).toContainEqual(['vpn.csust.edu.cn|access_token', 't1'])
    const back = jarFromCredential(cred)
    expect(back.jar.header('https://vpn.csust.edu.cn/')).toBe('access_token=t1')
    expect(back.user).toBe('202301150520')
  })

  it('接受完整 login 输出（自动解包 credential 字段）与 JSON 字符串', () => {
    const full = { ok: true, credential: { user: 'u1', saved_at: 't', cookies: [['a|b', 'c']] } }
    expect(jarFromCredential(full).jar.has('a', 'b')).toBe(true)
    expect(jarFromCredential(JSON.stringify(full)).jar.has('a', 'b')).toBe(true)
  })

  it('无效凭证抛 USAGE_ERROR', () => {
    expect(() => jarFromCredential({ foo: 1 })).toThrow(StageError)
    expect(() => jarFromCredential('not-json')).toThrow(StageError)
    expect(() => jarFromCredential({ user: 'u', cookies: 'bad' })).toThrow(StageError)
  })
})

// ---------- login 分支（stub fetch） ----------
const CAS_PAGE = `<html>统一身份认证<input name="pwdEncryptSalt" value="salt123"><input name="execution" value="e1"></html>`

/** 按 URL 前缀路由的 fetch stub */
function stubFetch(routes: [string, (url: string, init?: RequestInit) => Response | Promise<Response>][]) {
  const fn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const u = String(url)
    for (const [prefix, handler] of routes) {
      if (u.includes(prefix)) return await handler(u, init)
    }
    throw new Error('stubFetch 未匹配: ' + u)
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

function htmlRes(body: string, status = 200, headers: Record<string, string> = {}) {
  return new Response(body, { status, headers })
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}) })

describe('login 分支', () => {
  it('需要验证码 → CAPTCHA_REQUIRED，不重试（fetch 次数 ≤ 2）', async () => {
    const fn = stubFetch([
      ['authserver/login', () => htmlRes(CAS_PAGE)],
      ['checkNeedCaptcha.htl', () => htmlRes('{"isNeed":true}')],
    ])
    const err = await login('u', 'p').catch((e) => e)
    expect(err).toBeInstanceOf(StageError)
    expect(err.stage).toBe('CAPTCHA_REQUIRED')
    expect(fn.mock.calls.length).toBeLessThanOrEqual(2)
  })

  it('账号或密码错误 → LOGIN_FAILED 立即返回（不重试）', async () => {
    const fn = stubFetch([
      ['authserver/login', (u, init) =>
        init?.method === 'POST'
          ? htmlRes(`<div id="showErrorTip">密码错误</div>`)
          : htmlRes(CAS_PAGE)],
      ['checkNeedCaptcha.htl', () => htmlRes('{"isNeed":false}')],
    ])
    const err = await login('u', 'p').catch((e) => e)
    expect(err).toBeInstanceOf(StageError)
    expect(err.stage).toBe('LOGIN_FAILED')
    expect(err.message).toContain('账号或密码错误')
    expect(fn.mock.calls.length).toBeLessThanOrEqual(3)
  })

  it('其他失败立即重试，3 次后 LOGIN_FAILED（已重试 3 次）', async () => {
    const fn = stubFetch([
      ['authserver/login', () => htmlRes('<html>无 salt 页面</html>')],
    ])
    const err = await login('u', 'p').catch((e) => e)
    expect(err.stage).toBe('LOGIN_FAILED')
    expect(err.message).toContain('已重试 3 次')
    expect(fn.mock.calls.length).toBeGreaterThanOrEqual(3)
  })

  it('完整登录链成功 → jar 含 vpn access_token（凭证可序列化）', async () => {
    // 注意路由前缀：WebVPN 内 CAS 登录页（webvpn{CAS_VPNHEX}/authserver/login）与
    // WebVPN 内教务主页（webvpn{XK_VPNHEX}/sso.jsp）是两条不同路径，必须分开路由，
    // 否则 GET /sso.jsp 会被 CAS 登录页规则误匹配导致「教务会话未建立」失败。
    stubFetch([
      // 第 1 步：直连 CAS（service=WebVPN 回调）。前缀带域名，避免误匹配第 2 步的
      // WebVPN 代理路径 /https/webvpn…/authserver/login（它同样含 authserver/login?service=）
      ['authserver.csust.edu.cn/authserver/login', (u, init) => {
        if (init?.method === 'POST') {
          return new Response(null, { status: 302, headers: { location: 'https://vpn.csust.edu.cn:443/enclient/api/users/auth/cas/callback?ticket=ST1' } })
        }
        return htmlRes(CAS_PAGE)
      }],
      ['checkNeedCaptcha.htl', () => htmlRes('{"isNeed":false}')],
      ['/enclient/api/users/auth/cas/callback', () => new Response(null, {
        status: 302,
        headers: { location: 'https://vpn.csust.edu.cn/portal', 'set-cookie': 'access_token=vpnTOK; Path=/' },
      })],
      ['vpn.csust.edu.cn/portal', () => htmlRes('ok')],
      // 第 2 步：WebVPN 代理内二次 CAS（GET 登录页 / POST 出 ticket）
      ['webvpn' + 'b9fbab94ec37584ef499d74673ec2c940949105c7b30eca147702d9482299f99' + '/authserver/login', (u, init) => {
        if (init?.method === 'POST') {
          return new Response(null, { status: 302, headers: { location: 'http://xk.csust.edu.cn/sso.jsp?ticket=ST2' } })
        }
        return htmlRes(CAS_PAGE)
      }],
      // ticket 弹入教务（直连 xk 域名的一跳）与教务主页（WebVPN 内 sso.jsp）
      ['xk.csust.edu.cn/sso.jsp', () =>
        new Response(null, { status: 302, headers: { location: 'https://vpn.csust.edu.cn/http/webvpn505c0e70383db2ebb7035169513d1ffa/sso.jsp' } })],
      ['webvpn505c0e70383db2ebb7035169513d1ffa/sso.jsp', () => htmlRes('<html>教学一体化服务平台 欢迎您</html>')],
    ])
    const jar = await login('u', 'p')
    expect(jar.has('vpn.csust.edu.cn', 'access_token')).toBe(true)
  })
})

describe('encryptCasPassword', () => {
  it('盐为空返回明文', () => {
    expect(encryptCasPassword('pass123', null)).toBe('pass123')
  })
  it('有盐返回与明文不同的 base64', () => {
    const out = encryptCasPassword('pass123', '0123456789abcdef')
    expect(out).not.toBe('pass123')
    expect(() => Buffer.from(out, 'base64')).not.toThrow()
  })
})
