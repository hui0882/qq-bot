/**
 * 双层 Markdown 区块长期记忆存储
 *
 * 目录结构（默认 data/memories/<safeUserId>/）：
 * - MEMORY.md：精选核心索引，最多 50 条 / 4096 字符
 * - topics/<topic>.md：按主题归档的详细记忆区块
 * - .sqlite-migration-v1.json：旧 SQLite 记忆一次性迁移标记
 *
 * 所有写入均先写同目录临时文件、fsync，再 rename 原子替换。
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs'
import { randomBytes } from 'crypto'
import { dirname, join, resolve, sep } from 'path'
import type Database from 'better-sqlite3'

// ============ 常量与类型 ============

export const MEMORY_INDEX_FILENAME = 'MEMORY.md'
export const MEMORY_TOPICS_DIRNAME = 'topics'
export const MEMORY_MIGRATION_MARKER = '.sqlite-migration-v1.json'

export const MAX_INDEX_CHARS = 4096
export const MAX_INDEX_ENTRIES = 50
export const MAX_MEMORY_CONTENT_CHARS = 1000
export const MAX_TOPIC_FILE_BYTES = 256 * 1024
export const DEFAULT_MEMORY_TOPICS = ['profile', 'preferences', 'events', 'goals'] as const

export const MEMORY_TOPIC_TITLES: Record<string, string> = {
  profile: '个人档案',
  preferences: '偏好习惯',
  events: '重要事件',
  goals: '长期目标',
}

const CATEGORY_TO_TOPIC: Record<string, string> = {
  profile: 'profile',
  preference: 'preferences',
  event: 'events',
  goal: 'goals',
  summary: 'events',
}

const TOPIC_TO_CATEGORY: Record<string, string> = {
  profile: 'profile',
  preferences: 'preference',
  events: 'event',
  goals: 'goal',
}

const CATEGORY_BLOCK_TITLES: Record<string, string> = {
  profile: '基本信息',
  preference: '偏好习惯',
  event: '重要事件',
  goal: '长期目标',
  summary: '对话摘要',
  fact: '一般记忆',
}

const SENSITIVE_PATTERNS: Array<{ reason: string; pattern: RegExp }> = [
  { reason: '私钥', pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { reason: 'API Token', pattern: /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{12,}\b/ },
  { reason: 'Access Key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { reason: 'JWT', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { reason: 'Bearer Token', pattern: /\bBearer\s+[A-Za-z0-9._-]{12,}\b/i },
  {
    reason: '密钥字段',
    pattern: /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|pwd|secret|token)\s*[:=：]\s*[^\s,，;；]{4,}/i,
  },
  {
    reason: '密码/密钥字段',
    pattern: /(?:密码|口令|密钥|令牌|验证码)\s*(?:是|为|[:=：])\s*[^\s,，。;；]{4,}/,
  },
]

export class InvalidMemoryPathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidMemoryPathError'
  }
}

export class SensitiveMemoryError extends Error {
  readonly reason: string

  constructor(reason: string) {
    super(`检测到疑似${reason}，已拒绝写入长期记忆`)
    this.name = 'SensitiveMemoryError'
    this.reason = reason
  }
}

export interface MemoryIndexEntry {
  date: string
  category: string
  content: string
}

export interface MemoryBlock {
  source: string
  line: number
  blockTitle: string
  topic: string
  date?: string
  category?: string
  content: string
}

export interface SaveMemoryInput {
  content: string
  topic?: string
  category?: string
  date?: string | number
  importance?: number
  /** 是否同步维护 MEMORY.md 精选索引，默认 true */
  addToIndex?: boolean
}

export type MemoryChangeAction = 'ADD' | 'UPDATE' | 'NOOP'

export interface SaveMemoryResult {
  changed: boolean
  action: MemoryChangeAction
  topic: string
  entry: MemoryIndexEntry & { topic: string }
  indexChanged: boolean
  topicChanged: boolean
  archived: Array<MemoryIndexEntry & { topic: string }>
}

export interface ForgetMemoryOptions {
  topic?: string
  exact?: boolean
}

export interface ForgetMemoryResult {
  removed: Array<MemoryIndexEntry & { topic: string; source: string }>
  filesChanged: string[]
}

export type MemoryOperationType = 'ADD' | 'UPDATE' | 'DELETE' | 'NOOP'

export interface MemoryOperation {
  op: MemoryOperationType
  topic?: string
  category?: string
  content?: string
  target?: string
  query?: string
  date?: string
  importance?: number
  reason?: string
}

export interface OperationResult {
  operation: MemoryOperation
  action: MemoryChangeAction | 'DELETE'
  changed: boolean
  topic?: string
  message: string
}

export interface ApplyOperationsResult {
  changed: boolean
  results: OperationResult[]
}

export interface LegacyMemoryProfile {
  key: string
  value: string
  updated_at?: number
}

export interface LegacyMemoryEntry {
  memory_type: string
  content: string
  importance?: number
  created_at?: number
}

export interface LegacyMemorySnapshot {
  profiles: LegacyMemoryProfile[]
  summary: string | null
  summaryUpdatedAt?: number
  entries: LegacyMemoryEntry[]
}

export interface MigrationMarker {
  version: 1
  migratedAt: number
  importedProfiles: number
  importedEntries: number
  hasSummary: boolean
  skippedSensitive: number
}

export interface MigrateResult extends MigrationMarker {
  alreadyMigrated: boolean
  filesChanged: string[]
}

export interface MarkdownMemoryStoreOptions {
  /** 自定义记忆根目录（测试使用临时目录） */
  rootDir?: string
  maxIndexChars?: number
  maxIndexEntries?: number
  maxFileBytes?: number
  /** 测试或自定义迁移数据源；默认读取已注入的 SQLite 单例 */
  legacyLoader?: (userId: string) => LegacyMemorySnapshot | null
  /** 是否在首次初始化用户目录时迁移旧 SQLite 数据，默认 true */
  migrateFromSqlite?: boolean
  now?: () => number
}

