/**
 * 用户删除级联清理与 /clear 长期记忆保留测试
 * 注入内存 SQLite + 临时 Markdown 根目录，不触碰仓库 data/。
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type * as DbModule from '../index'
import type * as UsersModule from '../queries/users'
import type * as StoreModule from '../../memory/store'
import type * as MarkdownModule from '../../memory/markdown-store'
import type * as ManagerModule from '../../memory/manager'

let db: Database.Database
let dbModule: typeof DbModule
let users: typeof UsersModule
let store: typeof StoreModule
let markdown: typeof MarkdownModule
let managerModule: typeof ManagerModule

const root = mkdtempSync(join(tmpdir(), 'napcat-users-cleanup-'))
const USER = 'delete-user-1'
const OTHER = 'delete-user-2'
const previousRoot = process.env.NAPCAT_MEMORY_ROOT

beforeAll(async () => {
  process.env.NAPCAT_MEMORY_ROOT = root
  db = new Database(':memory:')
  ;(globalThis as unknown as { __db?: Database.Database }).__db = db
  dbModule = await import('../index')
  dbModule.initDatabase()
  users = await import('../queries/users')
  store = await import('../../memory/store')
  markdown = await import('../../memory/markdown-store')
  managerModule = await import('../../memory/manager')
})

beforeEach(() => {
  db.exec('DELETE FROM memory_messages')
  db.exec('DELETE FROM memory_summaries')
  db.exec('DELETE FROM memory_profiles')
  db.exec('DELETE FROM memory_entries')
  db.exec('DELETE FROM users')
})

afterAll(() => {
  if (previousRoot === undefined) delete process.env.NAPCAT_MEMORY_ROOT
  else process.env.NAPCAT_MEMORY_ROOT = previousRoot
  dbModule.closeDatabase()
  ;(globalThis as unknown as { __db?: Database.Database }).__db = undefined
  rmSync(root, { recursive: true, force: true })
})

function seedAllMemory(userId: string): void {
  users.getOrCreateUser(userId)
  store.addMessage(userId, 'user', '短期消息')
  store.upsertSummary(userId, '短期摘要', 1)
  store.upsertProfile(userId, '职业', '学生')
  store.addEntry(userId, 'goal', '通过考试')

  const md = markdown.createMarkdownMemoryStore({ rootDir: root, migrateFromSqlite: false })
  md.saveMemory(userId, { content: '长期偏好：简洁回复', category: 'preference' })
}

function countFor(table: string, userId: string): number {
  return (db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE user_id = ?`).get(userId) as { count: number }).count
}

describe('deleteUser 级联清理', () => {
  it('同步删除 user_settings/ai 配置、全部 memory_* 表数据与该用户 Markdown 目录，不影响其他用户', () => {
    seedAllMemory(USER)
    seedAllMemory(OTHER)
    db.prepare('INSERT INTO user_settings (user_id,key,value,updated_at) VALUES (?,?,?,?)').run(USER, 'k', 'v', 1)
    db.prepare('INSERT INTO user_ai_configs (user_id,created_at,updated_at) VALUES (?,?,?)').run(USER, 1, 1)
    db.prepare('INSERT INTO ai_conversations (user_id,role,content,timestamp) VALUES (?,?,?,?)').run(USER, 'user', 'x', 1)

    const deleted = users.deleteUser(USER)

    expect(deleted).toBe(true)
    expect(db.prepare('SELECT COUNT(*) AS count FROM users WHERE qq_id = ?').get(USER)).toMatchObject({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM user_settings WHERE user_id = ?').get(USER)).toMatchObject({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM user_ai_configs WHERE user_id = ?').get(USER)).toMatchObject({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM ai_conversations WHERE user_id = ?').get(USER)).toMatchObject({ count: 0 })
    for (const table of ['memory_messages', 'memory_summaries', 'memory_profiles', 'memory_entries']) {
      expect(countFor(table, USER), table).toBe(0)
      expect(countFor(table, OTHER), table).toBeGreaterThan(0)
    }

    expect(existsSync(join(root, USER))).toBe(false)
    expect(existsSync(join(root, OTHER))).toBe(true)
  })
})

describe('/clear 语义：只清短期对话，保留长期 Markdown 记忆', () => {
  it('clearConversation 删除 memory_messages / memory_summaries，保留 memory_profiles / memory_entries 与 Markdown 文件', () => {
    seedAllMemory(USER)

    managerModule.memoryManager.clearConversation(USER)

    expect(countFor('memory_messages', USER)).toBe(0)
    expect(countFor('memory_summaries', USER)).toBe(0)
    expect(countFor('memory_profiles', USER)).toBe(1)
    expect(countFor('memory_entries', USER)).toBe(1)
    expect(existsSync(join(root, USER, 'MEMORY.md'))).toBe(true)
    expect(existsSync(join(root, USER, 'topics', 'preferences.md'))).toBe(true)
  })
})
