// src/lib/school/electricity-service.ts
// 电费查询服务：宿舍三项（校区/楼栋/房间）记忆于 user_settings(key=csust_dorm)，
// 显式传入的参数规整后回写；凭证懒刷新复用 sessions.withValidCredential。

import { db } from '@/lib/db'
import { getCredentials } from '@/lib/school/credentials'
import { checkServiceEnabled } from '@/lib/school/service'
import { queryElectricity, normalizeCampus, findBuilding, type ElectricityResult } from './cas/electricity-core'
import { StageError } from './cas/errors'
import { withValidCredential } from './sessions'

const SCHOOL = 'csust'
const DORM_KEY = 'csust_dorm'

type Dorm = { campus: string; building: string; room: string }
type SvcResult = { success: boolean; message: string }

const NOT_BOUND = '❌ 请先使用 /set-config 绑定统一身份认证账号，再查询电费'

function getDormSettingsRaw(userId: string): Dorm | null {
  const row = db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?').get(userId, DORM_KEY) as { value: string } | undefined
  if (!row) return null
  try {
    const v = JSON.parse(row.value) as Dorm
    return v?.campus && v?.building && v?.room ? v : null
  } catch {
    return null
  }
}

export function getDormSettings(userId: string): Dorm | null {
  return getDormSettingsRaw(userId)
}

export function saveDormSettings(userId: string, dorm: Dorm): void {
  const now = Date.now()
  db.prepare(
    `INSERT INTO user_settings (user_id, key, value, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = ?, updated_at = ?`,
  ).run(userId, DORM_KEY, JSON.stringify(dorm), now, JSON.stringify(dorm), now)
}

function svcError(e: unknown): SvcResult {
  if (e instanceof StageError) {
    if (e.stage === 'CAPTCHA_REQUIRED') {
      return { success: false, message: '⏳ 校园统一身份认证触发验证码要求，请约 10-30 分钟后再试' }
    }
    if (e.stage === 'LOGIN_FAILED') {
      return { success: false, message: `❌ 登录失败：${e.message}。若账号密码有变动，请用 /set-config 重新绑定` }
    }
    if (e.stage === 'NETWORK_UNREACHABLE') {
      return { success: false, message: '🌐 网络不可达或请求超时，请稍后再试' }
    }
    return { success: false, message: `❌ 电费查询失败：${e.message}` }
  }
  return { success: false, message: `❌ 电费查询失败：${e instanceof Error ? e.message : '未知错误'}` }
}

/** 查宿舍电费；宿舍三项可显式传入（规整后记住），否则用记住的，再没有则提示补齐 */
export async function queryElectricityForUser(
  userId: string,
  input?: { campus?: string; building?: string; room?: string },
): Promise<SvcResult> {
  try {
    checkServiceEnabled(userId, 'ai')
    const creds = getCredentials(userId, SCHOOL)
    if (!creds) return { success: false, message: NOT_BOUND }

    const remembered = getDormSettingsRaw(userId)
    const campus = input?.campus ?? remembered?.campus
    const building = input?.building ?? remembered?.building
    const room = input?.room ?? remembered?.room
    const missing = [!campus && '校区（云塘/金盆岭）', !building && '楼栋（如 西苑1栋）', !room && '房间号（如 408）'].filter(Boolean)
    if (missing.length) {
      return { success: false, message: `❓ 还差这些信息才能查电费：${missing.join('、')}。告诉我一次，我会记住你的宿舍` }
    }

    // 规整校区/楼栋（无效抛 USAGE_ERROR，message 透出给用户）
    const campusNorm = normalizeCampus(campus!)
    const buildingHit = findBuilding(campusNorm, building!)

    const result: ElectricityResult = await withValidCredential(userId, SCHOOL, creds, (jar) =>
      queryElectricity(jar, campusNorm, buildingHit.name, room!),
    )
    saveDormSettings(userId, { campus: result.campus, building: result.building, room: result.room })
    return {
      success: true,
      message: `⚡ ${result.campus} ${result.building} ${result.room} 剩余电量：${result.electricity} ${result.unit}（${result.raw}）`,
    }
  } catch (e) {
    return svcError(e)
  }
}
