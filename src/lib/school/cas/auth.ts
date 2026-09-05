// src/lib/school/cas/auth.ts
// 登录模块: 金智 CAS 统一身份认证 + WebVPN(EnUES 网关) 会话 + 教务会话。
//
// 登录链路（实测详见 docs/DEVLOG-schedule.md）:
//   1) 直连 CAS（authserver.csust.edu.cn，密码 AES 加密，正常无需验证码），
//      service 指向 WebVPN 回调 → 拿到 WebVPN 会话 Cookie access_token
//   2) WebVPN 代理内二次 CAS（service=xk.csust.edu.cn/sso.jsp）→ ticket 弹入教务
//
// 重试策略: 失败立即重试，最多 3 次；3 次仍失败 → LOGIN_FAILED（账密错误则明确提示）。
// 需要验证码（风控）与网络不可达不重试，直接返回对应错误。
//
// 移植自 docs/script/csust/lib/cas.js，行为保持等价。

import { createCipheriv } from 'node:crypto'

import { CookieJar, request, fetchOnce, followChain, textOf, debugLog } from './http'
import { StageError, stageOf } from './errors'

export const CAS_BASE = 'https://authserver.csust.edu.cn'
export const VPN_BASE = 'https://vpn.csust.edu.cn'
// AES(host) 详见 lib/http 同规则
export const CAS_VPNHEX = 'b9fbab94ec37584ef499d74673ec2c940949105c7b30eca147702d9482299f99'
const XK_VPNHEX = '505c0e70383db2ebb7035169513d1ffa'
export const XK_VPN = (p: string): string => `${VPN_BASE}/http/webvpn${XK_VPNHEX}${p}`
export const VPN_CAS_CALLBACK = 'https://vpn.csust.edu.cn:443/enclient/api/users/auth/cas/callback'

// CAS 密码加密用的随机字符串表（与 authserver 页面 encrypt.js 一致）
const AES_CHARS = 'ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678'

const randStr = (n: number): string =>
  Array.from({ length: n }, () => AES_CHARS[Math.floor(Math.random() * AES_CHARS.length)]).join('')

/** 金智 CAS 密码加密（AES-128-CBC-PKCS7，明文=随机64字符+密码，key=salt，iv=随机16字符） */
export function encryptCasPassword(password: string, salt: string | null): string {
  if (!salt) return password // 盐为空时按官方 encrypt.js 逻辑明文提交
  // key 归一到 16 字节：真实 CAS 的 pwdEncryptSalt 恒为 16 字符（与原 JS 逐字节一致）；
  // 非 16 字节时按官方 encrypt.js 的 CryptoJS WordArray 语义右侧补 0（超长截断），
  // 避免 node:crypto 对 aes-128-cbc 短 key 抛 Invalid key length。
  const key = Buffer.alloc(16)
  Buffer.from(salt.trim(), 'utf8').copy(key)
  const iv = Buffer.from(randStr(16), 'utf8')
  const plain = Buffer.from(randStr(64) + password, 'utf8')
  const cipher = createCipheriv('aes-128-cbc', key, iv)
  return Buffer.concat([cipher.update(plain), cipher.final()]).toString('base64')
}

// ---------------------------------------------------------------------------
// 登录态特征
// ---------------------------------------------------------------------------

export const isEduLoginPage = (html: string): boolean => html.includes('请输入账号')
export const isCasLoginPage = (html: string): boolean =>
  html.includes('统一身份认证') && html.includes('pwdEncryptSalt')
export const isEduErrorPage = (html: string): boolean =>
  html.includes('用户没有登录') || html.includes('出错页面')

/** 是否账密错误（CAS 的 showErrorTip 提示）——这类错误重试无意义，立即返回 */
function isBadCredentialMessage(msg: unknown): boolean {
  return /密码错误|账号或密码|用户名或密码|用户不存在|账号不存在/.test(String(msg || ''))
}

/** 用真实请求验证教务会话是否有效 */
export async function verifyEduSession(jar: CookieJar): Promise<boolean> {
  try {
    const page = await request(jar, 'verify-session', XK_VPN('/sso.jsp'), {}, 12)
    const html = await textOf(page.res)
    return html.includes('教学一体化服务平台') && !isEduLoginPage(html)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// 第 1 步: 直连 CAS（service=WebVPN 回调）换取 access_token
// ---------------------------------------------------------------------------

async function casForVpnToken(jar: CookieJar, user: string, pass: string): Promise<void> {
  const loginUrl = `${CAS_BASE}/authserver/login?service=${encodeURIComponent(VPN_CAS_CALLBACK)}`

  const page = await fetchOnce(jar, 'cas-login-page', loginUrl, { headers: { Accept: 'text/html' } })
  const html = await textOf(page)
  const salt = (html.match(/pwdEncryptSalt[\s\S]{0,80}?value="([^"]+)"/) || [])[1]
  const execution = (html.match(/name="execution"\s+value="([^"]+)"/) || [])[1]
  if (!salt || !execution) throw new StageError('LOGIN_FAILED', 'CAS 登录页解析失败（无 salt/execution）')

  const cap = await fetchOnce(
    jar,
    'cas-check-captcha',
    `${CAS_BASE}/authserver/checkNeedCaptcha.htl?username=${encodeURIComponent(user)}&_=${Date.now()}`,
  )
  if (/"isNeed"\s*:\s*true/.test(await textOf(cap))) {
    throw new StageError(
      'CAPTCHA_REQUIRED',
      'CAS 登录需要验证码（连续失败或登录过多触发风控），请等待约 10-30 分钟后重试',
    )
  }

  const post = await fetchOnce(jar, 'cas-login-post', loginUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: CAS_BASE, Referer: loginUrl },
    body: new URLSearchParams({
      username: user,
      password: encryptCasPassword(pass, salt),
      captcha: '',
      _eventId: 'submit',
      cllt: 'userNameLogin',
      dllt: 'generalLogin',
      lt: '',
      execution,
    }).toString(),
  })
  if (post.status !== 302) {
    const body = await textOf(post)
    const errTip = (body.match(/id="showErrorTip"[^>]*>([^<]*)</) || [])[1] || ''
    if (body.includes('验证码'))
      throw new StageError(
        'CAPTCHA_REQUIRED',
        'CAS 登录返回验证码错误（风控触发，密码错误后也会出现），请确认密码无误后约 10-30 分钟再试，或先用浏览器登录一次',
      )
    throw new StageError(
      'LOGIN_FAILED',
      `CAS 登录未成功: ${errTip || body.replace(/\s+/g, ' ').slice(0, 120) || '无 302 重定向'}`,
    )
  }

  await followChain(jar, 'vpn-cas-callback', post.headers.get('location') as string, 8)
  if (!jar.has('vpn.csust.edu.cn', 'access_token')) {
    throw new StageError('LOGIN_FAILED', 'WebVPN 未下发 access_token（回调异常，可能与其他客户端登录冲突）')
  }
}

