/**
 * 可扩展长期记忆检索接口
 *
 * 当前默认实现 MarkdownBlockRetriever 完全离线：
 * - 对 MEMORY.md 与 topics/*.md 做有界块级扫描
 * - 中英文友好分词（中文停用词剥离 + bigram/子串）
 * - 匹配得分叠加日期时间衰减
 *
 * 未来接入 Embedding 时只实现 EmbeddingRetriever，无需改动记忆工具契约。
 * 本阶段不引入 sqlite-vec 或任何 Embedding 模型依赖。
 */

import {
  markdownStore,
  normalizeMemoryContent,
  safeTopicName,
  type MarkdownMemoryStore,
  type MemoryBlock,
} from './markdown-store'

// ============ 公共类型 ============

export interface MemorySearchOptions {
  /** 返回 Top-K，默认 5，最大 20 */
  limit?: number
  /** 仅检索指定主题区块 */
  topic?: string
  /** 时间衰减基准时间（毫秒），默认 Date.now() */
  now?: number
  /** 时间衰减半衰期（天），默认 180 */
  halfLifeDays?: number
  /** 最多扫描文件数，默认 64 */
  maxFiles?: number
  /** 单文件最多读取字节数，默认 256KB */
  maxFileBytes?: number
}

export interface MemorySearchResult {
  content: string
  source: string
  line: number
  blockTitle: string
  topic: string
  date?: string
  category?: string
  score: number
  freshness: number
}

/** 记忆检索策略接口（同步实现可返回 Promise.resolve，异步向量检索可直接 await） */
export interface MemoryRetriever {
  readonly kind: string
  search(
    userId: string,
    query: string,
    options?: MemorySearchOptions,
  ): Promise<MemorySearchResult[]>
}

/**
 * 未来 Embedding 检索配置占位类型。
 * 阶段一只保留契约，不创建客户端、不加载模型、不安装向量数据库依赖。
 */
export interface EmbeddingRetrieverConfig {
  enabled: boolean
  provider?: 'openai' | 'deepseek' | 'local' | (string & {})
  model?: string
  dimensions?: number
  apiBaseUrl?: string
  /** 远端 Embedding 超时时间（毫秒） */
  timeoutMs?: number
}

/** 未来向量检索器扩展点：实现该接口即可替换默认 MarkdownBlockRetriever */
export interface EmbeddingRetriever extends MemoryRetriever {
  readonly kind: 'embedding'
  readonly embeddingConfig: EmbeddingRetrieverConfig
}

export interface MemoryRetrieverStrategyConfig {
  strategy: 'markdown-block' | 'embedding'
  embedding?: EmbeddingRetrieverConfig
}

// ============ 分词与评分（纯函数，便于单测） ============

const CHINESE_STOP_PHRASES = [
  '什么', '怎么', '如何', '哪里', '哪个', '哪些', '是否', '可以', '能否',
  '请问', '告诉', '一下', '一个', '这个', '那个', '这些', '那些',
  '我的', '你的', '他的', '她的', '它的', '我们', '你们', '他们',
  '还记得', '记得', '知道', '关于', '有关', '帮我', '请帮',
  '吗', '呢', '吧', '啊', '呀', '的', '了', '是', '在', '有', '和', '与',
  '我', '你', '他', '她', '它',
]

const STOP_PHRASE_RE = new RegExp(CHINESE_STOP_PHRASES.join('|'), 'g')

/**
 * 中英文友好分词：
 * - 英文/数字按非字母数字切分，保留 2 字符以上片段（如 Go）
 * - 中文先剥离常见疑问/代词停用词，再生成完整片段 + 重叠 bigram
 */
export function tokenizeMemorySearch(input: string): string[] {
  const normalized = input.normalize('NFKC').toLowerCase()
  const tokens: string[] = []
  const seen = new Set<string>()
  const push = (token: string) => {
    if (!token || seen.has(token)) return
    seen.add(token)
    tokens.push(token)
  }

  for (const word of normalized.match(/[a-z0-9]+/g) || []) {
    if (word.length >= 2) {
      push(word)
    } else if (normalized.trim() === word) {
      push(word)
    }
  }

  for (const run of normalized.match(/[\u3400-\u9fff]+/g) || []) {
    const cleanedSegments = run.replace(STOP_PHRASE_RE, ' ').split(/\s+/).filter(Boolean)
    const segments = cleanedSegments.length > 0 ? cleanedSegments : [run]
    for (const segment of segments) {
      if (segment.length >= 2) push(segment)
      if (segment.length === 1) {
        // 仅当整段查询就是单字时保留，避免停用字产生噪声
        if (normalized.trim() === segment) push(segment)
        continue
      }
      for (let i = 0; i < segment.length - 1; i++) {
        push(segment.slice(i, i + 2))
      }
    }
  }

  return tokens
}

function parseMemoryDateMs(date?: string): number | null {
  if (!date) return null
  const match = date.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  // 以 Asia/Shanghai 当日 00:00 为基准
  const ms = Date.UTC(year, month - 1, day) - 8 * 60 * 60 * 1000
  return Number.isFinite(ms) ? ms : null
}