// ============ 路径与安全 ============

export function getDefaultMemoryRoot(): string {
  const override = process.env.NAPCAT_MEMORY_ROOT?.trim()
  return override ? resolve(override) : join(process.cwd(), 'data', 'memories')
}

/** 校验用户 ID 可安全作为单级目录名 */
export function safeUserId(userId: string): string {
  if (typeof userId !== 'string') {
    throw new InvalidMemoryPathError('用户 ID 必须是字符串')
  }
  const value = userId.normalize('NFKC').trim()
  if (!value) {
    throw new InvalidMemoryPathError('用户 ID 不能为空')
  }
  if (
    value === '.'
    || value === '..'
    || value.includes('..')
    || value.includes('/')
    || value.includes('\\')
    || /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new InvalidMemoryPathError('用户 ID 包含非法路径字符')
  }
  if (!/^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,63}$/u.test(value)) {
    throw new InvalidMemoryPathError('用户 ID 含不支持的字符或长度超过 64')
  }
  return value
}

/** 校验主题名并规范化为小写安全 slug */
export function safeTopicName(topic: string): string {
  if (typeof topic !== 'string') {
    throw new InvalidMemoryPathError('主题名必须是字符串')
  }
  let value = topic.normalize('NFKC').trim().toLowerCase()
  if (value.endsWith('.md')) value = value.slice(0, -3)
  if (
    !value
    || value === '.'
    || value === '..'
    || value.includes('..')
    || value.includes('/')
    || value.includes('\\')
    || /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new InvalidMemoryPathError('主题名包含非法路径字符')
  }
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(value)) {
    throw new InvalidMemoryPathError('主题名需为 1-40 位小写字母、数字、下划线或短横线')
  }
  return value
}

function ensureInsideRoot(root: string, target: string): string {
  const resolvedRoot = resolve(root)
  const resolvedTarget = resolve(target)
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(`${resolvedRoot}${sep}`)) {
    throw new InvalidMemoryPathError('目标路径越界')
  }
  return resolvedTarget
}

export function topicTitle(topic: string): string {
  const safe = safeTopicName(topic)
  return MEMORY_TOPIC_TITLES[safe] || `主题：${safe}`
}

export function blockTitleForCategory(category: string, topic?: string): string {
  return CATEGORY_BLOCK_TITLES[category] || (topic ? topicTitle(topic) : '一般记忆')
}

export function topicForCategory(category: string): string {
  return CATEGORY_TO_TOPIC[category] || safeTopicName(category || 'general')
}

export function categoryForTopic(topic: string): string {
  const safe = safeTopicName(topic)
  return TOPIC_TO_CATEGORY[safe] || safe
}

// ============ 内容、日期与敏感信息 ============

export function toSingleLine(content: string): string {
  return String(content).replace(/\r\n|\r|\n/g, ' ').replace(/[ \t]+/g, ' ').trim()
}

export function normalizeMemoryContent(content: string): string {
  return toSingleLine(content)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

export function detectSensitiveMemory(content: string): string | null {
  for (const { reason, pattern } of SENSITIVE_PATTERNS) {
    if (pattern.test(content)) return reason
  }
  return null
}

export function formatMemoryDate(timestamp: number | Date = Date.now()): string {
  const ms = timestamp instanceof Date ? timestamp.getTime() : timestamp
  const shanghai = new Date(ms + 8 * 60 * 60 * 1000)
  const year = shanghai.getUTCFullYear()
  const month = String(shanghai.getUTCMonth() + 1).padStart(2, '0')
  const day = String(shanghai.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function normalizeDate(input: string | number | undefined, now: () => number): string {
  if (input === undefined) return formatMemoryDate(now())
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) throw new Error('记忆日期无效')
    return formatMemoryDate(input)
  }
  const value = input.trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error('记忆日期需为 YYYY-MM-DD')
  }
  const [y, m, d] = value.split('-').map(Number)
  const check = new Date(Date.UTC(y, m - 1, d))
  if (
    check.getUTCFullYear() !== y
    || check.getUTCMonth() !== m - 1
    || check.getUTCDate() !== d
  ) {
    throw new Error('记忆日期无效')
  }
  return value
}

function normalizeCategory(category: string | undefined, topic: string): string {
  const raw = (category || categoryForTopic(topic)).trim().toLowerCase()
  if (/^[a-z][a-z0-9_-]{0,31}$/.test(raw)) return raw
  return 'fact'
}

function semanticTokens(content: string): Set<string> {
  const normalized = content.normalize('NFKC').toLowerCase()
  const tokens = new Set<string>()
  for (const word of normalized.match(/[a-z0-9]+/g) || []) {
    if (word.length >= 2) tokens.add(word)
  }
  for (const run of normalized.match(/[\u3400-\u9fff]+/g) || []) {
    if (run.length === 1) {
      tokens.add(run)
    } else {
      for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2))
    }
  }
  return tokens
}

