/**
 * Memory Manager 单元测试
 *
 * 测试内容：
 * 1. 上下文构建
 * 2. 对话保存
 * 3. 记忆添加
 * 4. 画像更新
 * 5. 缓存机制
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// Mock 依赖
const {
  mockAddMessage, mockGetRecentMessages, mockGetProfiles, mockGetSummary,
  mockGetEntries, mockSearchEntries, mockUpsertProfile, mockUpsertProfiles,
  mockUpsertSummary, mockAddEntry, mockAddEntries, mockMarkMessagesProcessed,
  mockGetUnprocessedMessages, mockGetUnprocessedCount, mockClearAllMemory, mockGetIndexText,
} = vi.hoisted(() => ({
  mockAddMessage: vi.fn(),
  mockGetRecentMessages: vi.fn(),
  mockGetProfiles: vi.fn(),
  mockGetSummary: vi.fn(),
  mockGetEntries: vi.fn(),
  mockSearchEntries: vi.fn(),
  mockUpsertProfile: vi.fn(),
  mockUpsertProfiles: vi.fn(),
  mockUpsertSummary: vi.fn(),
  mockAddEntry: vi.fn(),
  mockAddEntries: vi.fn(),
  mockMarkMessagesProcessed: vi.fn(),
  mockGetUnprocessedMessages: vi.fn(),
  mockGetUnprocessedCount: vi.fn(),
  mockClearAllMemory: vi.fn(),
  mockGetIndexText: vi.fn(),
}))

vi.mock('../store', () => ({
  addMessage: mockAddMessage,
  getRecentMessages: mockGetRecentMessages,
  getProfiles: mockGetProfiles,
  getSummary: mockGetSummary,
  getEntries: mockGetEntries,
  searchEntries: mockSearchEntries,
  upsertProfile: mockUpsertProfile,
  upsertProfiles: mockUpsertProfiles,
  upsertSummary: mockUpsertSummary,
  addEntry: mockAddEntry,
  addEntries: mockAddEntries,
  markMessagesProcessed: mockMarkMessagesProcessed,
  getUnprocessedMessages: mockGetUnprocessedMessages,
  getUnprocessedCount: mockGetUnprocessedCount,
  clearAllMemory: mockClearAllMemory,
}))

// Mock cache
const { mockCacheGet, mockCacheSet, mockCacheDelete, mockCacheHas, mockCacheGetStats } = vi.hoisted(() => ({
  mockCacheGet: vi.fn(),
  mockCacheSet: vi.fn(),
  mockCacheDelete: vi.fn(),
  mockCacheHas: vi.fn(),
  mockCacheGetStats: vi.fn(),
}))

vi.mock('../cache', () => ({
  memoryCache: {
    get: mockCacheGet,
    set: mockCacheSet,
    delete: mockCacheDelete,
    has: mockCacheHas,
    getStats: mockCacheGetStats,
  },
}))

vi.mock('../markdown-store', () => ({
  markdownStore: {
    getIndexText: mockGetIndexText,
  },
}))

// Import manager after mocking
import { memoryManager } from '../manager'

describe('Memory Manager', () => {
  beforeEach(() => {
    vi.clearAllMocks()

    // 默认缓存未命中
    mockCacheGet.mockReturnValue(null)
    mockCacheGetStats.mockReturnValue({ size: 0, ttl: 300 })
    mockGetIndexText.mockReturnValue('')
  })

  describe('buildContext', () => {
    it('应该构建包含用户画像的上下文', () => {
      const profiles = [
        { id: 1, user_id: 'user1', key: 'career', value: '后端开发', confidence: 0.8, updated_at: Date.now() },
        { id: 2, user_id: 'user1', key: 'language', value: 'Go', confidence: 0.9, updated_at: Date.now() },
      ]

      mockGetRecentMessages.mockReturnValue([])
      mockGetProfiles.mockReturnValue(profiles)
      mockGetSummary.mockReturnValue(null)
      mockGetEntries.mockReturnValue([])

      const context = memoryManager.buildContext('user1')

      expect(context.userProfiles).toEqual({
        career: '后端开发',
        language: 'Go',
      })
    })

    it('应该构建包含对话摘要的上下文', () => {
      const summary = {
        id: 1,
        user_id: 'user1',
        summary: '用户关注后端开发学习',
        last_message_id: 10,
        updated_at: Date.now(),
      }

      mockGetRecentMessages.mockReturnValue([])
      mockGetProfiles.mockReturnValue([])
      mockGetSummary.mockReturnValue(summary)
      mockGetEntries.mockReturnValue([])

      const context = memoryManager.buildContext('user1')

      expect(context.conversationSummary).toBe('用户关注后端开发学习')
    })

    it('应该构建包含最近消息的上下文', () => {
      const recentMessages = [
        { id: 1, user_id: 'user1', role: 'user', content: '你好', intent: null, created_at: Date.now(), processed: 0 },
        { id: 2, user_id: 'user1', role: 'assistant', content: '你好！有什么可以帮助你的？', intent: null, created_at: Date.now(), processed: 0 },
      ]

      mockGetRecentMessages.mockReturnValue(recentMessages)
      mockGetProfiles.mockReturnValue([])
      mockGetSummary.mockReturnValue(null)
      mockGetEntries.mockReturnValue([])

      const context = memoryManager.buildContext('user1', undefined, 3)

      expect(context.recentMessages).toHaveLength(2)
      expect(context.recentMessages[0].role).toBe('user')
      expect(context.recentMessages[1].role).toBe('assistant')
    })

    it('应该构建包含相关记忆的上下文', () => {
      const memories = [
        { id: 1, user_id: 'user1', memory_type: 'goal', content: '准备秋招', importance: 0.8, created_at: Date.now() },
        { id: 2, user_id: 'user1', memory_type: 'event', content: '参加了技术分享', importance: 0.6, created_at: Date.now() },
      ]

      mockGetRecentMessages.mockReturnValue([])
      mockGetProfiles.mockReturnValue([])
      mockGetSummary.mockReturnValue(null)
      mockGetEntries.mockReturnValue(memories)
      mockSearchEntries.mockReturnValue([])

      const context = memoryManager.buildContext('user1', '我想找实习')

      expect(context.relatedMemories.length).toBeGreaterThan(0)
    })

    it('应该把核心记忆索引作为稳定字段返回', () => {
      mockGetRecentMessages.mockReturnValue([])
      mockGetProfiles.mockReturnValue([])
      mockGetSummary.mockReturnValue(null)
      mockGetEntries.mockReturnValue([])
      mockGetIndexText.mockReturnValue('# 核心记忆索引\n\n- [2026-12-27][preference] 喜欢简洁回复')

      const context = memoryManager.buildContext('user1')

      expect(context.coreMemoryIndex).toContain('喜欢简洁回复')
      expect(context.relatedMemories).toEqual([])
    })

    it('应该使用缓存数据', () => {
      const cachedContext = {
        recentMessages: [],
        profiles: [{ id: 1, user_id: 'user1', key: 'career', value: '后端开发', confidence: 0.8, updated_at: Date.now() }],
        summary: null,
        timestamp: Date.now(),
      }

      mockCacheGet.mockReturnValue(cachedContext)
      mockGetEntries.mockReturnValue([])

      const context = memoryManager.buildContext('user1')

      // 应该使用缓存的画像
      expect(context.userProfiles.career).toBe('后端开发')
      // 不应该调用数据库
      expect(mockGetProfiles).not.toHaveBeenCalled()
    })
  })

  describe('历史消息时间戳渲染（spec 5.6 / TC-MEM）', () => {
    /** 按本地时间构造期望前缀 [MM-DD HH:mm] */
    const expectedPrefix = (created_at: number): string => {
      const d = new Date(created_at)
      const p = (n: number) => String(n).padStart(2, '0')
      return `[${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}] `
    }
    /** 固定本地时间戳（避免时区/当前时间干扰） */
    const localTs = (month: number, day: number, h: number, m: number) =>
      new Date(2026, month - 1, day, h, m, 0).getTime()

    const msg = (id: number, role: 'user' | 'assistant', content: string, created_at: number) => ({
      id, user_id: 'user1', role, content, intent: null, created_at, processed: 0,
    })

    it('TC-MEM-001: 历史消息每条带 [MM-DD HH:mm] 前缀，role 不变', () => {
      const t1 = localTs(9, 5, 10, 30)
      mockGetRecentMessages.mockReturnValue([
        msg(1, 'user', '你好', t1),
      ])
      mockGetProfiles.mockReturnValue([])
      mockGetSummary.mockReturnValue(null)
      mockGetEntries.mockReturnValue([])

      const context = memoryManager.buildContext('user1', undefined, 3)

      expect(context.recentMessages).toHaveLength(1)
      expect(context.recentMessages[0].content).toBe(`${expectedPrefix(t1)}你好`)
      expect(context.recentMessages[0].role).toBe('user')
    })

    it('TC-MEM-002: 跨天消息各取各自 created_at 的时间戳', () => {
      const t1 = localTs(9, 4, 23, 50)
      const t2 = localTs(9, 5, 8, 0)
      mockGetRecentMessages.mockReturnValue([
        msg(1, 'user', '晚安', t1),
        msg(2, 'assistant', '早上好', t2),
      ])
      mockGetProfiles.mockReturnValue([])
      mockGetSummary.mockReturnValue(null)
      mockGetEntries.mockReturnValue([])

      const context = memoryManager.buildContext('user1', undefined, 3)

      expect(context.recentMessages[0].content).toBe(`${expectedPrefix(t1)}晚安`)
      expect(context.recentMessages[0].content).toContain('[09-04 23:50]')
      expect(context.recentMessages[1].content).toBe(`${expectedPrefix(t2)}早上好`)
      expect(context.recentMessages[1].content).toContain('[09-05 08:00]')
    })

    it('TC-MEM-003: 恰好 recentLimit 轮（6 条）消息全部带时间戳返回', () => {
      const messages = Array.from({ length: 6 }, (_, i) =>
        msg(i + 1, i % 2 === 0 ? 'user' : 'assistant', `消息${i + 1}`, localTs(9, 5, 9, i)))
      mockGetRecentMessages.mockReturnValue(messages)
      mockGetProfiles.mockReturnValue([])
      mockGetSummary.mockReturnValue(null)
      mockGetEntries.mockReturnValue([])

      const context = memoryManager.buildContext('user1', undefined, 3)

      expect(context.recentMessages).toHaveLength(6)
      for (let i = 0; i < 6; i++) {
        expect(context.recentMessages[i].content).toMatch(/^\[\d{2}-\d{2} \d{2}:\d{2}\] /)
      }
    })

    it('TC-MEM-004: created_at 为 0/缺失的旧数据不加前缀、不崩溃', () => {
      mockGetRecentMessages.mockReturnValue([
        msg(1, 'user', '旧消息零', 0),
        msg(2, 'assistant', '旧消息缺失', undefined as unknown as number),
      ])
      mockGetProfiles.mockReturnValue([])
      mockGetSummary.mockReturnValue(null)
      mockGetEntries.mockReturnValue([])

      const context = memoryManager.buildContext('user1', undefined, 3)

      expect(context.recentMessages[0].content).toBe('旧消息零')
      expect(context.recentMessages[1].content).toBe('旧消息缺失')
      expect(context.recentMessages[0].role).toBe('user')
      expect(context.recentMessages[1].role).toBe('assistant')
    })
  })

  describe('saveConversation', () => {
    it('应该保存对话到数据库', () => {
      memoryManager.saveConversation('user1', '你好', '你好！')

      // 应该调用两次 addMessage（用户消息和助手回复）
      expect(mockAddMessage).toHaveBeenCalledTimes(2)
      expect(mockAddMessage).toHaveBeenCalledWith('user1', 'user', '你好')
      expect(mockAddMessage).toHaveBeenCalledWith('user1', 'assistant', '你好！')
    })
  })

  describe('addMemory', () => {
    it('应该添加长期记忆', () => {
      mockAddEntry.mockReturnValue(1)

      const id = memoryManager.addMemory('user1', 'goal', '准备秋招', 0.8)

      expect(id).toBe(1)
      expect(mockAddEntry).toHaveBeenCalledWith('user1', 'goal', '准备秋招', 0.8)
    })
  })

  describe('updateProfile', () => {
    it('应该更新用户画像', () => {
      memoryManager.updateProfile('user1', 'career', '前端开发', 0.9)

      expect(mockUpsertProfile).toHaveBeenCalledWith('user1', 'career', '前端开发', 0.9)
    })
  })

  describe('updateSummary', () => {
    it('应该更新对话摘要', () => {
      memoryManager.updateSummary('user1', '用户关注前端开发', 10)

      expect(mockUpsertSummary).toHaveBeenCalledWith('user1', '用户关注前端开发', 10)
    })
  })

  describe('clearAll', () => {
    it('应该清除用户所有记忆', () => {
      memoryManager.clearAll('user1')

      expect(mockClearAllMemory).toHaveBeenCalledWith('user1')
      expect(mockCacheDelete).toHaveBeenCalledWith('user1')
    })
  })

  describe('getUnprocessedCount', () => {
    it('应该获取未处理消息数量', () => {
      mockGetUnprocessedCount.mockReturnValue(5)

      const count = memoryManager.getUnprocessedCount('user1')

      expect(count).toBe(5)
    })
  })
})
