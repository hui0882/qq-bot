/** 电费服务单测（mock cas 电费层 + 内存库） */
import Database from 'better-sqlite3'
import { describe, it, expect, vi, beforeEach } from 'vitest'

;(globalThis as unknown as { __db?: Database.Database }).__db = new Database(':memory:')

import { initDatabase, db } from '@/lib/db'
import { StageError } from '@/lib/school/cas/errors'

initDatabase()

const queryElecMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/school/cas/electricity-core', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/lib/school/cas/electricity-core')>()
  return { ...orig, queryElectricity: queryElecMock }
})
// withValidCredential 的登录必须 mock（不发真实网络请求）；config 门屏蔽
const loginMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/school/cas/auth', () => ({ login: loginMock }))
vi.mock('@/lib/school/service', () => ({ checkServiceEnabled: () => {} }))

import { saveCredentials } from '@/lib/school/credentials'
import { queryElectricityForUser, getDormSettings } from '@/lib/school/electricity-service'

const U = '10002'

beforeEach(() => {
  queryElecMock.mockReset()
  loginMock.mockReset().mockImplementation(async () => {
    const { CookieJar } = await import('@/lib/school/cas/http')
    const jar = new CookieJar()
    jar.map.set('vpn.csust.edu.cn|access_token', 't1')
    return jar
  })
  db.exec("DELETE FROM school_sessions; DELETE FROM school_credentials; DELETE FROM user_settings WHERE key = 'csust_dorm'")
})

describe('queryElectricityForUser', () => {
  it('未绑定 → 提示 /set-config', async () => {
    const r = await queryElectricityForUser(U, { campus: '金盆岭', building: '西苑1栋', room: '408' })
    expect(r.success).toBe(false)
    expect(r.message).toContain('/set-config')
    expect(queryElecMock).not.toHaveBeenCalled()
  })

  it('三项齐 → 查询成功并记忆规整后的宿舍', async () => {
    saveCredentials(U, 'csust', 'u', 'pw')
    queryElecMock.mockResolvedValue({ campus: '金盆岭校区', building: '西苑1栋', room: '408', electricity: 3.73, unit: '度', raw: '最近剩余电量:3.73', all_amp: 7072.67, used_amp: 7068.94 })
    const r = await queryElectricityForUser(U, { campus: '金盆岭', building: '西一宿舍', room: '408' })
    expect(r.success).toBe(true)
    expect(r.message).toContain('3.73')
    const dorm = getDormSettings(U)!
    expect(dorm).toEqual({ campus: '金盆岭校区', building: '西苑1栋', room: '408' })
    // queryElectricity 收到规整值
    expect(queryElecMock.mock.calls[0][1]).toBe('金盆岭校区')
    expect(queryElecMock.mock.calls[0][2]).toBe('西苑1栋')
  })

  it('不传参 → 用记忆的宿舍；没记忆 → 提示需要提供', async () => {
    saveCredentials(U, 'csust', 'u', 'pw')
    const miss = await queryElectricityForUser(U)
    expect(miss.success).toBe(false)
    expect(miss.message).toContain('校区')

    db.prepare("INSERT INTO user_settings (user_id, key, value, updated_at) VALUES (?, 'csust_dorm', ?, ?)")
      .run(U, JSON.stringify({ campus: '金盆岭校区', building: '西苑1栋', room: '408' }), Date.now())
    queryElecMock.mockResolvedValue({ campus: '金盆岭校区', building: '西苑1栋', room: '408', electricity: 5.2, unit: '度', raw: 'x', all_amp: null, used_amp: null })
    const r = await queryElectricityForUser(U)
    expect(r.success).toBe(true)
    expect(r.message).toContain('5.2')
  })

  it('楼栋歧义（USAGE_ERROR）→ 透出候选提示', async () => {
    saveCredentials(U, 'csust', 'u', 'pw')
    queryElecMock.mockImplementation(() => { throw new StageError('USAGE_ERROR', '楼栋名有歧义：行健轩，候选：行健轩1栋A区、…') })
    const r = await queryElectricityForUser(U, { campus: '云塘', building: '行健轩', room: '505' })
    expect(r.success).toBe(false)
    expect(r.message).toContain('歧义')
  })

  it('凭证过期由 withValidCredential 自动重登重放（对本服务透明）', async () => {
    saveCredentials(U, 'csust', 'u', 'pw')
    queryElecMock.mockRejectedValueOnce(new StageError('CREDENTIAL_EXPIRED', '过期'))
      .mockResolvedValueOnce({ campus: '金盆岭校区', building: '西苑1栋', room: '408', electricity: 1.1, unit: '度', raw: 'x', all_amp: null, used_amp: null })
    const r = await queryElectricityForUser(U, { campus: '金盆岭', building: '西苑1栋', room: '408' })
    expect(r.success).toBe(true)
    expect(queryElecMock).toHaveBeenCalledTimes(2)
  })
})
