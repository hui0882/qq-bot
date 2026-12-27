/**
 * 对话历史窗口正序 / 冷热缓存 / maxContextRounds / 截断回归测试
 * 使用注入的内存 SQLite，不访问仓库 data/。
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import type * as DbModule from '@/lib/db'
import type * as StoreModule from '../store'
import type * as ManagerModule from '../manager'

const TEST_USER = 'history-user-10086'
let dbModule: typeof DbModule
let store: typeof StoreModule
let managerModule: typeof ManagerModule
let db: Database.Database

beforeAll(async () => {
  const memoryDb = new Database(':memory:')
  ;(globalThis as unknown as { __db?: Database.Database }).__db = memoryDb
  dbModule = await import('@/lib/db')
  dbModule.initDatabase()
  store = await import('../store')
  managerModule = await import('../manager')
  db = memoryDb
})

beforeEach(() => {
  db.exec('DELETE FROM memory_messages')
  db.exec('DELETE FROM memory_summaries')
  db.exec('DELETE FROM memory_profiles')
  db.exec('DELETE FROM memory_entries')
  managerModule.memoryManager.invalidateCache(TEST_USER)
})

afterAll(() => {
  dbModule.closeDatabase()
  ;(globalThis as unknown as { __db?: Database.Database }).__db = undefined
})

function insertMessages(count: number, prefix = '消息'): void {
  store.addMessages(
    TEST_USER,
    Array.from({ length: count }, (_, i) => ({
      role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
      content: `${prefix}${i + 1}`,
    })),
  )
}

describe('getRecentMessages 严格从旧到新', () => {
  it('返回最新 N 条并按时间/ID 正序（不是倒序，也不是最老 N 条）', () => {
    insertMessages(6)

    const recent = store.getRecentMessages(TEST_USER, 4)

    expect(recent.map(m => m.content)).toEqual(['消息3', '消息4', '消息5', '消息6'])
    for (let i = 1; i < recent.length; i++) {
      expect(recent[i].created_at).toBeGreaterThanOrEqual(recent[i - 1].created_at)
    }
  })

  it('limit=0 返回空数组', () => {
    insertMessages(2)
    expect(store.getRecentMessages(TEST_USER, 0)).toEqual([])
  })
})

describe('MemoryManager 冷/热缓存窗口', () => {
  it('冷缓存（0）按 recentLimit 取最新轮次并从旧到新输出', () => {
    insertMessages(10)
    managerModule.memoryManager.invalidateCache(TEST_USER)

    const context = managerModule.memoryManager.buildContext(TEST_USER, undefined, 2)

    expect(context.recentMessages).toHaveLength(4)
    expect(context.recentMessages.map(m => m.content.replace(/^\[[^\]]+\] /, ''))).toEqual([
      '消息7',
      '消息8',
      '消息9',
      '消息10',
    ])
  })

  it('热缓存（saveConversation 后）同样取最新轮次且严格正序', () => {
    insertMessages(6)
    const first = managerModule.memoryManager.buildContext(TEST_USER, undefined, 3)
    expect(first.recentMessages).toHaveLength(6)

    managerModule.memoryManager.saveConversation(TEST_USER, '最新用户消息', '最新助手回复')
    const warm = managerModule.memoryManager.buildContext(TEST_USER, undefined, 2)

    expect(warm.recentMessages).toHaveLength(4)
    expect(warm.recentMessages.map(m => m.content.replace(/^\[[^\]]+\] /, ''))).toEqual([
      '消息5',
      '消息6',
      '最新用户消息',
      '最新助手回复',
    ])
  })

  it('单条历史消息超长时截断到字符上限并保留截断标记', () => {
    const longMessage = '长'.repeat(5000)
    store.addMessage(TEST_USER, 'user', longMessage)
    managerModule.memoryManager.invalidateCache(TEST_USER)

    const context = managerModule.memoryManager.buildContext(TEST_USER, undefined, 1)

    expect(context.recentMessages).toHaveLength(1)
    expect(context.recentMessages[0].content.length).toBeLessThanOrEqual(
      managerModule.MAX_HISTORY_MESSAGE_CHARS,
    )
    expect(context.recentMessages[0].content.endsWith('…[已截断]')).toBe(true)
    expect(managerModule.truncateHistoryMessage('abcdef', 4)).toBe('abcd')
  })

  it('recentLimit=0 时返回空历史窗口，不泄露全量缓存', () => {
    insertMessages(4)
    const context = managerModule.memoryManager.buildContext(TEST_USER, undefined, 0)
    expect(context.recentMessages).toEqual([])
  })
})
