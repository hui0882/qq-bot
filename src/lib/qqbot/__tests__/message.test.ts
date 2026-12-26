import { describe, it, expect } from 'vitest'
import { normalizeQQBotPrivateMessage } from '../message'

describe('normalizeQQBotPrivateMessage', () => {
  it('将官方单聊事件归一化为内部消息事件', () => {
    const result = normalizeQQBotPrivateMessage({
      id: 'msg-1',
      content: '你好',
      timestamp: '2026-12-21T10:00:00Z',
      user_id: 'openid-abc',
      sub_type: 'friend',
      sender: { user_openid: 'openid-abc', user_name: '小明' },
    })

    expect(result).toMatchObject({
      post_type: 'message',
      message_type: 'private',
      sub_type: 'friend',
      user_id: 'openid-abc',
      message_id: 'msg-1',
      raw_message: '你好',
      __channel: 'qqbot',
      sender: { user_id: 'openid-abc', nickname: '小明' },
      message: [{ type: 'text', data: { text: '你好' } }],
    })
  })

  it('user_id 缺失时回退到 sender.user_openid', () => {
    const result = normalizeQQBotPrivateMessage({
      message_id: 'msg-2',
      content: 'hi',
      sender: { user_openid: 'openid-fallback' },
    })
    expect(result?.user_id).toBe('openid-fallback')
    expect(result?.message_id).toBe('msg-2')
  })

  it('缺少用户标识或消息 ID 时返回 null', () => {
    expect(normalizeQQBotPrivateMessage({ id: 'msg-3', content: 'x' })).toBeNull()
    expect(
      normalizeQQBotPrivateMessage({ content: 'x', user_id: 'openid-1' }),
    ).toBeNull()
  })

  it('空内容仍生成事件（由上层决定是否处理）', () => {
    const result = normalizeQQBotPrivateMessage({
      id: 'msg-4',
      user_id: 'openid-4',
      content: '',
    })
    expect(result).not.toBeNull()
    expect(result?.raw_message).toBe('')
  })
})
