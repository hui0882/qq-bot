/**
 * Memory Manager
 *
 * 核心管理器，负责：
 * 1. 构建 LLM 上下文（用户画像 + 摘要 + 最近消息 + 相关记忆）
 * 2. 添加记忆
 * 3. 更新用户画像
 * 4. 管理缓存
 *
 * 所有操作都通过 user_id 隔离
 */

import * as store from './store'
import { memoryCache } from './cache'
import type { CachedContext } from './cache'
import type { MemoryMessage, MemoryProfile, MemorySummary, MemoryEntry, MemoryEntryType } from './store'
import { markdownStore } from './markdown-store'

// ============ 类型定义 ============

export interface BuiltContext {
  userProfiles: Record<string, string>
  conversationSummary: string
  recentMessages: Array<{ role: 'user' | 'assistant'; content: string }>
  relatedMemories: string[]
  /** 冻结进静态 system 前缀的核心记忆索引（只读，≤ 4KB） */
  coreMemoryIndex: string
}

/** 单条历史消息进入上下文时的字符上限（含时间戳前缀） */
export const MAX_HISTORY_MESSAGE_CHARS = 1200

/** 缓存内保留的最近消息上限（10 轮 = 20 条，默认配置可完整覆盖） */
export const MAX_CACHED_RECENT_MESSAGES = 100

/** 裁剪到字符上限，保留结尾截断标记 */
export function truncateHistoryMessage(content: string, maxChars: number = MAX_HISTORY_MESSAGE_CHARS): string {
  if (content.length <= maxChars) return content
  if (maxChars <= 0) return ''
  const suffix = '…[已截断]'
  if (maxChars <= suffix.length) return content.slice(0, maxChars)
  const keep = maxChars - suffix.length
  return `${content.slice(0, keep)}${suffix}`
}

// ============ 内部工具 ============

/** 两位补零 */
function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/**
 * 历史消息渲染（spec 5.6 / TC-MEM）：
 * created_at 有效（>0）时在 content 前加本地时间前缀 `[MM-DD HH:mm] `，
 * 供模型判断上一轮距当前系统时间多久；旧数据（0/缺失/非法）原样返回。
 * 仅在 buildContext 输出时渲染，存储结构与 role 不变。
 */
function renderMessageContent(content: string, createdAt?: number | null): string {
  let rendered = content
  if (createdAt && typeof createdAt === 'number' && Number.isFinite(createdAt) && createdAt > 0) {
    const d = new Date(createdAt)
    rendered = `[${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}] ${content}`
  }
  return truncateHistoryMessage(rendered)
}

// ============ Memory Manager ============

class MemoryManagerImpl {

  /**
   * 构建 LLM 上下文
   *
   * @param userId 用户ID
   * @param currentMessage 当前用户消息（用于搜索相关记忆）
   * @param recentLimit 最近消息轮数（默认3轮=6条）
   * @returns 构建好的上下文
   */
  buildContext(userId: string, currentMessage?: string, recentLimit: number = 3): BuiltContext {
    // 1. 尝试从缓存获取
    let cached = memoryCache.get(userId)

    // 2. 缓存未命中，从数据库加载
    if (!cached) {
      cached = this.loadFromDB(userId)
      memoryCache.set(userId, cached)
    }

    // 3. 构建用户画像 KV
    const userProfiles: Record<string, string> = {}
    for (const p of cached.profiles) {
      userProfiles[p.key] = p.value
    }

    // 4. 获取最近消息：先按时间/ID 从旧到新排序，再取最后 N 轮（2N 条），
    // 修复旧版直接把数据库 DESC 结果 slice(-N) 导致拿到最老一轮且倒序的问题。
    const safeRounds = Number.isFinite(recentLimit)
      ? Math.max(0, Math.floor(recentLimit))
      : 3
    const chronological = [...cached.recentMessages].sort((a, b) => {
      const timeDiff = (a.created_at || 0) - (b.created_at || 0)
      return timeDiff !== 0 ? timeDiff : (a.id || 0) - (b.id || 0)
    })
    const recentWindow = safeRounds === 0 ? [] : chronological.slice(-safeRounds * 2)
    const recentMessages = recentWindow.map(m => ({
      role: m.role,
      content: renderMessageContent(m.content, m.created_at),
    }))

    // 5. 兼容旧字段：仅在显式传入 currentMessage 时搜索 SQLite 旧记忆；
    // AI 主链路不再将 relatedMemories 动态塞入 system 前缀。
    const relatedMemories = currentMessage
      ? this.searchRelatedMemories(userId, currentMessage)
      : []

    // 6. 获取摘要与核心索引（核心索引只读，≤ 4KB，供冻结进静态 system 前缀）
    const conversationSummary = cached.summary?.summary || ''
    const coreMemoryIndex = markdownStore.getIndexText(userId)

    return {
      userProfiles,
      conversationSummary,
      recentMessages,
      relatedMemories,
      coreMemoryIndex,
    }
  }

