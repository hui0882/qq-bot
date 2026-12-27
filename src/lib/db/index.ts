/**
 * SQLite 数据库连接和初始化
 *
 * 使用 better-sqlite3 原生模块，内存占用小，性能好
 * 适合 2c2g 低配置服务器
 *
 * 使用单例模式确保只有一个数据库连接
 */

import Database from 'better-sqlite3'
import { join } from 'path'
import { existsSync, mkdirSync } from 'fs'

// 数据库文件路径
const DB_DIR = join(process.cwd(), 'data')
const DB_PATH = join(DB_DIR, 'napcat.db')
const IS_TEST_RUNTIME = Boolean(process.env.VITEST) || process.env.NODE_ENV === 'test'

// 单例模式
const globalForDb = globalThis as unknown as { __db?: Database.Database }

/**
 * 获取数据库连接（单例）
 */
function getDb(): Database.Database {
  if (!globalForDb.__db) {
    let db: Database.Database
    if (IS_TEST_RUNTIME) {
      // 测试环境绝不在仓库 data/ 下创建或修改真实 SQLite 文件
      db = new Database(':memory:')
    } else {
      // 确保 data 目录存在
      if (!existsSync(DB_DIR)) {
        mkdirSync(DB_DIR, { recursive: true })
      }

      // 创建数据库连接
      db = new Database(DB_PATH, {
        // SQL 执行日志开关：默认关闭（dev 模式全量打印会刷屏，配合 MemoryWorker 等
        // 周期查询时尤其严重）。需要排查 SQL 时显式设置环境变量 SQL_VERBOSE=1 开启。
        verbose: process.env.SQL_VERBOSE === '1' ? console.log : undefined,
      })
    }

    // 配置数据库参数
    db.pragma('journal_mode = WAL')      // WAL 模式，并发读性能更好
    db.pragma('cache_size = -2000')      // 缓存 2MB
    db.pragma('synchronous = NORMAL')    // 平衡性能和安全
    db.pragma('temp_store = MEMORY')     // 临时表存储在内存
    db.pragma('foreign_keys = ON')       // 启用外键约束

    globalForDb.__db = db
  }

  return globalForDb.__db
}

// 导出数据库代理（延迟初始化）
export const db = {
  get instance() {
    return getDb()
  },
  exec(sql: string) {
    return getDb().exec(sql)
  },
  prepare(sql: string) {
    return getDb().prepare(sql)
  },
  pragma(pragma: string, options?: Database.PragmaOptions) {
    return getDb().pragma(pragma, options)
  },
  transaction(fn: (...args: unknown[]) => unknown) {
    return getDb().transaction(fn)
  },
  close() {
    if (globalForDb.__db) {
      globalForDb.__db.close()
      globalForDb.__db = undefined
      console.log('[DB] Database closed')
    }
  },
}

/**
 * 初始化数据库表结构（v2 可扩展架构）
 */
