/** 电费模块纯函数单测：校区/楼栋归一化、房间前缀、H5 授权兜底 */
import { describe, it, expect, vi } from 'vitest'
import {
  normalizeCampus, findBuilding, applyRoomPrefix, BUILDINGS, queryElectricity,
} from '@/lib/school/cas/electricity-core'
import { CookieJar } from '@/lib/school/cas/http'
import { StageError } from '@/lib/school/cas/errors'

describe('normalizeCampus', () => {
  it('省略后缀自动补全', () => {
    expect(normalizeCampus('金盆岭')).toBe('金盆岭校区')
    expect(normalizeCampus('云塘校区')).toBe('云塘校区')
  })
  it('未知校区抛 USAGE_ERROR', () => {
    expect(() => normalizeCampus('东湖')).toThrow(StageError)
  })
})

describe('findBuilding', () => {
  it('精确匹配', () => {
    expect(findBuilding('金盆岭校区', '西苑1栋')).toEqual({ name: '西苑1栋', id: '1' })
  })
  it('归一化匹配（简写+中文数字）', () => {
    expect(findBuilding('金盆岭校区', '西一宿舍').name).toBe('西苑1栋')
    expect(findBuilding('云塘校区', '行健轩五栋B区').name).toBe('行健轩5栋B区')
  })
  it('歧义抛 USAGE_ERROR 并带候选', () => {
    try {
      findBuilding('云塘校区', '行健轩')
      expect.unreachable('应抛出')
    } catch (e) {
      expect((e as StageError).stage).toBe('USAGE_ERROR')
      expect((e as Error).message).toContain('候选')
    }
  })
  it('查不到抛 USAGE_ERROR', () => {
    expect(() => findBuilding('金盆岭校区', '不存在楼栋')).toThrow(StageError)
  })
  it('映射表规模正确（云塘 42 项 / 金盆岭 25 项）', () => {
    expect(Object.keys(BUILDINGS['云塘校区'])).toHaveLength(42)
    expect(Object.keys(BUILDINGS['金盆岭校区'])).toHaveLength(25)
  })
})

describe('applyRoomPrefix', () => {
  it('A/B 区楼栋自动补前缀', () => {
    expect(applyRoomPrefix('行健轩5栋A区', '505')).toBe('A505')
    expect(applyRoomPrefix('行健轩5栋B区', '505')).toBe('B505')
  })
  it('无区楼栋与含字母房间号不变', () => {
    expect(applyRoomPrefix('西苑1栋', '408')).toBe('408')
    expect(applyRoomPrefix('行健轩5栋A区', 'A505')).toBe('A505')
  })
})

describe('queryElectricity H5 授权兜底', () => {
  it('H5 授权 3 次重试后仍失败（无 ticket 的非 CAS 页）→ FETCH_ERROR 而非 CREDENTIAL_EXPIRED', async () => {
    // 返回不含 ticket 的普通 HTML 页（不命中 isCasLoginPage / 请输入账号 判定）
    const fetchMock = vi.fn(async () =>
      new Response('<html>err</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    )
    vi.stubGlobal('fetch', fetchMock)
    try {
      await expect(
        queryElectricity(new CookieJar(), '金盆岭校区', '西苑1栋', '408'),
      ).rejects.toMatchObject({ stage: 'FETCH_ERROR' })
      expect(fetchMock).toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  }, 15000)
})
