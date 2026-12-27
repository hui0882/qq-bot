/**
 * Memory Worker
 *
 * 异步记忆整理后台任务（Mem0 式 ADD / UPDATE / DELETE / NOOP）
 *
 * 流程：
 * 1. 定时扫描未处理消息
 * 2. 按用户分组，检查是否达到触发阈值
 * 3. 调用 Memory Agent (LLM) 输出结构化操作与摘要
 * 4. 仅在真实变更时写入 Markdown 记忆文件并刷新缓存
 *
 * 全局并发上限 2，适配 2c2g 低配置并避免瞬时 429 峰值。
 */

import { memoryManager } from './manager'
import { callLLM } from '../ai/llm-client'
import { configManager } from '../config'
import { getUserAIConfig } from '../db/queries/ai'
import { logger } from '../logger'
import type { MemoryMessage } from './store'
import { markdownStore, type MemoryOperation } from './markdown-store'

// ============ 配置 ============

/** 触发记忆整理的未处理消息阈值 */
const TRIGGER_THRESHOLD = 5

/** Worker 扫描间隔（毫秒） */
const SCAN_INTERVAL = 2 * 60 * 1000  // 2 分钟

/** 每次处理的最大消息数 */
const MAX_MESSAGES_PER_BATCH = 30

/** 全局整理并发上限（2c2g 资源与 429 保护） */
export const MEMORY_WORKER_MAX_CONCURRENCY = 2

// ============ Memory Agent Prompt ============

const MEMORY_AGENT_PROMPT = `你是一个记忆管理助手。你的任务是分析用户近期对话，将重要信息整理为 Mem0 风格操作。

必须输出一个 JSON 对象，包含：
{
  "operations": [
    {
      "op": "ADD | UPDATE | DELETE | NOOP",
      "topic": "profile | preferences | events | goals | 自定义安全 slug",
      "category": "profile | preference | event | goal | fact",
      "content": "新增或更新后的完整记忆内容",
      "target": "UPDATE/DELETE 要修改的旧记忆原文",
      "reason": "简短原因"
    }
  ],
  "summary": "对话摘要（一段话，不超过100字）"
}

规则：
1. 对照「当前核心记忆索引」和上下文，先判断已有记忆：
   - ADD：全新且长期有用的稳定事实（偏好、画像、目标、重大事件）
   - UPDATE：旧事实过时、被纠正或需要合并；target 必须填写旧条目原文，content 填更新后的完整条目
   - DELETE：旧事实明确失效或被用户否定；target 填旧条目原文
   - NOOP：没有新信息或与已有记忆重复，不产生变更
2. 禁止无脑重复添加相同或近义记忆；摘要只放 summary，不要重复写成 operations
3. 只提取对话中明确表达的信息，不猜测；临时寒暄、一次性信息不要写入
4. 禁止把密码、验证码、API Key、Token、密钥写入任何记忆
5. 若没有长期记忆变更，返回 {"operations":[{"op":"NOOP","reason":"无新增长期记忆"}],"summary":"..."}

当前时间（Asia/Shanghai）：
{now}

当前用户画像（旧 SQLite 遗留，仅供分析）：
{profiles}

当前摘要：
{summary}

当前核心记忆索引（MEMORY.md）：
{memory_index}

近期对话：
{messages}

请只输出 JSON：`

// ============ JSON 提取（解析容错） ============

/**
 * 从 LLM 响应文本中提取首个完整的 JSON 对象字符串
 *
 * 容错策略（LLM 可能不严格遵守"只输出 JSON"指令）：
 * 1. 剥离 markdown 代码栅栏（```json ... ``` / ``` ... ```）
 * 2. 允许 JSON 前后有其他说明文本，从首个 '{' 开始按括号配对截取平衡块
 *    （正确跳过字符串字面量内的 '{' '}' 和转义引号）
 */
export function extractJsonBlock(content: string): string | null {
  if (!content) return null

  let text = content.trim()

  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fenceMatch) {
    text = fenceMatch[1].trim()
  }

  const start = text.indexOf('{')
  if (start === -1) return null

  let depth = 0
  let inString = false
  let escaped = false

  for (let i = start; i < text.length; i++) {
    const ch = text.charAt(i)

    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) {
        return text.substring(start, i + 1)
      }
    }
  }

  return null
}

