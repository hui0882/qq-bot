/**
 * 记忆检索接口与 MarkdownBlockRetriever 单元测试
 * 临时目录隔离；不引入任何 embedding 依赖。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createMarkdownMemoryStore, type MarkdownMemoryStore } from '../markdown-store'
import {
  MarkdownBlockRetriever,
  computeFreshness,
  tokenizeMemorySearch,
  type EmbeddingRetriever,
  type MemoryRetriever,
} from '../retriever'

const USER = 'retriever-user'
let root: string
let store: MarkdownMemoryStore
let retriever: MarkdownBlockRetriever

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'napcat-memory-retriever-'))
  store = createMarkdownMemoryStore({ rootDir: root, migrateFromSqlite: false })
  retriever = new MarkdownBlockRetriever(store)
  store.saveMemory(USER, { content: '喜欢简洁直接的中文回复', category: 'preference', date: '2026-12-20' })
  store.saveMemory(USER, { content: '喜欢 iPhone 和 Go 语言', category: 'preference', date: '2026-12-26' })
  store.saveMemory(USER, { content: '参加了学校编程比赛', category: 'event', date: '2026-12-27' })
  store.saveMemory(USER, { content: '目标是拿到奖学金', category: 'goal', date: '2026-10-01' })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('中英文分词与日期衰减', () => {
  it('中文剥离疑问/代词停用词并生成完整片段与 bigram', () => {
    const tokens = tokenizeMemorySearch('我的学校是什么时候开学？')
    expect(tokens).toContain('学校')
    expect(tokens).toContain('时候')
    expect(tokens).toContain('开学')
    expect(tokens).toContain('候开')
    expect(tokens).not.toContain('什么')
    expect(tokens).not.toContain('我的')
  })

  it('英文按标点/空白切分并转小写', () => {
    const tokens = tokenizeMemorySearch('Go, iPhone; API-key')
    expect(tokens).toContain('go')
    expect(tokens).toContain('iphone')
    expect(tokens).toContain('api')
    expect(tokens).toContain('key')
  })

  it('中文单字查询可命中', () => {
    expect(tokenizeMemorySearch('猫')).toEqual(['猫'])
  })

  it('computeFreshness 对较新日期给更高权重', () => {
    const now = Date.parse('2026-12-27T00:00:00+08:00')
    const fresh = computeFreshness('2026-12-27', now, 180)
    const old = computeFreshness('2025-12-27', now, 180)
    expect(fresh).toBeGreaterThan(old)
    expect(fresh).toBeCloseTo(1, 5)
    expect(old).toBeCloseTo(0.25, 2)
    expect(computeFreshness(undefined, now)).toBe(0.6)
  })
})

describe('MarkdownBlockRetriever 检索', () => {
  it('自然语言中文整句能按 bigram/子串命中核心索引和主题区块', async () => {
    const results = await retriever.search(USER, '我的学校有什么编程比赛？', { limit: 5 })
    expect(results.length).toBeGreaterThan(0)
    const event = results.find(r => r.source === 'topics/events.md' && r.content.includes('学校编程比赛'))
    expect(event).toBeDefined()
    expect(event!.source).toBe('topics/events.md')
    expect(event!.line).toBeGreaterThan(0)
    expect(event!.blockTitle).toBe('重要事件')
    expect(event!.topic).toBe('events')
    expect(event!.date).toBe('2026-12-27')
  })

  it('英文关键词大小写不敏感命中', async () => {
    const results = await retriever.search(USER, 'iphone go', { limit: 5 })
    expect(results.some(r => r.content.includes('iPhone') && r.content.includes('Go'))).toBe(true)
  })

  it('返回字段包含来源文件名、行号、区块标题与日期', async () => {
    const results = await retriever.search(USER, '中文回复', { limit: 3 })
    const topicResult = results.find(r => r.source === 'topics/preferences.md')
    expect(topicResult).toBeDefined()
    expect(topicResult).toMatchObject({
      source: 'topics/preferences.md',
      blockTitle: '偏好习惯',
      topic: 'preferences',
      date: '2026-12-20',
    })
    expect(topicResult!.line).toBeGreaterThanOrEqual(1)
    expect(topicResult!.score).toBeGreaterThan(0)
    expect(topicResult!.freshness).toBeGreaterThan(0)
    expect(topicResult!.freshness).toBeLessThanOrEqual(1)
  })

  it('相同关键词匹配时新记忆得分高于旧记忆（时间衰减）', async () => {
    const results = await retriever.search(USER, '喜欢', {
      limit: 5,
      now: Date.parse('2026-12-27T04:00:00Z'),
      halfLifeDays: 60,
    })
    expect(results.length).toBeGreaterThanOrEqual(2)
    const newer = results.find(r => r.content.includes('iPhone'))!
    const older = results.find(r => r.content.includes('简洁直接'))!
    expect(newer.score).toBeGreaterThan(older.score)
    expect(newer.freshness).toBeGreaterThan(older.freshness)
  })

  it('支持 topic 过滤与 Top-K 上限', async () => {
    const all = await retriever.search(USER, '喜欢', { limit: 1 })
    expect(all).toHaveLength(1)

    const goalsOnly = await retriever.search(USER, '喜欢', { topic: 'goals', limit: 5 })
    expect(goalsOnly).toHaveLength(0)

    const eventOnly = await retriever.search(USER, '学校', { topic: 'events', limit: 5 })
    expect(eventOnly.length).toBeGreaterThanOrEqual(1)
    expect(eventOnly.every(r => r.topic === 'events')).toBe(true)
  })

  it('空查询返回空数组，未知用户不抛错', async () => {
    expect(await retriever.search(USER, '   ')).toEqual([])
    expect(await retriever.search('unknown-user', '中文')).toEqual([])
  })

  it('有界扫描上限 maxFiles / maxFileBytes 生效', async () => {
    const onlyIndex = await retriever.search(USER, '中文回复', { maxFiles: 1, limit: 5 })
    expect(onlyIndex.length).toBeGreaterThan(0)
    expect(onlyIndex.every(r => r.source === 'MEMORY.md')).toBe(true)
  })

  it('预留 EmbeddingRetriever 扩展接口签名可编译实现', async () => {
    const stub: EmbeddingRetriever = {
      kind: 'embedding',
      embeddingConfig: { enabled: false, provider: 'local', model: 'placeholder', dimensions: 512 },
      async search() { return [] },
    }
    const asBase: MemoryRetriever = stub
    expect(await asBase.search(USER, '任意问题')).toEqual([])
  })
})