export function initDatabase(): void {
  const database = getDb()

  // 1. 用户基础信息表
  database.exec(`
    CREATE TABLE IF NOT EXISTS users (
      qq_id TEXT PRIMARY KEY,
      nickname TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)

  // 1.1 幂等迁移：为既有数据库补充 nickname 列（重复启动安全）
  try {
    const userColumns = database.pragma('table_info(users)') as { name: string }[]
    if (!userColumns.some((col) => col.name === 'nickname')) {
      database.exec('ALTER TABLE users ADD COLUMN nickname TEXT')
      console.log('[DB] Migration: added nickname column to users table')
    }
  } catch (err) {
    console.error('[DB] Migration failed for users.nickname:', err)
  }

  // 2. 用户设置表（EAV 模式，无限扩展）
  database.exec(`
    CREATE TABLE IF NOT EXISTS user_settings (
      user_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, key)
    )
  `)

  // 3. 用户 AI 配置表（固定结构）
  database.exec(`
    CREATE TABLE IF NOT EXISTS user_ai_configs (
      user_id TEXT PRIMARY KEY,
      enabled INTEGER DEFAULT 0,
      base_url TEXT,
      api_key TEXT,
      model TEXT,
      max_tokens INTEGER DEFAULT 2048,
      temperature REAL DEFAULT 0.7,
      max_context_rounds INTEGER DEFAULT 10,
      default_reply_type TEXT DEFAULT 'text',
      custom_system_prompt TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)

  // 4. AI 对话上下文表
  database.exec(`
    CREATE TABLE IF NOT EXISTS ai_conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      timestamp INTEGER NOT NULL
    )
  `)

  // 5. 全局 AI 配置表（KV 存储）
  database.exec(`
    CREATE TABLE IF NOT EXISTS ai_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `)

  // 6. 日志表
  database.exec(`
    CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      action TEXT NOT NULL,
      data TEXT,
      timestamp INTEGER NOT NULL
    )
  `)

  // 7. 学校平台凭据表
  database.exec(`
    CREATE TABLE IF NOT EXISTS school_credentials (
      user_id TEXT NOT NULL,
      school TEXT NOT NULL,
      username TEXT NOT NULL,
      password TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, school)
    )
  `)

  // 8. Memory 消息记录表（原始聊天，支持多用户隔离）
  database.exec(`
    CREATE TABLE IF NOT EXISTS memory_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      intent TEXT,
      created_at INTEGER NOT NULL,
      processed INTEGER DEFAULT 0
    )
  `)

  // 9. Memory 对话摘要表（每用户一条，覆盖更新）
  database.exec(`
    CREATE TABLE IF NOT EXISTS memory_summaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL UNIQUE,
      summary TEXT NOT NULL,
      last_message_id INTEGER,
      updated_at INTEGER NOT NULL
    )
  `)

  // 10. Memory 用户画像表（EAV 模式）
  database.exec(`
    CREATE TABLE IF NOT EXISTS memory_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      confidence REAL DEFAULT 0.8,
      updated_at INTEGER NOT NULL,
      UNIQUE(user_id, key)
    )
  `)

  // 11. Memory 长期记忆表
  database.exec(`
    CREATE TABLE IF NOT EXISTS memory_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      memory_type TEXT NOT NULL,
      content TEXT NOT NULL,
      importance REAL DEFAULT 0.5,
      created_at INTEGER NOT NULL
    )
  `)

  // 12. 学校课表/凭证表（csust 课表+电费接入）
  database.exec(`
    CREATE TABLE IF NOT EXISTS school_timetable (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      term TEXT NOT NULL,
      day_of_week INTEGER NOT NULL,
      slot TEXT NOT NULL,
      slot_start INTEGER NOT NULL,
      course_name TEXT NOT NULL,
      teacher TEXT,
      classroom TEXT,
      weeks TEXT NOT NULL,
      time_range TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
      -- 不设 UNIQUE(user_id, term, day_of_week, slot, course_name)：同名课拆半学期
      -- 会产生同键两行（教师/教室不同），幂等由 replaceTimetable 先删后插保证
    )
  `)
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_school_timetable_user_term_day
      ON school_timetable (user_id, term, day_of_week)
  `)
  database.exec(`
    CREATE TABLE IF NOT EXISTS school_timetable_meta (
      user_id TEXT NOT NULL,
      term TEXT NOT NULL,
      term_start_date TEXT,
      active INTEGER NOT NULL DEFAULT 0,
      imported_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, term)
    )
  `)
  database.exec(`
    CREATE TABLE IF NOT EXISTS school_sessions (
      user_id TEXT NOT NULL,
      school TEXT NOT NULL,
      credential TEXT NOT NULL,
      saved_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, school)
    )
  `)

  // 创建索引
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_user_settings_user_id ON user_settings(user_id);
    CREATE INDEX IF NOT EXISTS idx_ai_user_id ON ai_conversations(user_id);
    CREATE INDEX IF NOT EXISTS idx_ai_timestamp ON ai_conversations(timestamp);
    CREATE INDEX IF NOT EXISTS idx_logs_type ON logs(type);
    CREATE INDEX IF NOT EXISTS idx_logs_timestamp ON logs(timestamp);
    CREATE INDEX IF NOT EXISTS idx_memory_messages_user ON memory_messages(user_id, processed);
    CREATE INDEX IF NOT EXISTS idx_memory_messages_user_created ON memory_messages(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_memory_messages_processed ON memory_messages(processed);
    CREATE INDEX IF NOT EXISTS idx_memory_messages_created ON memory_messages(created_at);
    CREATE INDEX IF NOT EXISTS idx_memory_profiles_user ON memory_profiles(user_id);
    CREATE INDEX IF NOT EXISTS idx_memory_entries_user ON memory_entries(user_id, memory_type);
    CREATE INDEX IF NOT EXISTS idx_memory_entries_importance ON memory_entries(importance DESC);
  `)

  console.log('[DB] Database initialized successfully (v3 schema with memory)')
}

/**
 * 关闭数据库连接
 */
export function closeDatabase(): void {
  db.close()
}

/**
 * 获取数据库实例
 */
export function getDatabase(): Database.Database {
  return getDb()
}