  /**
   * 保存一轮对话到 memory_messages
   */
  saveConversation(userId: string, userMsg: string, assistantMsg: string): void {
    store.addMessage(userId, 'user', userMsg)
    store.addMessage(userId, 'assistant', assistantMsg)

    // 更新缓存中的最近消息
    const cached = memoryCache.get(userId)
    if (cached) {
      // 保证缓存时间戳严格晚于已有消息，避免同毫秒内批量写入导致新消息排序到旧消息之前
      const latestCached = cached.recentMessages.reduce(
        (max, message) => Math.max(max, message.created_at || 0),
        0,
      )
      const now = Math.max(Date.now(), latestCached + 1)
      cached.recentMessages.push(
        { id: 0, user_id: userId, role: 'user', content: userMsg, intent: null, created_at: now, processed: 0 },
        { id: 0, user_id: userId, role: 'assistant', content: assistantMsg, intent: null, created_at: now + 1, processed: 0 }
      )
      // 裁剪到最近 100 条（缓存排序在 buildContext 中统一按时间正序处理）
      if (cached.recentMessages.length > MAX_CACHED_RECENT_MESSAGES) {
        cached.recentMessages = cached.recentMessages
          .sort((a, b) => (a.created_at || 0) - (b.created_at || 0) || (a.id || 0) - (b.id || 0))
          .slice(-MAX_CACHED_RECENT_MESSAGES)
      }
      memoryCache.set(userId, cached)
    }
  }

  /**
   * 添加长期记忆
   */
  addMemory(
    userId: string,
    memoryType: MemoryEntryType,
    content: string,
    importance: number = 0.5
  ): number {
    return store.addEntry(userId, memoryType, content, importance)
  }

  /**
   * 批量添加长期记忆
   */
  addMemories(
    userId: string,
    entries: Array<{ memory_type: MemoryEntryType; content: string; importance?: number }>
  ): number[] {
    return store.addEntries(userId, entries)
  }

  /**
   * 更新用户画像
   */
  updateProfile(userId: string, key: string, value: string, confidence: number = 0.8): void {
    store.upsertProfile(userId, key, value, confidence)

    // 更新缓存
    const cached = memoryCache.get(userId)
    if (cached) {
      const existing = cached.profiles.findIndex(p => p.key === key)
      const now = Date.now()
      if (existing >= 0) {
        cached.profiles[existing] = { ...cached.profiles[existing], value, confidence, updated_at: now }
      } else {
        cached.profiles.push({ id: 0, user_id: userId, key, value, confidence, updated_at: now })
      }
      memoryCache.set(userId, cached)
    }
  }

  /**
   * 批量更新用户画像
   */
  updateProfiles(userId: string, profiles: Array<{ key: string; value: string; confidence?: number }>): void {
    store.upsertProfiles(userId, profiles)

    // 使缓存失效，下次读取时重新加载
    memoryCache.delete(userId)
  }

