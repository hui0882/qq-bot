/**
 * 双层 Markdown 区块记忆存储单元测试
 *
 * 全部使用 mkdtemp 临时目录 / 内存 SQLite，绝不访问仓库 data/。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import Database from 'better-sqlite3'
import {
  InvalidMemoryPathError,
  MAX_INDEX_ENTRIES,
  MarkdownMemoryStore,
  SensitiveMemoryError,
  createMarkdownMemoryStore,
  safeTopicName,
  safeUserId,
  type LegacyMemorySnapshot,
} from '../markdown-store'

let root: string
let store: MarkdownMemoryStore

const USER = '123456789'

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'napcat-memory-store-'))
  store = createMarkdownMemoryStore({
    rootDir: root,
    migrateFromSqlite: false,
    now: () => Date.parse('2026-12-27T04:00:00Z'),
  })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('路径安全与输入校验', () => {
  it('safeUserId 拒绝空值、路径分隔符、点段与非法字符', () => {
    for (const bad of ['', '..', '.', '../evil', 'a/b', 'a\\b', 'a\0b', 'x'.repeat(65)]) {
      expect(() => safeUserId(bad), bad).toThrow(InvalidMemoryPathError)
    }
    expect(safeUserId(' 12345 ')).toBe('12345')
    expect(safeUserId('用户_1')).toBe('用户_1')
  })

  it('safeTopicName 规范化为小写 slug，并拒绝路径穿越', () => {
    expect(safeTopicName('School')).toBe('school')
    expect(safeTopicName('projects.md')).toBe('projects')
    for (const bad of ['', '.', '..', '../profile', 'a/b', 'a\\b', '.hidden', 'a b', 'x'.repeat(41)]) {
      expect(() => safeTopicName(bad), bad).toThrow(InvalidMemoryPathError)
    }
  })

  it('主题文件路径始终位于用户目录内', () => {
    const topicPath = store.getTopicPath(USER, 'school')
    expect(topicPath.startsWith(store.getUserDir(USER))).toBe(true)
    expect(() => store.getTopicPath(USER, '../escape')).toThrow(InvalidMemoryPathError)
    expect(() => store.getUserDir('../../escape')).toThrow(InvalidMemoryPathError)
  })
})

describe('双层 Markdown 写入、规范化查重与原子写入', () => {
  it('保存到 MEMORY.md 与 topics/<topic>.md，不残留临时文件', () => {
    const result = store.saveMemory(USER, {
      content: '喜欢简洁直接的中文回复',
      category: 'preference',
      date: '2026-12-27',
    })

    expect(result.action).toBe('ADD')
    expect(result.topic).toBe('preferences')
    const indexPath = store.getMemoryIndexPath(USER)
    const topicPath = store.getTopicPath(USER, 'preferences')
    expect(existsSync(indexPath)).toBe(true)
    expect(existsSync(topicPath)).toBe(true)

    const indexText = readFileSync(indexPath, 'utf8')
    const topicText = readFileSync(topicPath, 'utf8')
    expect(indexText).toContain('- [2026-12-27][preference] 喜欢简洁直接的中文回复')
    expect(topicText).toContain('## 偏好习惯')
    expect(topicText).toContain('- [2026-12-27][preference] 喜欢简洁直接的中文回复')

    const allFiles = [
      ...readdirSync(store.getUserDir(USER)),
      ...readdirSync(store.getTopicsDir(USER)),
    ]
    expect(allFiles.some(name => name.endsWith('.tmp'))).toBe(false)
    expect(statSync(indexPath).mode & 0o777).toBe(0o600)
  })

  it('完全相同的偏好识别为 NOOP，空白/标点差异更新为唯一规范化条目', () => {
    store.saveMemory(USER, { content: '喜欢 Go 语言', category: 'preference', date: '2026-12-27' })
    const exactDuplicate = store.saveMemory(USER, {
      content: '喜欢 Go 语言',
      category: 'preference',
      date: '2026-12-27',
    })
    expect(exactDuplicate.action).toBe('NOOP')
    expect(exactDuplicate.changed).toBe(false)

    const normalizedUpdate = store.saveMemory(USER, {
      content: '喜欢Go语言。',
      category: 'preference',
      date: '2026-12-27',
    })
    expect(normalizedUpdate.action).toBe('UPDATE')
    expect(store.readTopicEntries(USER, 'preferences')).toHaveLength(1)
    expect(store.readTopicEntries(USER, 'preferences')[0].content).toBe('喜欢Go语言。')
    expect(store.getIndexEntries(USER)).toHaveLength(1)
  })

  it('同画像键更新旧值而非追加冲突条目', () => {
    store.saveMemory(USER, { content: '职业: 学生', category: 'profile', date: '2026-12-01' })
    const updated = store.saveMemory(USER, { content: '职业：后端工程师', category: 'profile', date: '2026-12-27' })

    expect(updated.action).toBe('UPDATE')
    const topicEntries = store.readTopicEntries(USER, 'profile')
    expect(topicEntries).toHaveLength(1)
    expect(topicEntries[0].content).toBe('职业：后端工程师')
    const indexEntries = store.getIndexEntries(USER)
    expect(indexEntries).toHaveLength(1)
    expect(indexEntries[0].content).toBe('职业：后端工程师')
  })

  it('近义偏好更新而非重复（bigram 语义相似度）', () => {
    store.saveMemory(USER, { content: '喜欢简洁直接中文回复', category: 'preference' })
    const updated = store.saveMemory(USER, { content: '喜欢简洁直接的中文回复', category: 'preference' })
    expect(updated.action).toBe('UPDATE')
    expect(store.readTopicEntries(USER, 'preferences')).toHaveLength(1)
  })

  it('支持安全自定义主题 school.md / projects.md', () => {
    store.saveMemory(USER, { content: '就读于长沙理工大学', topic: 'school', date: '2026-12-27' })
    store.saveMemory(USER, { content: '正在开发 qqbot', topic: 'projects', date: '2026-12-27' })

    expect(store.listTopics(USER)).toEqual(['projects', 'school'])
    expect(store.readTopic(USER, 'school')).toContain('就读于长沙理工大学')
    expect(store.readTopic(USER, 'projects')).toContain('正在开发 qqbot')
  })

  it('拒绝将密钥/Token/密码写入文件', () => {
    expect(() => store.saveMemory(USER, {
      content: 'api_key: sk-1234567890abcdef',
      category: 'fact',
    })).toThrow(SensitiveMemoryError)
    expect(() => store.saveMemory(USER, {
      content: '我的密码是 abcd1234',
      category: 'profile',
    })).toThrow(SensitiveMemoryError)

    expect(store.getIndexText(USER)).not.toContain('sk-1234567890abcdef')
    expect(existsSync(store.getTopicPath(USER, 'profile'))).toBe(false)
  })

  it('核心索引超过 50 条时自动精简，细节仍保留在主题区块', () => {
    for (let i = 1; i <= 55; i++) {
      const saved = store.saveMemory(USER, {
        content: `长期偏好条目 ${i}`,
        category: 'preference',
        date: `2026-12-${String((i % 27) + 1).padStart(2, '0')}`,
      })
      expect(saved.action).toBe('ADD')
    }
    const indexEntries = store.getIndexEntries(USER)
    expect(indexEntries.length).toBeLessThanOrEqual(MAX_INDEX_ENTRIES)
    expect(store.getIndexText(USER).length).toBeLessThanOrEqual(4096)
    expect(store.readTopicEntries(USER, 'preferences')).toHaveLength(55)
  })

  it('自定义索引字符上限生效（含文件头）', () => {
    const charStore = createMarkdownMemoryStore({
      rootDir: root,
      migrateFromSqlite: false,
      maxIndexChars: 260,
      maxIndexEntries: 50,
    })
    for (let i = 1; i <= 10; i++) {
      charStore.saveMemory('999', {
        content: `这是一条比较长的偏好记忆用于触发字符上限 ${i}`,
        category: 'preference',
      })
    }
    expect(charStore.getIndexText('999').length).toBeLessThanOrEqual(260)
    expect(charStore.readTopicEntries('999', 'preferences')).toHaveLength(10)
  })
})

describe('遗忘与 ADD / UPDATE / DELETE / NOOP 操作', () => {
  it('按关键词同时从核心索引与主题区块删除', () => {
    store.saveMemory(USER, { content: '喜欢甜食', category: 'preference' })
    store.saveMemory(USER, { content: '喜欢跑步', category: 'preference' })
    const result = store.forgetMemory(USER, '甜食')

    expect(result.removed.length).toBeGreaterThanOrEqual(1)
    expect(store.getIndexText(USER)).not.toContain('喜欢甜食')
    expect(store.readTopic(USER, 'preferences')).not.toContain('喜欢甜食')
    expect(store.readTopic(USER, 'preferences')).toContain('喜欢跑步')
  })

  it('精确遗忘仅匹配完整条目', () => {
    store.saveMemory(USER, { content: '喜欢跑步', category: 'preference' })
    const miss = store.forgetMemory(USER, '跑步', { exact: true })
    expect(miss.removed).toHaveLength(0)

    const hit = store.forgetMemory(USER, '喜欢跑步', { exact: true })
    expect(hit.removed.length).toBeGreaterThanOrEqual(1)
    expect(store.getIndexText(USER)).not.toContain('喜欢跑步')
  })

  it('applyOperations 顺序执行 ADD / UPDATE / DELETE / NOOP', () => {
    store.saveMemory(USER, { content: '喜欢甜食', category: 'preference', date: '2026-12-01' })
    const result = store.applyOperations(USER, [
      { op: 'ADD', topic: 'goals', category: 'goal', content: '通过考试', date: '2026-12-27' },
      { op: 'UPDATE', topic: 'preferences', target: '喜欢甜食', content: '偏好低糖饮食', date: '2026-12-27' },
      { op: 'ADD', topic: 'events', category: 'event', content: '参加比赛' },
      { op: 'DELETE', topic: 'events', target: '参加比赛' },
      { op: 'NOOP', reason: '无变化' },
    ])

    expect(result.changed).toBe(true)
    expect(result.results.map(item => item.action)).toEqual(['ADD', 'UPDATE', 'ADD', 'DELETE', 'NOOP'])
    const indexText = store.getIndexText(USER)
    expect(indexText).toContain('通过考试')
    expect(indexText).toContain('偏好低糖饮食')
    expect(indexText).not.toContain('喜欢甜食')
    expect(indexText).not.toContain('参加比赛')
    expect(store.readTopic(USER, 'preferences')).toContain('偏好低糖饮食')
    expect(store.readTopic(USER, 'preferences')).not.toContain('喜欢甜食')
  })

  it('重复 ADD 与缺失目标的 UPDATE/DELETE 都是无变更 NOOP', () => {
    store.saveMemory(USER, { content: '喜欢跑步', category: 'preference' })
    const before = store.getIndexText(USER)
    const result = store.applyOperations(USER, [
      { op: 'ADD', topic: 'preferences', category: 'preference', content: '喜欢跑步' },
      { op: 'UPDATE', topic: 'preferences', target: '不存在的旧记忆', content: '新记忆' },
      { op: 'DELETE', topic: 'preferences', target: '不存在' },
    ])
    expect(result.changed).toBe(false)
    expect(store.getIndexText(USER)).toBe(before)
  })
})

describe('旧 SQLite 一次性幂等迁移', () => {
  const snapshot: LegacyMemorySnapshot = {
    profiles: [
      { key: '职业', value: '学生', updated_at: Date.parse('2026-11-01T00:00:00Z') },
    ],
    summary: '用户正在准备考试',
    summaryUpdatedAt: Date.parse('2026-11-02T00:00:00Z'),
    entries: [
      { memory_type: 'preference', content: '喜欢简洁回复', created_at: Date.parse('2026-11-03T00:00:00Z') },
      { memory_type: 'goal', content: '通过 CET-6', created_at: Date.parse('2026-11-04T00:00:00Z') },
      { memory_type: 'event', content: 'api_key: sk-1234567890abcdef', created_at: Date.parse('2026-11-05T00:00:00Z') },
    ],
  }

  it('legacyLoader 在首次初始化时导出到 MEMORY.md 与四类主题并写标记', () => {
    let loaderCalls = 0
    const migrator = new MarkdownMemoryStore({
      rootDir: root,
      now: () => Date.parse('2026-12-27T00:00:00Z'),
      legacyLoader: () => {
        loaderCalls++
        return snapshot
      },
    })

    migrator.ensureInitialized('migrate-user')
    expect(loaderCalls).toBe(1)
    expect(migrator.isLegacyMigrationDone('migrate-user')).toBe(true)
    expect(migrator.getIndexText('migrate-user')).toContain('[profile] 职业: 学生')
    expect(migrator.getIndexText('migrate-user')).toContain('[preference] 喜欢简洁回复')
    expect(migrator.getIndexText('migrate-user')).toContain('[goal] 通过 CET-6')
    expect(migrator.readTopic('migrate-user', 'events')).toContain('用户正在准备考试')
    expect(migrator.readTopic('migrate-user', 'profile')).toContain('职业: 学生')
    expect(migrator.readTopic('migrate-user', 'preferences')).toContain('喜欢简洁回复')
    expect(migrator.readTopic('migrate-user', 'goals')).toContain('通过 CET-6')
    expect(migrator.readTopic('migrate-user', 'events')).not.toContain('sk-1234567890abcdef')
    expect(existsSync(migrator.getMigrationMarkerPath('migrate-user'))).toBe(true)
  })

  it('已被标记后再次初始化不再调用 loader，也不重复导入', () => {
    let loaderCalls = 0
    const first = new MarkdownMemoryStore({
      rootDir: root,
      legacyLoader: () => {
        loaderCalls++
        return snapshot
      },
    })
    first.ensureInitialized('migrate-user')
    const indexAfterFirst = first.getIndexText('migrate-user')
    const topicAfterFirst = first.readTopic('migrate-user', 'preferences')

    const second = new MarkdownMemoryStore({
      rootDir: root,
      legacyLoader: () => {
        loaderCalls++
        return snapshot
      },
    })
    second.ensureInitialized('migrate-user')

    expect(loaderCalls).toBe(1)
    expect(second.getIndexText('migrate-user')).toBe(indexAfterFirst)
    expect(second.readTopic('migrate-user', 'preferences')).toBe(topicAfterFirst)
  })

  it('真实读取注入的内存 SQLite memory_profiles / memory_summaries / memory_entries', () => {
    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE memory_profiles (id INTEGER PRIMARY KEY, user_id TEXT, key TEXT, value TEXT, confidence REAL, updated_at INTEGER);
      CREATE TABLE memory_summaries (id INTEGER PRIMARY KEY, user_id TEXT, summary TEXT, updated_at INTEGER);
      CREATE TABLE memory_entries (id INTEGER PRIMARY KEY, user_id TEXT, memory_type TEXT, content TEXT, importance REAL, created_at INTEGER);
    `)
    db.prepare('INSERT INTO memory_profiles (user_id,key,value,updated_at) VALUES (?,?,?,?)').run('sql-user', '学校', '长沙理工大学', 1000)
    db.prepare('INSERT INTO memory_summaries (user_id,summary,updated_at) VALUES (?,?,?)').run('sql-user', '在准备期末', 2000)
    db.prepare('INSERT INTO memory_entries (user_id,memory_type,content,created_at) VALUES (?,?,?,?)').run('sql-user', 'goal', '拿到奖学金', 3000)

    const globalDb = globalThis as unknown as { __db?: Database.Database }
    const previous = globalDb.__db
    globalDb.__db = db
    try {
      const sqlStore = new MarkdownMemoryStore({ rootDir: root })
      sqlStore.ensureInitialized('sql-user')
      expect(sqlStore.getIndexText('sql-user')).toContain('学校: 长沙理工大学')
      expect(sqlStore.getIndexText('sql-user')).toContain('拿到奖学金')
      expect(sqlStore.readTopic('sql-user', 'events')).toContain('在准备期末')
      expect(sqlStore.isLegacyMigrationDone('sql-user')).toBe(true)
    } finally {
      globalDb.__db = previous
      db.close()
    }
  })
})

describe('用户目录清理', () => {
  it('deleteUserMemory 仅删除当前用户目录', () => {
    store.saveMemory(USER, { content: '用户一记忆', category: 'preference' })
    store.saveMemory('987654321', { content: '用户二记忆', category: 'preference' })
    store.deleteUserMemory(USER)
    expect(existsSync(store.getUserDir(USER))).toBe(false)
    expect(existsSync(store.getUserDir('987654321'))).toBe(true)
  })
})

describe('Worker 批操作容错', () => {
  it('单条 ADD 含密钥时拒绝该条但不抛错、不影响其他合法操作', () => {
    const result = store.applyOperations(USER, [
      { op: 'ADD', topic: 'profile', category: 'profile', content: 'api_key: sk-1234567890abcdef' },
      { op: 'ADD', topic: 'goals', category: 'goal', content: '通过英语六级' },
    ])
    expect(result.changed).toBe(true)
    expect(result.results[0].action).toBe('NOOP')
    expect(result.results[0].message).toContain('已拒绝')
    expect(result.results[1].action).toBe('ADD')
    expect(store.getIndexText(USER)).toContain('通过英语六级')
    expect(store.getIndexText(USER)).not.toContain('sk-1234567890abcdef')
  })
})