/** 指数衰减：新记忆权重高，旧记忆仍可按相关性召回 */
export function computeFreshness(
  date: string | undefined,
  now: number = Date.now(),
  halfLifeDays: number = 180,
): number {
  const dateMs = parseMemoryDateMs(date)
  if (dateMs === null) return 0.6
  const halfLife = Math.max(1, halfLifeDays)
  const ageDays = Math.max(0, (now - dateMs) / (24 * 60 * 60 * 1000))
  return Math.pow(0.5, ageDays / halfLife)
}

function scoreBlock(
  block: MemoryBlock,
  query: string,
  queryTokens: string[],
  now: number,
  halfLifeDays: number,
): number | null {
  const content = block.content.normalize('NFKC').toLowerCase()
  const normalizedQuery = query.normalize('NFKC').toLowerCase().trim()
  if (!content || !normalizedQuery) return null

  let matched = 0
  for (const token of queryTokens) {
    if (content.includes(token)) matched++
  }

  const exactPhrase = content.includes(normalizedQuery)
  if (matched === 0 && !exactPhrase) return null

  const coverage = queryTokens.length > 0 ? matched / queryTokens.length : 1
  const lexicalScore = coverage * 3 + (exactPhrase ? 2 : 0) + Math.min(1, matched * 0.15)
  const freshness = computeFreshness(block.date, now, halfLifeDays)
  const freshnessWeight = 0.25 + 0.75 * freshness
  return Number((lexicalScore * freshnessWeight).toFixed(6))
}

// ============ 默认 Markdown 区块检索器 ============

export class MarkdownBlockRetriever implements MemoryRetriever {
  readonly kind = 'markdown-block'
  private readonly store: MarkdownMemoryStore

  constructor(store: MarkdownMemoryStore = markdownStore) {
    this.store = store
  }

  async search(
    userId: string,
    query: string,
    options: MemorySearchOptions = {},
  ): Promise<MemorySearchResult[]> {
    const normalizedQuery = query.normalize('NFKC').trim()
    if (!normalizedQuery) return []

    const limit = Math.max(1, Math.min(20, Math.floor(options.limit ?? 5)))
    const now = Number.isFinite(options.now) ? Number(options.now) : Date.now()
    const halfLifeDays = Number.isFinite(options.halfLifeDays)
      ? Math.max(1, Number(options.halfLifeDays))
      : 180
    const topicFilter = options.topic ? safeTopicName(options.topic) : undefined
    const queryTokens = tokenizeMemorySearch(normalizedQuery)

    const blocks = this.store.collectBlocks(userId, {
      maxFiles: Math.min(64, Math.max(1, Math.floor(options.maxFiles ?? 64))),
      maxFileBytes: Math.min(2 * 1024 * 1024, Math.max(1024, Math.floor(options.maxFileBytes ?? 256 * 1024))),
    })

    const scored: MemorySearchResult[] = []
    for (const block of blocks) {
      if (topicFilter && block.topic !== topicFilter) continue
      const score = scoreBlock(block, normalizedQuery, queryTokens, now, halfLifeDays)
      if (score === null) continue
      const freshness = computeFreshness(block.date, now, halfLifeDays)
      scored.push({
        content: block.content.length > 600 ? `${block.content.slice(0, 600)}…` : block.content,
        source: block.source,
        line: block.line,
        blockTitle: block.blockTitle,
        topic: block.topic,
        date: block.date,
        category: block.category,
        score,
        freshness,
      })
    }

    // 同一记忆同时存在于 MEMORY.md 与 topics 时去重，优先返回细节更完整的主题区块
    const deduped = new Map<string, MemorySearchResult>()
    for (const result of scored) {
      const key = `${result.category || ''}|${normalizeMemoryContent(result.content)}`
      const existing = deduped.get(key)
      if (!existing) {
        deduped.set(key, result)
        continue
      }
      const resultIsTopic = result.source.startsWith('topics/')
      const existingIsTopic = existing.source.startsWith('topics/')
      if (resultIsTopic && !existingIsTopic) {
        deduped.set(key, result)
      } else if (resultIsTopic === existingIsTopic && result.score > existing.score) {
        deduped.set(key, result)
      }
    }

    return Array.from(deduped.values()).sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      const dateDiff = (b.date || '').localeCompare(a.date || '')
      if (dateDiff !== 0) return dateDiff
      const sourceDiff = a.source.localeCompare(b.source)
      if (sourceDiff !== 0) return sourceDiff
      return a.line - b.line
    }).slice(0, limit)
  }
}

const globalForRetriever = globalThis as unknown as { __markdownRetriever?: MarkdownBlockRetriever }

export function getMemoryRetriever(): MemoryRetriever {
  if (!globalForRetriever.__markdownRetriever) {
    globalForRetriever.__markdownRetriever = new MarkdownBlockRetriever()
  }
  return globalForRetriever.__markdownRetriever
}

export const markdownRetriever = new Proxy({} as MarkdownBlockRetriever, {
  get(_target, property) {
    const instance = getMemoryRetriever() as MarkdownBlockRetriever
    const value = Reflect.get(instance, property, instance)
    return typeof value === 'function' ? value.bind(instance) : value
  },
})