  /**
   * 更新对话摘要
   */
  updateSummary(userId: string, summary: string, lastMessageId?: number): void {
    store.upsertSummary(userId, summary, lastMessageId)

    // 更新缓存
    const cached = memoryCache.get(userId)
    if (cached) {
      cached.summary = {
        id: 0,
        user_id: userId,
        summary,
        last_message_id: lastMessageId || null,
        updated_at: Date.now(),
      }
      memoryCache.set(userId, cached)
    }
  }

  /**
   * 获取用户画像
   */
  getProfiles(userId: string): MemoryProfile[] {
    const cached = memoryCache.get(userId)
    if (cached) return cached.profiles
    return store.getProfiles(userId)
  }

  /**
   * 获取用户摘要
   */
  getSummary(userId: string): MemorySummary | undefined {
    const cached = memoryCache.get(userId)
    if (cached?.summary) return cached.summary
    return store.getSummary(userId)
  }

  /**
   * 获取用户最近消息
   */
  getRecentMessages(userId: string, limit: number = 10): MemoryMessage[] {
    return store.getRecentMessages(userId, limit)
  }

  /**
   * 获取用户长期记忆
   */
  getMemories(userId: string, limit: number = 20): MemoryEntry[] {
    return store.getEntries(userId, limit)
  }

  /**
   * 清除用户所有记忆
   */
  clearAll(userId: string): void {
    store.clearAllMemory(userId)
    memoryCache.delete(userId)
  }

  /**
   * 仅清除对话记忆（保留画像和长期记忆）
   */
  clearConversation(userId: string): void {
    store.clearConversationMemory(userId)
    memoryCache.delete(userId)
  }

  /**
   * 确保用户 Markdown 记忆目录已初始化并完成一次性 SQLite 迁移
   */
  ensureMarkdownMemory(userId: string): boolean {
    return markdownStore.ensureInitialized(userId)
  }

  /**
   * 使用户缓存失效
   */
  invalidateCache(userId: string): void {
    memoryCache.delete(userId)
  }

  /**
   * 获取未处理消息（供 Memory Worker 使用）
   */
  getUnprocessedMessages(userId?: string, limit?: number): MemoryMessage[] {
    return store.getUnprocessedMessages(userId, limit)
  }

  /**
   * 标记消息为已处理
   */
  markProcessed(messageIds: number[]): void {
    store.markMessagesProcessed(messageIds)
  }

  /**
   * 获取未处理消息数量
   */
  getUnprocessedCount(userId: string): number {
    return store.getUnprocessedCount(userId)
  }

  /**
   * 获取统计信息
   */
  getStats(): { cachedUsers: number } {
    return {
      cachedUsers: memoryCache.getStats().size,
    }
  }

  // ============ 私有方法 ============

  /**
   * 从数据库加载用户数据
   */
  private loadFromDB(userId: string): CachedContext {
    return {
      recentMessages: store.getRecentMessages(userId, MAX_CACHED_RECENT_MESSAGES),
      profiles: store.getProfiles(userId),
      summary: store.getSummary(userId) || null,
      timestamp: Date.now(),
    }
  }

  /**
   * 搜索相关长期记忆
   */
  private searchRelatedMemories(userId: string, currentMessage?: string): string[] {
    if (!currentMessage) {
      // 无当前消息时返回高重要性记忆
      const entries = store.getEntries(userId, 5)
      return entries.map(e => `[${e.memory_type}] ${e.content}`)
    }

    // 提取关键词搜索
    const keywords = this.extractKeywords(currentMessage)
    const results: string[] = []
    const seen = new Set<string>()

    for (const keyword of keywords) {
      const entries = store.searchEntries(userId, keyword, 3)
      for (const e of entries) {
        const key = `${e.memory_type}:${e.content}`
        if (!seen.has(key)) {
          seen.add(key)
          results.push(`[${e.memory_type}] ${e.content}`)
        }
      }
    }

    // 如果关键词搜索结果不足，补充高重要性记忆
    if (results.length < 3) {
      const entries = store.getEntries(userId, 5)
      for (const e of entries) {
        const key = `${e.memory_type}:${e.content}`
        if (!seen.has(key)) {
          seen.add(key)
          results.push(`[${e.memory_type}] ${e.content}`)
        }
      }
    }

    return results.slice(0, 5)
  }