function summarizeForLog(content: string | undefined): string {
  const text = (content ?? '').trim()
  if (!text) return 'empty response'
  return text.length > 200 ? `${text.slice(0, 200)}...` : text
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function formatShanghaiNow(now: Date = new Date()): string {
  const shanghai = new Date(now.getTime() + 8 * 60 * 60 * 1000)
  const y = shanghai.getUTCFullYear()
  const m = String(shanghai.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shanghai.getUTCDate()).padStart(2, '0')
  const hh = String(shanghai.getUTCHours()).padStart(2, '0')
  const mm = String(shanghai.getUTCMinutes()).padStart(2, '0')
  return `${y}-${m}-${d} ${hh}:${mm}`
}

function fillPrompt(template: string, values: Record<string, string>): string {
  return template.replace(/\{(now|profiles|summary|memory_index|messages)\}/g, (_, key: string) => values[key] ?? '')
}

function topicForLegacyType(type: string): { topic: string; category: string } {
  switch (type.toLowerCase()) {
    case 'profile':
      return { topic: 'profile', category: 'profile' }
    case 'preference':
      return { topic: 'preferences', category: 'preference' }
    case 'goal':
      return { topic: 'goals', category: 'goal' }
    case 'event':
    default:
      return { topic: 'events', category: 'event' }
  }
}

// ============ Worker 状态 ============

class MemoryWorkerImpl {
  private timer: NodeJS.Timeout | null = null
  private running = false
  private processing = new Set<string>()
  private activeCount = 0
  private slotWaiters: Array<() => void> = []

  start(): void {
    if (this.timer) return

    this.timer = setInterval(() => this.scan(), SCAN_INTERVAL)
    process.on('exit', () => this.stop())

    console.log(
      `[MemoryWorker] Started with interval=${SCAN_INTERVAL / 1000}s, threshold=${TRIGGER_THRESHOLD}, maxConcurrency=${MEMORY_WORKER_MAX_CONCURRENCY}`,
    )
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    console.log('[MemoryWorker] Stopped')
  }

  async trigger(userId: string): Promise<boolean> {
    return this.processUser(userId)
  }

  getStatus(): {
    running: boolean
    processing: string[]
    activeCount: number
    queuedCount: number
    maxConcurrency: number
  } {
    return {
      running: this.timer !== null,
      processing: Array.from(this.processing),
      activeCount: this.activeCount,
      queuedCount: this.slotWaiters.length,
      maxConcurrency: MEMORY_WORKER_MAX_CONCURRENCY,
    }
  }

  // ============ 并发槽位 ============

  private async acquireSlot(): Promise<void> {
    while (this.activeCount >= MEMORY_WORKER_MAX_CONCURRENCY) {
      await new Promise<void>((resolve) => {
        this.slotWaiters.push(resolve)
      })
    }
    this.activeCount++
  }

  private releaseSlot(): void {
    this.activeCount = Math.max(0, this.activeCount - 1)
    const next = this.slotWaiters.shift()
    if (next) next()
  }

  // ============ 扫描与处理 ============

  private async scan(): Promise<void> {
    if (this.running) return
    this.running = true

    try {
      const unprocessed = memoryManager.getUnprocessedMessages(undefined, 1000)
      const userGroups = new Map<string, MemoryMessage[]>()
      for (const msg of unprocessed) {
        const group = userGroups.get(msg.user_id) || []
        group.push(msg)
        userGroups.set(msg.user_id, group)
      }

      for (const [userId, messages] of userGroups) {
        if (messages.length >= TRIGGER_THRESHOLD && !this.processing.has(userId)) {
          console.log(`[MemoryWorker] Triggering for user ${userId} (${messages.length} unprocessed)`)
          this.processUser(userId).catch((err) => {
            console.error(`[MemoryWorker] Error processing user ${userId}:`, err)
          })
        }
      }
    } catch (err) {
      console.error('[MemoryWorker] Scan error:', err)
    } finally {
      this.running = false
    }
  }

  private async processUser(userId: string): Promise<boolean> {
    if (this.processing.has(userId)) return false
    this.processing.add(userId)
    let slotAcquired = false

    try {
      await this.acquireSlot()
      slotAcquired = true
      return await this.executeProcessing(userId)
    } catch (err) {
      console.error(`[MemoryWorker] Error processing user ${userId}:`, err)
      return false
    } finally {
      if (slotAcquired) this.releaseSlot()
      this.processing.delete(userId)
    }
  }

  private async executeProcessing(userId: string): Promise<boolean> {
    // 1. 获取未处理消息
    const messages = memoryManager.getUnprocessedMessages(userId, MAX_MESSAGES_PER_BATCH)
    if (messages.length === 0) return false

    // 2. 获取当前画像、摘要与 Markdown 核心索引
    const profiles = memoryManager.getProfiles(userId)
    const summary = memoryManager.getSummary(userId)
    const currentSummary = summary?.summary || ''

    const profilesStr = profiles.length > 0
      ? profiles.map(p => `${p.key}: ${p.value}`).join('\n')
      : '暂无'

    const messagesStr = messages
      .map(m => `[${m.role}] ${m.content}`)
      .join('\n')

    const indexText = markdownStore.getIndexText(userId) || '暂无'

    const prompt = fillPrompt(MEMORY_AGENT_PROMPT, {
      now: formatShanghaiNow(),
      profiles: profilesStr,
      summary: currentSummary || '暂无',
      memory_index: indexText,
      messages: messagesStr,
    })

    // 3. 获取 LLM 配置
    const globalConfig = configManager.getConfig().ai
    const userAiConfig = getUserAIConfig(userId)

    const llmConfig = {
      baseUrl: userAiConfig?.base_url || globalConfig.baseUrl,
      apiKey: userAiConfig?.api_key || globalConfig.apiKey,
      model: userAiConfig?.model || globalConfig.model,
      maxTokens: 1024,
      temperature: 0.3,
    }

    // 4. 调用 LLM
    const response = await callLLM({
      messages: [
        { role: 'system', content: '你是一个记忆管理助手，只输出 JSON，不要输出其他内容。' },
        { role: 'user', content: prompt },
      ],
      config: llmConfig,
    })

    if (response.error) {
      console.error(`[MemoryWorker] LLM error for user ${userId}:`, response.error)
      logger.logSystem('MemoryWorker: llm_error', {
        userId,
        messageCount: messages.length,
        error: response.error,
      })
      return false
    }

    // 5. 解析结果
    const result = this.parseResponse(response.content)
    if (!result) {
      // 保持防无限重试：明确记录解析失败与本批已消化消息数，不静默丢弃。
      memoryManager.markProcessed(messages.map(m => m.id))
      const reason = summarizeForLog(response.content)
      console.error(
        `[MemoryWorker] Give up parsing for user ${userId} (${messages.length} messages marked processed): ${reason}`,
      )
      logger.logSystem('MemoryWorker: parse_failed', {
        userId,
        messageCount: messages.length,
        reason,
      })
      return false
    }

    // 6. 按 ADD / UPDATE / DELETE / NOOP 落地到 Markdown
    const operations = this.toMemoryOperations(result)
    const applied = operations.length > 0
      ? markdownStore.applyOperations(userId, operations)
      : { changed: false, results: [] }

    if (result.invalidOperations > 0) {
      console.warn(`[MemoryWorker] Ignored ${result.invalidOperations} invalid operation(s) for user ${userId}`)
      logger.logSystem('MemoryWorker: invalid_operations', {
        userId,
        invalidOperations: result.invalidOperations,
      })
    }

    for (const opResult of applied.results) {
      console.log(`[MemoryWorker] op=${opResult.operation.op} action=${opResult.action} changed=${opResult.changed}: ${opResult.message}`)
    }

    // 7. 摘要仅在内容变化时更新（旧 conversation summary 兼容字段）
    const trimmedSummary = result.summary.trim()
    const summaryChanged = !!trimmedSummary && trimmedSummary !== currentSummary
    if (summaryChanged) {
      const lastMessageId = messages.length > 0 ? messages[messages.length - 1].id : undefined
      memoryManager.updateSummary(userId, trimmedSummary, lastMessageId)
    }

    // 8. 标记消息已处理
    memoryManager.markProcessed(messages.map(m => m.id))

    // 9. 仅在真实产生变更时刷新缓存
    const anyChanged = applied.changed || summaryChanged
    if (anyChanged) memoryManager.invalidateCache(userId)

    const counts = { ADD: 0, UPDATE: 0, DELETE: 0, NOOP: 0 }
    for (const opResult of applied.results) {
      if (opResult.changed && opResult.action !== 'NOOP') counts[opResult.action]++
      else counts.NOOP++
    }

    logger.logSystem('MemoryWorker: processed', {
      userId,
      messageCount: messages.length,
      operationCount: operations.length,
      added: counts.ADD,
      updated: counts.UPDATE,
      deleted: counts.DELETE,
      noop: counts.NOOP,
      markdownChanged: applied.changed,
      summaryChanged,
      cacheInvalidated: anyChanged,
      hasSummary: !!trimmedSummary,
    })

    console.log(`[MemoryWorker] Processed user ${userId}: ${messages.length} messages`)
    return true
  }

  private parseResponse(content: string): MemoryAgentResult | null {
    try {
      const jsonStr = extractJsonBlock(content)
      if (!jsonStr) return null

      const parsed = JSON.parse(jsonStr) as Record<string, unknown>
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null

      const rawOps = Array.isArray(parsed.operations)
        ? parsed.operations
        : (Array.isArray(parsed.memory_operations) ? parsed.memory_operations : null)

      const operations: MemoryOperation[] = []
      let invalidOperations = 0
      if (rawOps) {
        for (const item of rawOps) {
          const normalized = this.normalizeOperation(item)
          if (normalized) operations.push(normalized)
          else invalidOperations++
        }
      }

      return {
        operations,
        operationsFieldPresent: rawOps !== null,
        invalidOperations,
        profile_update: Array.isArray(parsed.profile_update) ? parsed.profile_update : [],
        new_memory: Array.isArray(parsed.new_memory) ? parsed.new_memory : [],
        summary: typeof parsed.summary === 'string' ? parsed.summary : '',
      }
    } catch {
      return null
    }
  }

  private normalizeOperation(raw: unknown): MemoryOperation | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const item = raw as Record<string, unknown>
    const opRaw = (asString(item.op) || asString(item.action) || '').toUpperCase()
    if (!['ADD', 'UPDATE', 'DELETE', 'NOOP'].includes(opRaw)) return null

    const op = opRaw as MemoryOperation['op']
    const rawType = asString(item.memory_type) || asString(item.type)
    const legacyMapping = rawType ? topicForLegacyType(rawType) : null
    const topic = asString(item.topic) || legacyMapping?.topic
    const category = asString(item.category) || legacyMapping?.category

    return {
      op,
      topic,
      category,
      content: asString(item.content),
      target: asString(item.target) || asString(item.old_content) || asString(item.query),
      date: asString(item.date),
      reason: asString(item.reason),
    }
  }

  private toMemoryOperations(result: MemoryAgentResult): MemoryOperation[] {
    if (result.operationsFieldPresent) return result.operations

    // 兼容旧模型输出（new_memory/profile_update）并转为 ADD，由存储层规范化查重
    const operations: MemoryOperation[] = []
    for (const profile of result.profile_update) {
      if (!profile || typeof profile !== 'object') continue
      const key = asString((profile as Record<string, unknown>).key)
      const value = asString((profile as Record<string, unknown>).value)
      if (!key || !value) continue
      operations.push({
        op: 'ADD',
        topic: 'profile',
        category: 'profile',
        content: `${key}: ${value}`,
      })
    }
    for (const memory of result.new_memory) {
      if (!memory || typeof memory !== 'object') continue
      const item = memory as Record<string, unknown>
      const content = asString(item.content)
      if (!content) continue
      const type = asString(item.type) || 'event'
      const mapping = topicForLegacyType(type)
      operations.push({
        op: 'ADD',
        topic: mapping.topic,
        category: mapping.category,
        content,
      })
    }
    return operations
  }
}

// ============ 类型定义 ============

interface MemoryAgentResult {
  operations: MemoryOperation[]
  operationsFieldPresent: boolean
  invalidOperations: number
  profile_update: unknown[]
  new_memory: unknown[]
  summary: string
}

// ============ 单例导出 ============

const globalForWorker = globalThis as unknown as { __memoryWorker?: MemoryWorkerImpl }

export function getMemoryWorker(): MemoryWorkerImpl {
  if (!globalForWorker.__memoryWorker) {
    globalForWorker.__memoryWorker = new MemoryWorkerImpl()
  }
  return globalForWorker.__memoryWorker
}

export const memoryWorker = {
  start: () => getMemoryWorker().start(),
  stop: () => getMemoryWorker().stop(),
  trigger: (userId: string) => getMemoryWorker().trigger(userId),
  getStatus: () => getMemoryWorker().getStatus(),
}
