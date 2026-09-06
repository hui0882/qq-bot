// src/lib/school/cas/electricity-core.ts
// 电费模块: 一卡通 H5（hxyxh5.csust.edu.cn，公网可达）电量查询。
//
// 流程: 用登录凭证里的 CAS 会话（无密码）→ berserker ticket → oauth token →
//       楼栋/房间 ID（level 1/2）→ 电量（level 3, IEC）。
// 复用凭证，不再输密码；CAS 会话失效 → CREDENTIAL_EXPIRED。
// berserker 偶发重定向闭环（瞬态，docs/DEVLOG-electricity.md 有记录）自动重试 3 次。
//
// 移植自 docs/script/csust/lib/electricity-core.js，行为保持等价。

import { request, fetchOnce, textOf, debugLog, sleep } from './http'
import type { CookieJar } from './http'
import { StageError } from './errors'
import { isCasLoginPage } from './auth'

/** 电量查询结果（单位：度） */
export interface ElectricityResult {
  campus: string
  building: string
  room: string
  electricity: number
  unit: string
  raw: string
  all_amp: number | null
  used_amp: number | null
}

const H5_BASE = 'https://hxyxh5.csust.edu.cn'
/* H5 接口固定凭据（base64，来自 CSUSTKit CampusCardHelper） */
const H5_AUTH_BASIC =
  'Basic bW9iaWxlX3NlcnZpY2VfcGxhdGZvcm06bW9iaWxlX3NlcnZpY2VfcGxhdGZvcm1fc2VjcmV0'
const H5_CHARGE_BASIC = 'Basic Y2hhcmdlOmNoYXJnZV9zZWNyZXQ='
/* 校区参数（CSUSTKit Campus.swift）：金盆岭 feeitemid=468/xiaoqu_id=22，云塘 448/1 */
export const H5_CAMPUS: Record<string, { feeitemid: string; xiaoqu_id: string }> = {
  云塘校区: { feeitemid: '448', xiaoqu_id: '1' },
  金盆岭校区: { feeitemid: '468', xiaoqu_id: '22' },
}

/* 楼栋 → ID 映射表（反编译自长理星球 CampusCardHelper，docs/RESEARCH-electricity.md 3.5；
   已实测与 H5 charge 接口的 loudong_id 一致） */
export const BUILDINGS: Record<string, Record<string, string>> = {
  云塘校区: {
    '16栋A区': '471', '16栋B区': '472', '17栋': '451',
    '弘毅轩1栋A区': '141', '弘毅轩1栋B区': '148', '弘毅轩2栋A区1-6楼': '197',
    '弘毅轩2栋B区': '201', '弘毅轩2栋C区': '205', '弘毅轩2栋D区': '206',
    '弘毅轩3栋A区': '155', '弘毅轩3栋B区': '183', '弘毅轩4栋A区': '162',
    '弘毅轩4栋B区': '169', '留学生公寓': '450', '敏行轩1栋A区': '176',
    '敏行轩1栋B区': '184', '敏行轩2栋A区': '513', '敏行轩2栋B区': '520',
    '敏行轩3栋A区': '527', '敏行轩3栋B区': '528', '敏行轩4栋A区': '529',
    '敏行轩4栋B区': '530', '行健轩1栋A区': '85', '行健轩1栋B区': '92',
    '行健轩2栋A区': '99', '行健轩2栋B区': '106', '行健轩3栋A区': '113',
    '行健轩3栋B区': '120', '行健轩4栋A区': '127', '行健轩4栋B区': '134',
    '行健轩5栋A区': '57', '行健轩5栋B区': '64', '行健轩6栋A区': '71',
    '行健轩6栋B区': '78', '至诚轩1栋A区': '1', '至诚轩1栋B区': '8',
    '至诚轩2栋A区': '15', '至诚轩2栋B区': '22', '至诚轩3栋A区': '29',
    '至诚轩3栋B区': '36', '至诚轩4栋A区': '43', '至诚轩4栋B区': '50',
  },
  金盆岭校区: {
    '西苑1栋': '1', '西苑2栋': '9', '西苑3栋': '17',
    '西苑4栋': '25', '西苑5栋': '33', '西苑6栋': '41',
    '西苑7栋': '49', '西苑8栋': '57', '西苑9栋': '65',
    '西苑10栋': '74', '西苑11栋': '75', '东苑4栋': '171',
    '东苑5栋': '130', '东苑6栋': '131', '东苑9栋': '162',
    '东苑11栋': '178', '东苑12栋': '179', '东苑14栋': '132',
    '东苑15栋': '133', '南苑3栋': '94', '南苑4栋': '95',
    '南苑5栋': '96', '南苑7栋': '97', '南苑8栋': '98',
    '外教楼': '180',
  },
}