export function semanticSimilarity(a: string, b: string): number {
  const na = normalizeMemoryContent(a)
  const nb = normalizeMemoryContent(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  const ta = semanticTokens(a)
  const tb = semanticTokens(b)
  if (ta.size === 0 || tb.size === 0) return 0
  let intersection = 0
  for (const token of ta) {
    if (tb.has(token)) intersection++
  }
  const union = ta.size + tb.size - intersection
  return union === 0 ? 0 : intersection / union
}

function extractProfileKey(content: string): string | null {
  const match = toSingleLine(content).match(/^([^:：]{1,48})[:：]\s*(.+)$/)
  return match ? normalizeMemoryContent(match[1]) : null
}

function matchesQuery(content: string, query: string, exact: boolean): boolean {
  const normalizedContent = normalizeMemoryContent(content)
  const normalizedQuery = normalizeMemoryContent(query)
  if (!normalizedQuery) return false
  if (normalizedContent === normalizedQuery) return true
  if (exact) return false
  if (normalizedContent.includes(normalizedQuery)) return true

  const queryTokens = semanticTokens(query)
  if (queryTokens.size === 0) return false
  const contentTokens = semanticTokens(content)
  let matched = 0
  for (const token of queryTokens) {
    if (contentTokens.has(token) || normalizedContent.includes(token)) matched++
  }
  return matched === queryTokens.size
}

// ============ Markdown 解析与序列化 ============

const META_BULLET_RE = /^-\s+\[(\d{4}-\d{2}-\d{2})\]\[([a-z][a-z0-9_-]*)\]\s+(.+)$/
const ANY_BULLET_RE = /^-\s+(.+)$/

function indexHeader(): string {
  return '# 核心记忆索引\n\n'
    + '> 精选长期核心记忆索引（最多 50 条 / 4096 字符）。深层细节请按需检索 `topics/`。\n\n'
}

function serializeIndex(entries: MemoryIndexEntry[]): string {
  return indexHeader() + entries
    .map(entry => `- [${entry.date}][${entry.category}] ${toSingleLine(entry.content)}`)
    .join('\n') + (entries.length > 0 ? '\n' : '')
}

function serializeTopic(topic: string, entries: MemoryIndexEntry[]): string {
  const sections = new Map<string, MemoryIndexEntry[]>()
  for (const entry of entries) {
    const title = blockTitleForCategory(entry.category, topic)
    const group = sections.get(title) || []
    group.push(entry)
    sections.set(title, group)
  }

  let output = `# ${topicTitle(topic)}\n\n> 主题区块：${topic}\n`
  for (const [title, group] of sections) {
    output += `\n## ${title}\n\n`
    output += group
      .map(entry => `- [${entry.date}][${entry.category}] ${toSingleLine(entry.content)}`)
      .join('\n')
    output += '\n'
  }
  return output
}

function parseMarkdownBlocks(
  text: string,
  source: string,
  topic: string,
): MemoryBlock[] {
  const blocks: MemoryBlock[] = []
  const lines = text.split(/\r?\n/)
  let blockTitle = topic === '__index__' ? '核心记忆索引' : topicTitle(topic)
  let paragraph: string[] = []
  let paragraphStart = 1

  const flushParagraph = () => {
    const content = paragraph.join(' ').trim()
    if (content) {
      blocks.push({
        source,
        line: paragraphStart,
        blockTitle,
        topic: topic === '__index__' ? topicForCategory('fact') : topic,
        content,
      })
    }
    paragraph = []
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const lineNo = i + 1

    if (!line.trim()) {
      flushParagraph()
      continue
    }

    const heading = line.match(/^#{1,6}\s+(.+)$/)
    if (heading) {
      flushParagraph()
      if (!(line.startsWith('# ') && topic === '__index__')) {
        blockTitle = heading[1].trim()
      }
      continue
    }

    if (/^>\s?/.test(line) || /^<!--/.test(line)) {
      flushParagraph()
      continue
    }

    const meta = line.match(META_BULLET_RE)
    if (meta) {
      flushParagraph()
      blocks.push({
        source,
        line: lineNo,
        blockTitle,
        topic: topic === '__index__' ? topicForCategory(meta[2]) : topic,
        date: meta[1],
        category: meta[2],
        content: meta[3].trim(),
      })
      continue
    }

    const plainBullet = line.match(ANY_BULLET_RE)
    if (plainBullet) {
      flushParagraph()
      blocks.push({
        source,
        line: lineNo,
        blockTitle,
        topic: topic === '__index__' ? topicForCategory('fact') : topic,
        content: plainBullet[1].trim(),
      })
      continue
    }

    if (paragraph.length === 0) paragraphStart = lineNo
    paragraph.push(line.trim())
  }

  flushParagraph()
  return blocks
}

export function parseMemoryIndex(text: string): MemoryIndexEntry[] {
  return parseMarkdownBlocks(text, MEMORY_INDEX_FILENAME, '__index__')
    .filter(block => block.date && block.category)
    .map(block => ({
      date: block.date!,
      category: block.category!,
      content: block.content,
    }))
}

export function parseTopicMarkdown(text: string, topic: string): MemoryIndexEntry[] {
  const safe = safeTopicName(topic)
  return parseMarkdownBlocks(text, `${MEMORY_TOPICS_DIRNAME}/${safe}.md`, safe)
    .map(block => ({
      date: block.date || formatMemoryDate(),
      category: block.category || categoryForTopic(safe),
      content: block.content,
    }))
}

// ============ 内部数据操作 ============

function findMatchingIndex(
  entries: MemoryIndexEntry[],
  candidate: MemoryIndexEntry,
  fuzzy = true,
): number {
  if (candidate.category === 'profile') {
    const candidateKey = extractProfileKey(candidate.content)
    if (candidateKey) {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]
        if (entry.category !== 'profile') continue
        if (extractProfileKey(entry.content) === candidateKey) return i
      }
    }
  }

  const normalized = normalizeMemoryContent(candidate.content)
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].category !== candidate.category) continue
    if (normalizeMemoryContent(entries[i].content) === normalized) return i
  }

  if (fuzzy) {
    const candidateNumbers = candidate.content.match(/\d+/g)?.join('|') || null
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].category !== candidate.category) continue
      // 编号/日期等数字不同的条目视为不同事实，避免把“条目 1 / 条目 2”合并
      const existingNumbers = entries[i].content.match(/\d+/g)?.join('|') || null
      if (candidateNumbers !== existingNumbers) continue
      if (semanticSimilarity(entries[i].content, candidate.content) >= 0.72) return i
    }
  }
  return -1
}

