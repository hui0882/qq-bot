/**
 * 记忆工具（MEMORY_TOOLS / executeMemoryTool）单元测试
 * 使用临时目录中的真实 Markdown store + retriever，不访问仓库 data/。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createMarkdownMemoryStore, type MarkdownMemoryStore } from '../markdown-store'
import { MarkdownBlockRetriever } from '../retriever'
import { MEMORY_TOOLS, executeMemoryTool } from '../tools'

const USER = 'tool-user'
let root: string
let store: MarkdownMemoryStore
let retriever: MarkdownBlockRetriever

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'napcat-memory-tools-'))
  store = createMarkdownMemoryStore({ rootDir: root, migrateFromSqlite: false })
  retriever = new MarkdownBlockRetriever(store)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const run = (name: string, args: Record<string, unknown>) =>
  executeMemoryTool(USER, name, args, { store, retriever })

describe('MEMORY_TOOLS 定义', () => {
  it('注册 4 个记忆工具且名称/参数契约清晰', () => {
    expect(MEMORY_TOOLS.map(tool => tool.function.name)).toEqual([
      'memory_search',
      'memory_read_topic',
      'memory_save',
      'memory_forget',
    ])

    const byName = Object.fromEntries(MEMORY_TOOLS.map(tool => [tool.function.name, tool]))
    expect(byName.memory_search.function.parameters.required).toContain('query')
    expect(byName.memory_save.function.parameters.required).toContain('content')
    expect(byName.memory_forget.function.parameters.required).toContain('query')
    expect(byName.memory_read_topic.function.parameters.required).toEqual([])
  })
})

describe('executeMemoryTool 读写检索闭环', () => {
  it('memory_save 写入核心索引与主题区块，重复保存返回 NOOP 提示', async () => {
    const first = await run('memory_save', {
      content: '喜欢简洁直接的中文回复',
      topic: 'preferences',
      category: 'preference',
      date: '2026-12-27',
    })
    expect(first.success).toBe(true)
    expect(first.message).toContain('已保存长期记忆')
    expect(store.getIndexText(USER)).toContain('喜欢简洁直接的中文回复')
    expect(store.readTopic(USER, 'preferences')).toContain('喜欢简洁直接的中文回复')

    const duplicate = await run('memory_save', {
      content: '喜欢简洁直接的中文回复',
      topic: 'preferences',
      category: 'preference',
      date: '2026-12-27',
    })
    expect(duplicate.success).toBe(true)
    expect(duplicate.message).toContain('无需重复保存')
  })

  it('memory_search 返回来源文件、行号、区块标题和片段', async () => {
    await run('memory_save', { content: '参加了学校编程比赛', topic: 'events', category: 'event' })
    const result = await run('memory_search', { query: '我的学校有什么比赛？', limit: 5 })

    expect(result.success).toBe(true)
    expect(result.message).toContain('topics/events.md')
    expect(result.message).toContain('重要事件')
    expect(result.message).toContain('学校编程比赛')
  })

  it('memory_read_topic 无参列出主题，有参读取主题文件', async () => {
    await run('memory_save', { content: '目标是拿到奖学金', topic: 'goals', category: 'goal' })

    const list = await run('memory_read_topic', {})
    expect(list.success).toBe(true)
    expect(list.message).toContain('goals')

    const detail = await run('memory_read_topic', { topic: 'goals' })
    expect(detail.success).toBe(true)
    expect(detail.message).toContain('目标是拿到奖学金')

    const missing = await run('memory_read_topic', { topic: 'school' })
    expect(missing.success).toBe(true)
    expect(missing.message).toContain('尚未创建')
  })

  it('memory_forget 按关键词删除核心索引与主题区块中的匹配项', async () => {
    await run('memory_save', { content: '喜欢甜食', topic: 'preferences', category: 'preference' })
    await run('memory_save', { content: '喜欢跑步', topic: 'preferences', category: 'preference' })

    const forgotten = await run('memory_forget', { query: '甜食', topic: 'preferences' })
    expect(forgotten.success).toBe(true)
    expect(forgotten.message).toContain('已遗忘')
    expect(store.getIndexText(USER)).not.toContain('喜欢甜食')
    expect(store.readTopic(USER, 'preferences')).not.toContain('喜欢甜食')
    expect(store.readTopic(USER, 'preferences')).toContain('喜欢跑步')

    const noMatch = await run('memory_forget', { query: '不存在的记忆' })
    expect(noMatch.success).toBe(true)
    expect(noMatch.message).toContain('未找到')
  })

  it('敏感信息被明确拒绝，不落地到任何 Markdown 文件', async () => {
    const result = await run('memory_save', {
      content: 'api_key: sk-1234567890abcdef',
      category: 'fact',
    })
    expect(result.success).toBe(false)
    expect(result.message).toContain('拒绝写入长期记忆')
    expect(store.getIndexText(USER)).not.toContain('sk-1234567890abcdef')
    expect(existsSync(store.getTopicPath(USER, 'fact'))).toBe(false)
  })

  it('非法主题路径返回失败而非崩溃', async () => {
    const save = await run('memory_save', { content: '测试', topic: '../evil' })
    expect(save.success).toBe(false)
    expect(save.message).toContain('路径')

    const read = await run('memory_read_topic', { topic: '../../etc/passwd' })
    expect(read.success).toBe(false)
  })

  it('缺参调用返回清晰失败结果', async () => {
    expect((await run('memory_search', {})).success).toBe(false)
    expect((await run('memory_save', { content: '   ' })).success).toBe(false)
    expect((await run('memory_forget', {})).success).toBe(false)
  })
})