const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }

function cnToNum(s: string): number {
  if (/^\d+$/.test(s)) return Number(s)
  if (s.startsWith('十')) return 10 + (CN_NUM[s[1]] || 0)
  if (s.endsWith('十')) return (CN_NUM[s[0]] || 1) * 10
  if (s.includes('十')) {
    const [a, b] = s.split('十')
    return (CN_NUM[a] || 1) * 10 + (CN_NUM[b] || 0)
  }
  return CN_NUM[s] || NaN
}

/** 楼栋名归一化：去空白/"宿舍"/"栋"/"苑"/"轩"/"楼"/"区"，中文数字转阿拉伯 */
function normalizeBuildingName(name: string): string {
  let s = name.trim().replace(/\s+/g, '')
  s = s.replace(/宿舍|栋|苑|轩|楼|区/g, '')
  s = s.replace(/[一二三四五六七八九十]+/g, (m) => String(cnToNum(m)))
  return s.toLowerCase()
}

/** 按名称查楼栋：精确 → 归一化 → 包含；返回 { name, id }。输入问题一律 USAGE_ERROR。 */
export function findBuilding(campus: string, input: string): { name: string; id: string } {
  const table = BUILDINGS[campus]
  if (table[input]) return { name: input, id: table[input] }
  const norm = normalizeBuildingName(input)
  for (const [name, id] of Object.entries(table)) {
    if (normalizeBuildingName(name) === norm) return { name, id }
  }
  const contains = Object.entries(table).filter(
    ([name]) => name.includes(input) || normalizeBuildingName(name).includes(norm),
  )
  if (contains.length === 1) return { name: contains[0][0], id: contains[0][1] }
  if (contains.length > 1) {
    throw new StageError('USAGE_ERROR', `楼栋名有歧义：${input}，候选：${contains.map(([n]) => n).join('、')}`)
  }
  throw new StageError('USAGE_ERROR', `楼栋不在${campus}映射表中：${input}（全表见 docs/RESEARCH-electricity.md 3.5）`)
}

/** 规整校区参数："金盆岭" → "金盆岭校区"；未知校区 USAGE_ERROR */
export function normalizeCampus(input: string): string {
  if (BUILDINGS[input]) return input
  const withSuffix = (input || '').endsWith('校区') ? input : `${input}校区`
  if (BUILDINGS[withSuffix]) return withSuffix
  throw new StageError('USAGE_ERROR', `未知校区：${input}（可选：云塘校区、金盆岭校区）`)
}

// ---------------------------------------------------------------------------
// H5 授权与查询
// ---------------------------------------------------------------------------

/** H5 charge 通用查询 */
async function h5ThirdData(jar: CookieJar, token: string, params: Record<string, string>): Promise<any> {
  const resp = await request(jar, 'h5-charge', `${H5_BASE}/charge/feeitem/getThirdData`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: H5_CHARGE_BASIC,
      'synjones-auth': `bearer ${token}`,
    },
    body: new URLSearchParams({ synAccessSource: 'h5', ...params }).toString(),
  })
  const text = await textOf(resp.res)
  let data: any
  try {
    data = JSON.parse(text)
  } catch {
    throw new StageError('FETCH_ERROR', `H5 响应非 JSON：${text.slice(0, 150)}`)
  }
  if (data.code === 401) throw new StageError('CREDENTIAL_EXPIRED', '一卡通 H5 会话失效（401），请重新执行 login')
  return data
}