function upsertEntry(
  entries: MemoryIndexEntry[],
  candidate: MemoryIndexEntry,
): { action: MemoryChangeAction; changed: boolean } {
  const index = findMatchingIndex(entries, candidate)
  if (index === -1) {
    entries.push(candidate)
    return { action: 'ADD', changed: true }
  }

  const existing = entries[index]
  const changed =
    existing.date !== candidate.date
    || existing.category !== candidate.category
    || existing.content !== candidate.content
  if (changed) entries[index] = candidate
  return { action: changed ? 'UPDATE' : 'NOOP', changed }
}

function indexPriority(category: string): number {
  if (category === 'profile' || category === 'goal') return 3
  if (category === 'preference') return 2
  if (category === 'event') return 1
  return 0
}

function enforceIndexLimit(
  entries: MemoryIndexEntry[],
  maxChars: number,
  maxEntries: number,
): { kept: MemoryIndexEntry[]; archived: MemoryIndexEntry[] } {
  if (
    entries.length <= maxEntries
    && serializeIndex(entries).length <= maxChars
  ) {
    return { kept: entries, archived: [] }
  }

  const ranked = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const priorityDiff = indexPriority(b.entry.category) - indexPriority(a.entry.category)
      if (priorityDiff !== 0) return priorityDiff
      const dateDiff = b.entry.date.localeCompare(a.entry.date)
      if (dateDiff !== 0) return dateDiff
      return a.index - b.index
    })

  const keptIndexes = new Set<number>()
  for (const candidate of ranked) {
    if (keptIndexes.size >= maxEntries) break
    const prospective = entries.filter((_, i) => keptIndexes.has(i) || i === candidate.index)
    if (serializeIndex(prospective).length <= maxChars) {
      keptIndexes.add(candidate.index)
    }
  }

  return {
    kept: entries.filter((_, i) => keptIndexes.has(i)),
    archived: entries.filter((_, i) => !keptIndexes.has(i)),
  }
}

// ============ 存储引擎 ============

export class MarkdownMemoryStore {
  private readonly rootDir: string
  private readonly maxIndexChars: number
  private readonly maxIndexEntries: number
  private readonly maxFileBytes: number
  private readonly legacyLoader?: (userId: string) => LegacyMemorySnapshot | null
  private readonly migrateFromSqlite: boolean
  private readonly now: () => number

  constructor(options: MarkdownMemoryStoreOptions = {}) {
    this.rootDir = resolve(options.rootDir || getDefaultMemoryRoot())
    const requestedChars = Math.floor(options.maxIndexChars ?? MAX_INDEX_CHARS)
    this.maxIndexChars = Math.max(serializeIndex([]).length + 1, requestedChars)
    this.maxIndexEntries = Math.max(1, Math.floor(options.maxIndexEntries ?? MAX_INDEX_ENTRIES))
    this.maxFileBytes = Math.max(1024, Math.floor(options.maxFileBytes ?? MAX_TOPIC_FILE_BYTES))
    this.legacyLoader = options.legacyLoader
    this.migrateFromSqlite = options.migrateFromSqlite !== false
    this.now = options.now || (() => Date.now())
  }

  getRootDir(): string {
    return this.rootDir
  }

  getUserDir(userId: string): string {
    const safe = safeUserId(userId)
    return ensureInsideRoot(this.rootDir, join(this.rootDir, safe))
  }

  getMemoryIndexPath(userId: string): string {
    return join(this.getUserDir(userId), MEMORY_INDEX_FILENAME)
  }

  getTopicsDir(userId: string): string {
    return join(this.getUserDir(userId), MEMORY_TOPICS_DIRNAME)
  }

  getTopicPath(userId: string, topic: string): string {
    const safe = safeTopicName(topic)
    return ensureInsideRoot(this.rootDir, join(this.getTopicsDir(userId), `${safe}.md`))
  }

  /**
   * 首次初始化用户 Markdown 目录，并执行一次幂等 SQLite 迁移。
   * 返回是否完成了新的迁移写入。
   */
  ensureInitialized(userId: string): boolean {
    const userDir = this.getUserDir(userId)
    mkdirSync(userDir, { recursive: true })

    if (existsSync(this.getMigrationMarkerPath(userId))) {
      if (!existsSync(this.getMemoryIndexPath(userId))) {
        this.atomicWrite(this.getMemoryIndexPath(userId), serializeIndex([]))
      }
      return false
    }

    let snapshot: LegacyMemorySnapshot | null = null
    if (this.migrateFromSqlite) {
      if (this.legacyLoader) {
        snapshot = this.legacyLoader(userId)
      } else if (hasInjectedDatabase()) {
        snapshot = loadLegacyMemorySnapshot(userId)
      }
    }

    if (snapshot) {
      this.migrateLegacyMemory(userId, snapshot)
      return true
    }

    // 尚未接入数据库时只建立空索引，不写迁移标记，避免永久跳过未来迁移。
    if (!existsSync(this.getMemoryIndexPath(userId))) {
      this.atomicWrite(this.getMemoryIndexPath(userId), serializeIndex([]))
    }
    return false
  }

  /** 只读核心索引（不会创建目录或触发迁移），供每轮 Prompt 前缀加载 */
  getIndexText(userId: string): string {
    const path = this.getMemoryIndexPath(userId)
    if (!existsSync(path)) return ''
    const size = statSync(path).size
    const text = size > this.maxIndexChars * 4
      ? readFileBounded(path, this.maxIndexChars * 4)
      : readFileSync(path, 'utf8')
    return text.length > this.maxIndexChars ? text.slice(0, this.maxIndexChars) : text
  }

  /** getIndexText 的语义别名 */
  getMemoryIndex(userId: string): string {
    return this.getIndexText(userId)
  }

  getIndexEntries(userId: string): MemoryIndexEntry[] {
    return parseMemoryIndex(this.getIndexText(userId))
  }

  listTopics(userId: string): string[] {
    const dir = this.getTopicsDir(userId)
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter(name => name.endsWith('.md') && !name.startsWith('.'))
      .map(name => name.slice(0, -3))
      .map(name => {
        try {
          return safeTopicName(name)
        } catch {
          return ''
        }
      })
      .filter(Boolean)
      .sort()
  }