// ---------------------------------------------------------------------------
// 第 2 步: WebVPN 代理内二次 CAS（service=xk/sso.jsp），ticket 弹入教务
// ---------------------------------------------------------------------------

async function casInsideVpnForEdu(jar: CookieJar, user: string, pass: string): Promise<void> {
  const service = 'http://xk.csust.edu.cn/sso.jsp'
  // 关键: GET 与 POST 必须使用完全相同的 URL（含 query），代理按完整 URL 维护上游会话
  const casLoginUrl = `${VPN_BASE}/https/webvpn${CAS_VPNHEX}/authserver/login?service=${encodeURIComponent(service)}`

  const page = await request(jar, 'vpn-cas-page', casLoginUrl)
  const html = await textOf(page.res)
  const salt = (html.match(/pwdEncryptSalt[\s\S]{0,80}?value="([^"]+)"/) || [])[1]
  const execution = (html.match(/name="execution"\s+value="([^"]+)"/) || [])[1]
  if (!salt || !execution) throw new StageError('LOGIN_FAILED', 'WebVPN 内 CAS 登录页解析失败')

  const post = await fetchOnce(jar, 'vpn-cas-post', casLoginUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: VPN_BASE, Referer: casLoginUrl },
    body: new URLSearchParams({
      username: user,
      password: encryptCasPassword(pass, salt),
      captcha: '',
      _eventId: 'submit',
      cllt: 'userNameLogin',
      dllt: 'generalLogin',
      lt: '',
      execution,
    }).toString(),
  })
  if (post.status !== 302) {
    const body = await textOf(post)
    const errTip = (body.match(/id="showErrorTip"[^>]*>([^<]*)</) || [])[1] || ''
    const detail =
      errTip ||
      (body.includes('哎呦') || body.includes('出错') ? '代理上游会话丢失' : body.replace(/\s+/g, ' ').slice(0, 120))
    throw new StageError('LOGIN_FAILED', `教务登录未成功: ${detail || '无 ticket 重定向'}`)
  }

  await followChain(jar, 'edu-ticket-chain', post.headers.get('location') as string, 14)

  const home = await request(jar, 'edu-home', XK_VPN('/sso.jsp'))
  const homeHtml = await textOf(home.res)
  if (isEduLoginPage(homeHtml) || !homeHtml.includes('教学一体化服务平台')) {
    throw new StageError('LOGIN_FAILED', '教务会话未建立（sso.jsp 未进入主页）')
  }
}

// ---------------------------------------------------------------------------
// 登录入口: 立即重试，最多 3 次；账密错误/验证码/网络错误不重试直接返回
// ---------------------------------------------------------------------------

/** 登录完成（WebVPN + 教务会话就绪）的 CookieJar */
export async function login(user: string, pass: string): Promise<CookieJar> {
  let lastErr: unknown
  for (let attempt = 1; attempt <= 3; attempt++) {
    const jar = new CookieJar() // 每次全新 Cookie，避免残留会话干扰
    try {
      await casForVpnToken(jar, user, pass)
      await casInsideVpnForEdu(jar, user, pass)
      return jar
    } catch (e) {
      lastErr = e
      const stage = stageOf(e)
      const msg = String((e as { message?: unknown })?.message || '')
      // 这三类重试没有意义，立即上抛
      if (stage === 'CAPTCHA_REQUIRED') throw e
      if (stage === 'NETWORK_UNREACHABLE') throw e
      if (e instanceof StageError && isBadCredentialMessage(msg)) {
        throw new StageError('LOGIN_FAILED', '登录失败: 账号或密码错误')
      }
      debugLog(`登录第 ${attempt} 次失败: ${msg}`)
      // 否则立即重试（不等待）
    }
  }
  const stage = stageOf(lastErr)
  if (stage === 'CAPTCHA_REQUIRED' || stage === 'NETWORK_UNREACHABLE') throw lastErr
  throw new StageError(
    'LOGIN_FAILED',
    `登录异常（已重试 3 次）: ${(lastErr as { message?: unknown })?.message || String(lastErr)}`,
  )
}