/** 单次 H5 授权: berserker ticket → oauth token。凭证失效（CAS 登录页）→ CREDENTIAL_EXPIRED。 */
async function h5AuthorizeOnce(jar: CookieJar): Promise<string> {
  const berserker = `${H5_BASE}/berserker-auth/cas/login/wisedu?targetUrl=${encodeURIComponent(`${H5_BASE}/plat/?name=loginTransit`)}`
  let r: Awaited<ReturnType<typeof request>>
  try {
    r = await request(jar, 'h5-berserker', berserker)
  } catch (e) {
    // berserker↔CAS 偶发弹转形成重定向闭环，属可重试的瞬态故障；
    // 真断网在连接层就会超时，不会走到这里。
    const err = e as { message?: unknown } | null | undefined
    if (/重定向次数超限/.test(String((err && err.message) || ''))) {
      throw new StageError('FETCH_ERROR', 'berserker 认证重定向闭环（偶发，可重试）')
    }
    throw e
  }
  const html = await textOf(r.res)
  let ticket: string | null = null
  try {
    ticket = new URL(r.finalUrl).searchParams.get('ticket')
  } catch {
    /* ignore */
  }
  if (!ticket) {
    const m = html.match(/ticket=([^&"']+)/)
    if (m) ticket = decodeURIComponent(decodeURIComponent(m[1]))
  }
  if (!ticket) {
    if (isCasLoginPage(html) || html.includes('请输入账号')) {
      throw new StageError('CREDENTIAL_EXPIRED', '登录凭证已过期（CAS 会话失效），请重新执行 login')
    }
    throw new StageError('FETCH_ERROR', '一卡通 H5 登录未获取到 ticket')
  }
  debugLog(`h5 ticket=${ticket.slice(0, 24)}...`)

  const tr = await fetchOnce(jar, 'h5-oauth-token', `${H5_BASE}/berserker-auth/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: H5_AUTH_BASIC },
    body: new URLSearchParams({
      username: ticket,
      password: ticket,
      grant_type: 'password',
      scope: 'all',
      loginFrom: 'h5',
      logintype: 'sso',
      device_token: 'h5',
      synAccessSource: 'h5',
    }).toString(),
  })
  const trText = await textOf(tr)
  let token: string | null = null
  try {
    token = JSON.parse(trText).access_token
  } catch {
    /* ignore */
  }
  if (!token) throw new StageError('FETCH_ERROR', `一卡通 H5 oauth token 获取失败：${trText.slice(0, 150)}`)
  debugLog(`h5 access_token=${String(token).slice(0, 24)}...`)
  return token
}

/** H5 授权（重试包装）: 凭证过期立即上抛；berserker 偶发弹转等瞬态故障重试 3 次。 */
async function h5Authorize(jar: CookieJar): Promise<string> {
  let lastErr: unknown
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await h5AuthorizeOnce(jar)
    } catch (e) {
      lastErr = e
      if (e instanceof StageError && e.stage === 'CREDENTIAL_EXPIRED') throw e
      debugLog(`h5 授权第 ${attempt} 次失败: ${(e as Error).message}`)
      if (attempt < 3) await sleep(1000)
    }
  }
  // 真正的凭证过期已在 h5AuthorizeOnce 内检测并立即上抛；能走到这里的
  // 只剩非过期瞬态故障（berserker 重定向闭环、缺 ticket、oauth 失败）。
  // 用 FETCH_ERROR，避免上层 withValidCredential 误触发完整 CAS 重登。
  throw new StageError(
    'FETCH_ERROR',
    `一卡通 H5 授权连续失败（偶发网关弹转或凭证失效），请重试一次或重新执行 login: ${(lastErr as Error).message}`,
  )
}

/**
 * H5 电量查询：楼栋 → 房间列表（level=2）→ 电量（level=3, IEC）。
 * 静态楼栋 ID 对不上时用 level=1 校区楼栋表按名称纠正。
 */
export async function queryElectricity(
  jar: CookieJar,
  campusInput: string,
  buildingInput: string,
  roomInput: string,
): Promise<ElectricityResult> {
  const campus = normalizeCampus(campusInput)
  const building = findBuilding(campus, buildingInput)
  const roomName = applyRoomPrefix(building.name, roomInput)
  const cp = H5_CAMPUS[campus]
  const token = await h5Authorize(jar)

  const listRooms = async (loudongId: string): Promise<any[]> => {
    const d = await h5ThirdData(jar, token, {
      feeitemid: cp.feeitemid,
      type: 'select',
      level: '2',
      xiaoqu_id: cp.xiaoqu_id,
      loudong_id: loudongId,
    })
    return (d.map && d.map.data) || []
  }
  let bid = building.id
  let rooms = await listRooms(bid)
  let roomHit = rooms.find((x) => x.name === roomName)

  if (!roomHit) {
    debugLog(`房间 ${roomName} 未在楼栋(bid=${bid})下找到，尝试 level=1 校准楼栋`)
    const d1 = await h5ThirdData(jar, token, { feeitemid: cp.feeitemid, type: 'select', level: '1', xiaoqu_id: cp.xiaoqu_id })
    const b = (((d1.map && d1.map.data) || []) as any[]).find((x) => x.name === building.name)
    if (b && String(b.value).split('&')[0] !== String(bid)) {
      bid = String(b.value).split('&')[0]
      rooms = await listRooms(bid)
      roomHit = rooms.find((x) => x.name === roomName)
    }
  }
  if (!roomHit) {
    throw new StageError('FETCH_ERROR', `未找到房间：${building.name} ${roomName}（该楼栋共 ${rooms.length} 间房，请检查房间号）`)
  }
  const roomId = String(roomHit.value).split('&')[0]
  debugLog(`room ${roomName} → room_id=${roomId}`)

  let power: any
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      power = await h5ThirdData(jar, token, {
        feeitemid: cp.feeitemid,
        type: 'IEC',
        level: '3',
        xiaoqu_id: cp.xiaoqu_id,
        loudong_id: bid,
        room_id: roomId,
      })
      break
    } catch (e) {
      if (attempt >= 2 || (e instanceof StageError && e.stage === 'CREDENTIAL_EXPIRED')) throw e
      await sleep(1000)
    }
  }
  const map = (power && power.map) || {}
  if (!(map.showData && map.data)) {
    throw new StageError('FETCH_ERROR', `H5 电量查询失败：${JSON.stringify(power).slice(0, 200)}`)
  }
  const all = Number(map.data.allAmp)
  const used = Number(map.data.usedAmp)
  let remain = Number(Object.values(map.showData)[0])
  if (!Number.isFinite(remain) && Number.isFinite(all) && Number.isFinite(used)) remain = all - used
  if (!Number.isFinite(remain)) throw new StageError('FETCH_ERROR', `电量解析失败：${JSON.stringify(map.showData).slice(0, 150)}`)
  const label = Object.keys(map.showData)[0] || '最近剩余电量'
  return {
    campus,
    building: building.name,
    room: roomName,
    electricity: Number(remain.toFixed(2)),
    unit: '度',
    raw: `${label}:${remain}`,
    all_amp: Number.isFinite(all) ? all : null,
    used_amp: Number.isFinite(used) ? used : null,
  }
}

/** 房间号 A/B 前缀规则（App 原逻辑）：楼栋名含 A/B 且房间号无字母 → 自动加前缀 */
export function applyRoomPrefix(buildingName: string, room: string): string {
  if (/[A-Za-z]/.test(room)) return room
  if (buildingName.includes('A')) return 'A' + room
  if (buildingName.includes('B')) return 'B' + room
  return room
}