  readTopic(userId: string, topic: string): string | null {
    this.ensureInitialized(userId)
    const path = this.getTopicPath(userId, topic)
    if (!existsSync(path)) return null
    return readFileSync(path, 'utf8')
  }

  readTopicEntries(userId: string, topic: string): MemoryIndexEntry[] {
    const text = this.readTopic(userId, topic)
    return text ? parseTopicMarkdown(text, safeTopicName(topic)) : []
  }

  /** 有界读取所有区块，供检索器构造片段 */
  collectBlocks(
    userId: string,
    options: { maxFiles?: number; maxFileBytes?: number } = {},
  ): MemoryBlock[] {
    this.ensureInitialized(userId)
    const maxFiles = Math.max(1, Math.min(128, Math.floor(options.maxFiles ?? 64)))
    const maxBytes = Math.max(1024, Math.min(2 * 1024 * 1024, Math.floor(options.maxFileBytes ?? this.maxFileBytes)))
    const blocks: MemoryBlock[] = []
    let filesRead = 0

    const indexBlocks = (): MemoryBlock[] => {
      const path = this.getMemoryIndexPath(userId)
      if (!existsSync(path) || filesRead >= maxFiles) return []
      filesRead++
      const text = readFileBounded(path, maxBytes)
      return parseMarkdownBlocks(text, MEMORY_INDEX_FILENAME, '__index__')
        .filter(block => block.category && block.date)
    }
    blocks.push(...indexBlocks())

    const topicsDir = this.getTopicsDir(userId)
    if (existsSync(topicsDir)) {
      const topicFiles = readdirSync(topicsDir)
        .filter(name => name.endsWith('.md') && !name.startsWith('.'))
        .sort()
      for (const filename of topicFiles) {
        if (filesRead >= maxFiles) break
        const topic = filename.slice(0, -3)
        let safe: string
        try {
          safe = safeTopicName(topic)
        } catch {
          continue
        }
        filesRead++
        const path = join(topicsDir, filename)
        if (!existsSync(path)) continue
        const text = readFileBounded(path, maxBytes)
        blocks.push(...parseMarkdownBlocks(
          text,
          `${MEMORY_TOPICS_DIRNAME}/${safe}.md`,
          safe,
        ).filter(block => block.content.trim().length > 0))
      }
    }

    return blocks
  }

  saveMemory(userId: string, input: SaveMemoryInput): SaveMemoryResult {
    this.ensureInitialized(userId)

    const content = toSingleLine(input.content)
    if (!content) throw new Error('记忆内容不能为空')
    if (content.length > MAX_MEMORY_CONTENT_CHARS) {
      throw new Error(`记忆内容过长，请控制在 ${MAX_MEMORY_CONTENT_CHARS} 字以内`)
    }
    const sensitiveReason = detectSensitiveMemory(content)
    if (sensitiveReason) throw new SensitiveMemoryError(sensitiveReason)

    const topic = safeTopicName(input.topic || topicForCategory(input.category || 'fact'))
    const category = normalizeCategory(input.category, topic)
    const entry: MemoryIndexEntry = {
      date: normalizeDate(input.date, this.now),
      category,
      content,
    }
    const fullEntry = { ...entry, topic }

    // 1. 主题区块写入 / 更新
    const topicPath = this.getTopicPath(userId, topic)
    const topicExists = existsSync(topicPath)
    const topicEntries = topicExists
      ? parseTopicMarkdown(readFileSync(topicPath, 'utf8'), topic)
      : []
    const topicUpsert = upsertEntry(topicEntries, entry)
    const topicChanged = topicUpsert.changed || !topicExists
    if (topicChanged) {
      this.atomicWrite(topicPath, serializeTopic(topic, topicEntries))
    }

    // 2. 核心索引写入 / 更新，并在超限时归档到主题区块（主题已包含完整内容）
    let indexChanged = false
    let archived: Array<MemoryIndexEntry & { topic: string }> = []
    if (input.addToIndex !== false) {
      const indexPath = this.getMemoryIndexPath(userId)
      const indexExists = existsSync(indexPath)
      const indexEntries = indexExists
        ? parseMemoryIndex(readFileSync(indexPath, 'utf8'))
        : []
      const indexUpsert = upsertEntry(indexEntries, entry)
      const limited = enforceIndexLimit(indexEntries, this.maxIndexChars, this.maxIndexEntries)
      archived = limited.archived.map(item => ({ ...item, topic: topicForCategory(item.category) }))
      const serialized = serializeIndex(limited.kept)
      indexChanged = !indexExists || indexUpsert.changed || limited.archived.length > 0
        || serialized !== (indexExists ? readFileSync(indexPath, 'utf8') : '')
      if (indexChanged) this.atomicWrite(indexPath, serialized)
    }

    const action: MemoryChangeAction = topicUpsert.changed
      ? topicUpsert.action
      : (indexChanged ? 'UPDATE' : 'NOOP')

    return {
      changed: topicChanged || indexChanged,
      action,
      topic,
      entry: fullEntry,
      indexChanged,
      topicChanged,
      archived,
    }
  }

  replaceMemory(
    userId: string,
    target: string,
    replacement: SaveMemoryInput,
  ): SaveMemoryResult {
    this.ensureInitialized(userId)
    const targetContent = toSingleLine(target)
    if (!targetContent) throw new Error('待更新记忆不能为空')

    const match = this.findAndRemove(userId, targetContent, {
      topic: replacement.topic,
      exact: false,
      removeAll: false,
    })

    if (match.removed.length === 0) {
      const topic = safeTopicName(replacement.topic || topicForCategory(replacement.category || 'fact'))
      const category = normalizeCategory(replacement.category, topic)
      return {
        changed: false,
        action: 'NOOP',
        topic,
        entry: {
          date: normalizeDate(replacement.date, this.now),
          category,
          content: toSingleLine(replacement.content),
          topic,
        },
        indexChanged: false,
        topicChanged: false,
        archived: [],
      }
    }

    const previous = match.removed[0]
    const category = replacement.category || previous.category || categoryForTopic(previous.topic)
    const topic = replacement.topic || previous.topic || topicForCategory(category)
    const saved = this.saveMemory(userId, {
      ...replacement,
      category,
      topic,
    })
    return {
      ...saved,
      changed: true,
      action: 'UPDATE',
    }
  }