  /**
   * 从消息中提取关键词
   */
  private extractKeywords(message: string): string[] {
    // 去除标点符号，按空格分词
    const cleaned = message.replace(/[，。！？、；：""''（）\[\]【】,.!?;:'"()\s]+/g, ' ')
    const words = cleaned.split(/\s+/).filter(w => w.length >= 2)

    // 过滤常见停用词
    const stopWords = new Set([
      '的', '了', '是', '在', '我', '你', '他', '她', '它',
      '我们', '你们', '他们', '这个', '那个', '什么', '怎么',
      '可以', '需要', '应该', '但是', '因为', '所以', '如果',
      '有', '没有', '不', '很', '都', '就', '也', '还',
      '和', '与', '或', '但', '而', '把', '被', '让',
      '请', '帮', '想', '要', '会', '能', '得', '着',
    ])

    return words.filter(w => !stopWords.has(w)).slice(0, 5)
  }
}

// 单例模式
const globalForManager = globalThis as unknown as { __memoryManager?: MemoryManagerImpl }

export function getMemoryManager(): MemoryManagerImpl {
  if (!globalForManager.__memoryManager) {
    globalForManager.__memoryManager = new MemoryManagerImpl()
  }
  return globalForManager.__memoryManager
}

// 导出便捷方法
export const memoryManager = {
  buildContext: (userId: string, currentMessage?: string, recentLimit?: number) =>
    getMemoryManager().buildContext(userId, currentMessage, recentLimit),
  saveConversation: (userId: string, userMsg: string, assistantMsg: string) =>
    getMemoryManager().saveConversation(userId, userMsg, assistantMsg),
  addMemory: (userId: string, type: MemoryEntryType, content: string, importance?: number) =>
    getMemoryManager().addMemory(userId, type, content, importance),
  addMemories: (userId: string, entries: Array<{ memory_type: MemoryEntryType; content: string; importance?: number }>) =>
    getMemoryManager().addMemories(userId, entries),
  updateProfile: (userId: string, key: string, value: string, confidence?: number) =>
    getMemoryManager().updateProfile(userId, key, value, confidence),
  updateProfiles: (userId: string, profiles: Array<{ key: string; value: string; confidence?: number }>) =>
    getMemoryManager().updateProfiles(userId, profiles),
  updateSummary: (userId: string, summary: string, lastMessageId?: number) =>
    getMemoryManager().updateSummary(userId, summary, lastMessageId),
  getProfiles: (userId: string) =>
    getMemoryManager().getProfiles(userId),
  getSummary: (userId: string) =>
    getMemoryManager().getSummary(userId),
  getRecentMessages: (userId: string, limit?: number) =>
    getMemoryManager().getRecentMessages(userId, limit),
  getMemories: (userId: string, limit?: number) =>
    getMemoryManager().getMemories(userId, limit),
  clearAll: (userId: string) =>
    getMemoryManager().clearAll(userId),
  ensureMarkdownMemory: (userId: string) =>
    getMemoryManager().ensureMarkdownMemory(userId),
  invalidateCache: (userId: string) =>
    getMemoryManager().invalidateCache(userId),
  clearConversation: (userId: string) =>
    getMemoryManager().clearConversation(userId),
  getUnprocessedMessages: (userId?: string, limit?: number) =>
    getMemoryManager().getUnprocessedMessages(userId, limit),
  markProcessed: (messageIds: number[]) =>
    getMemoryManager().markProcessed(messageIds),
  getUnprocessedCount: (userId: string) =>
    getMemoryManager().getUnprocessedCount(userId),
  getStats: () =>
    getMemoryManager().getStats(),
}