  forgetMemory(
    userId: string,
    query: string,
    options: ForgetMemoryOptions = {},
  ): ForgetMemoryResult {
    this.ensureInitialized(userId)
    const normalizedQuery = toSingleLine(query)
    if (!normalizedQuery) throw new Error('待遗忘记忆关键词不能为空')

    const result = this.findAndRemove(userId, normalizedQuery, {
      topic: options.topic,
      exact: options.exact === true,
      removeAll: true,
    })
    return { removed: result.removed, filesChanged: result.filesChanged }
  }

  applyOperations(
    userId: string,
    operations: MemoryOperation[],
  ): ApplyOperationsResult {
    const results: OperationResult[] = []
    let anyChanged = false

    for (const rawOperation of operations) {
      const op = String(rawOperation.op || '').toUpperCase() as MemoryOperationType
      if (op === 'NOOP') {
        results.push({
          operation: rawOperation,
          action: 'NOOP',
          changed: false,
          topic: rawOperation.topic,
          message: rawOperation.reason || '无变更',
        })
        continue
      }

      if (op === 'ADD') {
        if (!rawOperation.content?.trim()) {
          results.push({ operation: rawOperation, action: 'NOOP', changed: false, message: 'ADD 缺少 content，已跳过' })
          continue
        }
        try {
          const saved = this.saveMemory(userId, {
            content: rawOperation.content,
            topic: rawOperation.topic,
            category: rawOperation.category,
            date: rawOperation.date,
            importance: rawOperation.importance,
          })
          anyChanged = anyChanged || saved.changed
          results.push({
            operation: rawOperation,
            action: saved.action,
            changed: saved.changed,
            topic: saved.topic,
            message: saved.action === 'NOOP' ? '规范化查重命中，无需重复写入' : `${saved.action} topics/${saved.topic}.md`,
          })
        } catch (err) {
          results.push({
            operation: rawOperation,
            action: 'NOOP',
            changed: false,
            message: `ADD 已拒绝：${err instanceof Error ? err.message : '未知错误'}`,
          })
        }
        continue
      }

      if (op === 'UPDATE') {
        const target = rawOperation.target || rawOperation.query
        if (!target?.trim() || !rawOperation.content?.trim()) {
          results.push({ operation: rawOperation, action: 'NOOP', changed: false, message: 'UPDATE 缺少 target 或 content，已跳过' })
          continue
        }
        try {
          const saved = this.replaceMemory(userId, target, {
            content: rawOperation.content,
            topic: rawOperation.topic,
            category: rawOperation.category,
            date: rawOperation.date,
            importance: rawOperation.importance,
          })
          anyChanged = anyChanged || saved.changed
          results.push({
            operation: rawOperation,
            action: saved.action,
            changed: saved.changed,
            topic: saved.topic,
            message: saved.action === 'NOOP' ? '未找到待更新记忆' : `UPDATE topics/${saved.topic}.md`,
          })
        } catch (err) {
          results.push({
            operation: rawOperation,
            action: 'NOOP',
            changed: false,
            message: `UPDATE 已拒绝：${err instanceof Error ? err.message : '未知错误'}`,
          })
        }
        continue
      }

      if (op === 'DELETE') {
        const target = rawOperation.target || rawOperation.query || rawOperation.content
        if (!target?.trim()) {
          results.push({ operation: rawOperation, action: 'NOOP', changed: false, message: 'DELETE 缺少 target，已跳过' })
          continue
        }
        try {
          const forgotten = this.forgetMemory(userId, target, {
            topic: rawOperation.topic,
            exact: false,
          })
          const changed = forgotten.removed.length > 0
          anyChanged = anyChanged || changed
          results.push({
            operation: rawOperation,
            action: changed ? 'DELETE' : 'NOOP',
            changed,
            topic: rawOperation.topic,
            message: changed ? `DELETE ${forgotten.removed.length} 条` : '未找到待删除记忆',
          })
        } catch (err) {
          results.push({
            operation: rawOperation,
            action: 'NOOP',
            changed: false,
            message: `DELETE 已拒绝：${err instanceof Error ? err.message : '未知错误'}`,
          })
        }
        continue
      }

      results.push({
        operation: rawOperation,
        action: 'NOOP',
        changed: false,
        message: `未知记忆操作 ${rawOperation.op}，已跳过`,
      })
    }

    return { changed: anyChanged, results }
  }

  // ============ 迁移 ============

  getMigrationMarkerPath(userId: string): string {
    return join(this.getUserDir(userId), MEMORY_MIGRATION_MARKER)
  }

  isLegacyMigrationDone(userId: string): boolean {
    return existsSync(this.getMigrationMarkerPath(userId))
  }

  migrateLegacyMemory(
    userId: string,
    snapshot: LegacyMemorySnapshot,
  ): MigrateResult {
    const userDir = this.getUserDir(userId)
    mkdirSync(userDir, { recursive: true })
    const markerPath = this.getMigrationMarkerPath(userId)

    if (existsSync(markerPath)) {
      const existing = readMarker(markerPath)
      return {
        ...(existing || {
          version: 1 as const,
          migratedAt: this.now(),
          importedProfiles: 0,
          importedEntries: 0,
          hasSummary: false,
          skippedSensitive: 0,
        }),
        alreadyMigrated: true,
        filesChanged: [],
      }
    }

    const filesChanged: string[] = []
    let skippedSensitive = 0
    let importedProfiles = 0
    let importedEntries = 0

    const indexPath = this.getMemoryIndexPath(userId)
    const indexEntries = existsSync(indexPath)
      ? parseMemoryIndex(readFileSync(indexPath, 'utf8'))
      : []
    const topicEntries = new Map<string, MemoryIndexEntry[]>()
    const loadTopicEntries = (topic: string): MemoryIndexEntry[] => {
      if (topicEntries.has(topic)) return topicEntries.get(topic)!
      const path = this.getTopicPath(userId, topic)
      const parsed = existsSync(path)
        ? parseTopicMarkdown(readFileSync(path, 'utf8'), topic)
        : []
      topicEntries.set(topic, parsed)
      return parsed
    }

    const queue = (topic: string, entry: MemoryIndexEntry, addToIndex: boolean) => {
      if (!entry.content.trim()) return
      if (detectSensitiveMemory(entry.content)) {
        skippedSensitive++
        return
      }
      const list = loadTopicEntries(topic)
      upsertEntry(list, entry)
      if (addToIndex) upsertEntry(indexEntries, entry)
    }

    for (const profile of snapshot.profiles) {
      const content = toSingleLine(`${profile.key}: ${profile.value}`)
      if (!content || content === ':') continue
      queue('profile', {
        date: formatMemoryDate(profile.updated_at || this.now()),
        category: 'profile',
        content,
      }, true)
      importedProfiles++
    }

    if (snapshot.summary?.trim()) {
      // 摘要较长，仅归档到 events 主题，不占用核心索引额度
      queue('events', {
        date: formatMemoryDate(snapshot.summaryUpdatedAt || this.now()),
        category: 'summary',
        content: toSingleLine(snapshot.summary),
      }, false)
    }

    for (const entry of snapshot.entries) {
      const rawType = entry.memory_type.toLowerCase()
      const topic = rawType === 'profile'
        ? 'profile'
        : rawType === 'preference'
          ? 'preferences'
          : rawType === 'goal'
            ? 'goals'
            : 'events'
      const category = rawType === 'profile'
        ? 'profile'
        : rawType === 'preference'
          ? 'preference'
          : rawType === 'goal'
            ? 'goal'
            : 'event'
      queue(topic, {
        date: formatMemoryDate(entry.created_at || this.now()),
        category,
        content: toSingleLine(entry.content),
      }, true)
      importedEntries++
    }

    // 写入各主题区块
    for (const [topic, entries] of topicEntries) {
      if (entries.length === 0) continue
      const topicPath = this.getTopicPath(userId, topic)
      const serialized = serializeTopic(topic, entries)
      const current = existsSync(topicPath) ? readFileSync(topicPath, 'utf8') : null
      if (current !== serialized) {
        this.atomicWrite(topicPath, serialized)
        filesChanged.push(`${MEMORY_TOPICS_DIRNAME}/${topic}.md`)
      }
    }

    const limited = enforceIndexLimit(indexEntries, this.maxIndexChars, this.maxIndexEntries)
    // 被挤出索引的条目已存在于相应主题区块，这里只需保证索引精炼
    const serializedIndex = serializeIndex(limited.kept)
    const currentIndex = existsSync(indexPath) ? readFileSync(indexPath, 'utf8') : null
    if (currentIndex !== serializedIndex) {
      this.atomicWrite(indexPath, serializedIndex)
      filesChanged.push(MEMORY_INDEX_FILENAME)
    }

    const marker: MigrationMarker = {
      version: 1,
      migratedAt: this.now(),
      importedProfiles,
      importedEntries,
      hasSummary: !!snapshot.summary?.trim(),
      skippedSensitive,
    }
    this.atomicWrite(markerPath, JSON.stringify(marker, null, 2) + '\n')

    return { ...marker, alreadyMigrated: false, filesChanged }
  }

  deleteUserMemory(userId: string): void {
    const userDir = this.getUserDir(userId)
    ensureInsideRoot(this.rootDir, userDir)
    rmSync(userDir, { recursive: true, force: true })
  }

  // ============ 私有实现 ============

  private findAndRemove(
    userId: string,
    query: string,
    options: { topic?: string; exact: boolean; removeAll: boolean },
  ): { removed: Array<MemoryIndexEntry & { topic: string; source: string }>; filesChanged: string[] } {
    const removed: Array<MemoryIndexEntry & { topic: string; source: string }> = []
    const filesChanged: string[] = []
    const specifiedTopic = options.topic ? safeTopicName(options.topic) : undefined
    const removeAll = options.removeAll

    // 1. 核心索引
    const indexPath = this.getMemoryIndexPath(userId)
    if (existsSync(indexPath)) {
      const original = readFileSync(indexPath, 'utf8')
      const entries = parseMemoryIndex(original)
      const kept: MemoryIndexEntry[] = []
      let removedFromIndex = false

      for (const entry of entries) {
        const topicMatches = !specifiedTopic
          || topicForCategory(entry.category) === specifiedTopic
          || entry.category === specifiedTopic
        const matched = topicMatches && matchesQuery(entry.content, query, options.exact)
        if (matched && (removeAll || !removedFromIndex)) {
          removed.push({
            ...entry,
            topic: topicForCategory(entry.category),
            source: MEMORY_INDEX_FILENAME,
          })
          removedFromIndex = true
          continue
        }
        kept.push(entry)
      }

      if (removedFromIndex) {
        const serialized = serializeIndex(kept)
        if (serialized !== original) {
          this.atomicWrite(indexPath, serialized)
          filesChanged.push(MEMORY_INDEX_FILENAME)
        }
      }
    }

    // 2. 主题区块。非 removeAll 时优先删除索引中命中的同一条目；
    // 若仅主题区块命中，则删除所选区块中的第一条匹配项。
    const indexedTarget = !removeAll && removed.length > 0 ? removed[0] : null
    const topics = specifiedTopic ? [specifiedTopic] : this.listTopics(userId)
    for (const topic of topics) {
      if (!removeAll && removed.length > 0 && removed.some(item => item.source !== MEMORY_INDEX_FILENAME)) {
        break
      }
      const path = this.getTopicPath(userId, topic)
      if (!existsSync(path)) continue
      const original = readFileSync(path, 'utf8')
      const entries = parseTopicMarkdown(original, topic)
      const kept: MemoryIndexEntry[] = []
      let removedInFile = false

      for (const entry of entries) {
        let matched: boolean
        if (removeAll) {
          matched = matchesQuery(entry.content, query, options.exact)
        } else if (indexedTarget) {
          // 从主题中移除索引命中的同一条记忆（规范化后完全一致）
          matched = normalizeMemoryContent(entry.content) === normalizeMemoryContent(indexedTarget.content)
        } else {
          matched = matchesQuery(entry.content, query, options.exact)
        }

        if (matched && (removeAll || !removedInFile)) {
          removed.push({
            ...entry,
            topic,
            source: `${MEMORY_TOPICS_DIRNAME}/${topic}.md`,
          })
          removedInFile = true
          continue
        }
        kept.push(entry)
      }

      if (removedInFile) {
        const serialized = serializeTopic(topic, kept)
        if (serialized !== original) {
          this.atomicWrite(path, serialized)
          filesChanged.push(`${MEMORY_TOPICS_DIRNAME}/${topic}.md`)
        }
        if (!removeAll) break
      }
    }

    return { removed, filesChanged }
  }

  private atomicWrite(filePath: string, content: string): void {
    mkdirSync(dirname(filePath), { recursive: true })
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`
    try {
      writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600 })
      const fd = openSync(tempPath, 'r+')
      try {
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(tempPath, filePath)
    } catch (err) {
      try {
        unlinkSync(tempPath)
      } catch {
        // 清理失败不掩盖原始异常
      }
      throw err
    }
  }
}

// ============ 迁移辅助 ============

function hasInjectedDatabase(): boolean {
  return !!(globalThis as unknown as { __db?: unknown }).__db
}

export function loadLegacyMemorySnapshot(userId: string): LegacyMemorySnapshot | null {
  const injected = (globalThis as unknown as { __db?: Database.Database }).__db
  if (!injected) return null

  try {
    const tables = new Set(
      (injected.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('memory_profiles','memory_summaries','memory_entries')",
      ).all() as Array<{ name: string }>).map(row => row.name),
    )

    const profiles = tables.has('memory_profiles')
      ? injected.prepare(
        'SELECT key, value, updated_at FROM memory_profiles WHERE user_id = ? ORDER BY updated_at ASC, id ASC',
      ).all(userId) as LegacyMemoryProfile[]
      : []

    const summaryRow = tables.has('memory_summaries')
      ? injected.prepare(
        'SELECT summary, updated_at FROM memory_summaries WHERE user_id = ? LIMIT 1',
      ).get(userId) as { summary: string; updated_at: number } | undefined
      : undefined

    const entries = tables.has('memory_entries')
      ? injected.prepare(
        'SELECT memory_type, content, importance, created_at FROM memory_entries WHERE user_id = ? ORDER BY created_at ASC, id ASC',
      ).all(userId) as LegacyMemoryEntry[]
      : []

    return {
      profiles,
      summary: summaryRow?.summary || null,
      summaryUpdatedAt: summaryRow?.updated_at,
      entries,
    }
  } catch (err) {
    console.error('[MarkdownMemoryStore] 读取旧 SQLite 记忆失败，保留迁移重试机会:', err)
    return null
  }
}

function readMarker(path: string): MigrationMarker | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<MigrationMarker>
    if (parsed.version !== 1) return null
    return {
      version: 1,
      migratedAt: Number(parsed.migratedAt) || 0,
      importedProfiles: Number(parsed.importedProfiles) || 0,
      importedEntries: Number(parsed.importedEntries) || 0,
      hasSummary: parsed.hasSummary === true,
      skippedSensitive: Number(parsed.skippedSensitive) || 0,
    }
  } catch {
    return null
  }
}

function readFileBounded(path: string, maxBytes: number): string {
  const fd = openSync(path, 'r')
  try {
    const size = Math.min(statSync(path).size, maxBytes)
    if (size <= 0) return ''
    const buffer = Buffer.allocUnsafe(size)
    let filled = 0
    while (filled < size) {
      const read = readSync(fd, buffer, filled, size - filled, filled)
      if (read <= 0) break
      filled += read
    }
    return buffer.subarray(0, filled).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

// ============ 单例 ============

const globalForMarkdownStore = globalThis as unknown as { __markdownMemoryStore?: MarkdownMemoryStore }

export function getMarkdownMemoryStore(): MarkdownMemoryStore {
  if (!globalForMarkdownStore.__markdownMemoryStore) {
    globalForMarkdownStore.__markdownMemoryStore = new MarkdownMemoryStore()
  }
  return globalForMarkdownStore.__markdownMemoryStore
}

export function createMarkdownMemoryStore(options: MarkdownMemoryStoreOptions = {}): MarkdownMemoryStore {
  return new MarkdownMemoryStore(options)
}

export const markdownStore = new Proxy({} as MarkdownMemoryStore, {
  get(_target, property) {
    const instance = getMarkdownMemoryStore()
    const value = Reflect.get(instance, property, instance)
    return typeof value === 'function' ? value.bind(instance) : value
  },
})

/** 删除用户 Markdown 记忆目录（供 deleteUser 调用） */
export function deleteUserMemoryDirectory(userId: string, rootDir: string = getDefaultMemoryRoot()): void {
  const safe = safeUserId(userId)
  const root = resolve(rootDir)
  const target = ensureInsideRoot(root, join(root, safe))
  rmSync(target, { recursive: true, force: true })
}

/** 兼容语义别名：Markdown 双层区块存储 */
export { MarkdownMemoryStore as MarkdownStore }
