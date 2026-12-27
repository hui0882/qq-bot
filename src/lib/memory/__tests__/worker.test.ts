/**
 * Memory Worker 单元测试
 *
 * 覆盖：
 * - JSON 提取容错
 * - 解析失败明确记录并消化队列（防无限重试）
 * - ADD / UPDATE / DELETE / NOOP 操作规范化落地
 * - NOOP 不写 Markdown、不刷新缓存
 * - 全局并发上限 2
 * - LLM 暂态错误保留队列
 */

import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest'

const {
  mockGetUnprocessedMessages,
  mockGetProfiles,
  mockGetSummary,
  mockMarkProcessed,
  mockUpdateSummary,
  mockInvalidateCache,
  mockCallLLM,
  mockGetUserAIConfig,
  mockLogSystem,
  mockGetIndexText,
  mockApplyOperations,
} = vi.hoisted(() => ({
  mockGetUnprocessedMessages: vi.fn(),
  mockGetProfiles: vi.fn(),
  mockGetSummary: vi.fn(),
  mockMarkProcessed: vi.fn(),
  mockUpdateSummary: vi.fn(),
  mockInvalidateCache: vi.fn(),
  mockCallLLM: vi.fn(),
  mockGetUserAIConfig: vi.fn(),
  mockLogSystem: vi.fn(),
  mockGetIndexText: vi.fn(),
  mockApplyOperations: vi.fn(),
}))

vi.mock('../manager', () => ({
  memoryManager: {
    getUnprocessedMessages: mockGetUnprocessedMessages,
    getProfiles: mockGetProfiles,
    getSummary: mockGetSummary,
    markProcessed: mockMarkProcessed,
    updateSummary: mockUpdateSummary,
    invalidateCache: mockInvalidateCache,
  },
}))

vi.mock('../markdown-store', () => ({
  markdownStore: {
    getIndexText: mockGetIndexText,
    applyOperations: mockApplyOperations,
  },
}))

vi.mock('../../ai/llm-client', () => ({ callLLM: mockCallLLM }))

vi.mock('../../config', () => ({
  configManager: {
    getConfig: () => ({
      ai: { baseUrl: 'http://localhost:3000', apiKey: 'test-key', model: 'test-model' },
    }),
  },
}))

vi.mock('../../db/queries/ai', () => ({ getUserAIConfig: mockGetUserAIConfig }))
vi.mock('../../logger', () => ({ logger: { logSystem: mockLogSystem } }))

import {
  MEMORY_WORKER_MAX_CONCURRENCY,
  extractJsonBlock,
  getMemoryWorker,
} from '../worker'
import type { MemoryMessage } from '../store'

const USER_ID = '10002'

function makeMessages(count: number, userId = USER_ID): MemoryMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    user_id: userId,
    role: 'user' as const,
    content: `测试消息 ${i + 1}`,
    intent: null,
    created_at: 1700000000000 + i,
    processed: 0,
  }))
}

const VALID_RESULT = {
  operations: [
    { op: 'ADD', topic: 'profile', category: 'profile', content: '职业: 学生' },
    { op: 'ADD', topic: 'events', category: 'event', content: '准备考研' },
  ],
  summary: '用户近期在讨论考研复习计划。',
}

function joinedErrorLog(): string {
  return errorSpy.mock.calls.map((c) => c.map(String).join(' ')).join('\n')
}

let worker: ReturnType<typeof getMemoryWorker>
let errorSpy: MockInstance

async function flushAsync(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
}

describe('MemoryWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    worker = getMemoryWorker()
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    mockGetProfiles.mockReturnValue([])
    mockGetSummary.mockReturnValue(null)
    mockGetUserAIConfig.mockReturnValue(null)
    mockGetIndexText.mockReturnValue('')
    mockApplyOperations.mockReturnValue({ changed: false, results: [] })
  })

  afterEach(() => {
    errorSpy.mockRestore()
    vi.restoreAllMocks()
  })

  describe('extractJsonBlock（JSON 提取容错）', () => {
    it('纯 JSON 文本原样提取', () => {
      const json = '{"summary": "ok"}'
      expect(extractJsonBlock(json)).toBe(json)
    })

    it('剥离 ```json 代码栅栏', () => {
      const content = '```json\n{"summary": "ok"}\n```'
      expect(extractJsonBlock(content)).toBe('{"summary": "ok"}')
    })

    it('剥离无语言标记的 ``` 代码栅栏', () => {
      const content = '```\n{"summary": "ok"}\n```'
      expect(extractJsonBlock(content)).toBe('{"summary": "ok"}')
    })

    it('栅栏内 JSON 前后夹带说明文本时按平衡块截取', () => {
      const content = '```json\n好的，以下是结果：\n{"summary": "ok"}\n希望有帮助\n```'
      expect(extractJsonBlock(content)).toBe('{"summary": "ok"}')
    })

    it('无栅栏但 JSON 前后缀文本时截取首个平衡块', () => {
      const content = '好的，以下是分析结果：{"summary": "ok"} 以上供参考。'
      expect(extractJsonBlock(content)).toBe('{"summary": "ok"}')
    })

    it('字符串值内的花括号不破坏括号配对', () => {
      const json = '{"summary": "对象 {a} 与 {b} 的对比"}'
      expect(extractJsonBlock(json)).toBe(json)
    })

    it('字符串内的转义引号与转义反斜杠不破坏配对', () => {
      const json = '{"summary": "他说 \\"{\\" 然后换行 \\\\ 完结"}'
      expect(extractJsonBlock(json)).toBe(json)
    })

    it('多个 JSON 对象时返回首个', () => {
      const content = '{"summary": "first"} 垃圾文本 {"summary": "second"}'
      expect(extractJsonBlock(content)).toBe('{"summary": "first"}')
    })

    it('嵌套对象完整截取', () => {
      const json = '{"profile_update": [{"key": "k", "value": "v"}], "summary": "s"}'
      expect(extractJsonBlock(`结果：${json} 完`)).toBe(json)
    })

    it('无花括号返回 null', () => {
      expect(extractJsonBlock('抱歉，我无法完成这个任务。')).toBeNull()
    })

    it('括号未闭合（截断响应）返回 null', () => {
      expect(extractJsonBlock('{"summary": "truncat')).toBeNull()
    })

    it('空字符串返回 null', () => {
      expect(extractJsonBlock('')).toBeNull()
    })
  })

  describe('解析失败时消化队列并明确记录', () => {
    it('响应无 JSON：本批消息标记已处理，不写文件、不刷新缓存', async () => {
      const messages = makeMessages(5)
      mockGetUnprocessedMessages.mockReturnValue(messages)
      mockCallLLM.mockResolvedValue({ content: '抱歉，我无法完成这个任务。' })

      const result = await worker.trigger(USER_ID)

      expect(result).toBe(false)
      expect(mockMarkProcessed).toHaveBeenCalledTimes(1)
      expect(mockMarkProcessed).toHaveBeenCalledWith([1, 2, 3, 4, 5])
      expect(mockApplyOperations).not.toHaveBeenCalled()
      expect(mockUpdateSummary).not.toHaveBeenCalled()
      expect(mockInvalidateCache).not.toHaveBeenCalled()
    })

    it('响应为截断 JSON：同样标记已处理并记录 parse_failed', async () => {
      const messages = makeMessages(3)
      mockGetUnprocessedMessages.mockReturnValue(messages)
      mockCallLLM.mockResolvedValue({ content: '{"operations": [{"op": "ADD"' })

      const result = await worker.trigger(USER_ID)

      expect(result).toBe(false)
      expect(mockMarkProcessed).toHaveBeenCalledWith([1, 2, 3])
      expect(mockLogSystem).toHaveBeenCalledWith(
        'MemoryWorker: parse_failed',
        expect.objectContaining({ userId: USER_ID, messageCount: 3 }),
      )
    })

    it('放弃日志包含 Give up parsing 与已处理消息数', async () => {
      mockGetUnprocessedMessages.mockReturnValue(makeMessages(2))
      mockCallLLM.mockResolvedValue({ content: 'not json at all' })

      await worker.trigger(USER_ID)

      const logged = joinedErrorLog()
      expect(logged).toContain(`Give up parsing for user ${USER_ID}`)
      expect(logged).toContain('(2 messages marked processed)')
      expect(logged).toContain('not json at all')
    })

    it('超长失败响应在日志中被截断（防刷屏）', async () => {
      mockGetUnprocessedMessages.mockReturnValue(makeMessages(1))
      mockCallLLM.mockResolvedValue({ content: 'x'.repeat(500) })

      await worker.trigger(USER_ID)

      const logged = joinedErrorLog()
      expect(logged).toContain(`${'x'.repeat(200)}...`)
      expect(logged).not.toContain('x'.repeat(201))
    })
  })

  describe('ADD / UPDATE / DELETE / NOOP 落地', () => {
    it('带 JSON 栅栏的操作响应被解析并传入 Markdown store，摘要变更才刷新缓存', async () => {
      mockGetUnprocessedMessages.mockReturnValue(makeMessages(5))
      mockCallLLM.mockResolvedValue({
        content: '```json\n' + JSON.stringify(VALID_RESULT, null, 2) + '\n```',
      })
      mockApplyOperations.mockReturnValue({
        changed: true,
        results: [
          { operation: VALID_RESULT.operations[0], action: 'ADD', changed: true, topic: 'profile', message: 'ADD' },
          { operation: VALID_RESULT.operations[1], action: 'UPDATE', changed: true, topic: 'events', message: 'UPDATE' },
        ],
      })

      const result = await worker.trigger(USER_ID)

      expect(result).toBe(true)
      expect(mockApplyOperations).toHaveBeenCalledWith(
        USER_ID,
        VALID_RESULT.operations,
      )
      expect(mockMarkProcessed).toHaveBeenCalledWith([1, 2, 3, 4, 5])
      expect(mockUpdateSummary).toHaveBeenCalledWith(USER_ID, VALID_RESULT.summary, 5)
      expect(mockInvalidateCache).toHaveBeenCalledWith(USER_ID)
    })

    it('四种操作按规范化字段传给 applyOperations', async () => {
      mockGetUnprocessedMessages.mockReturnValue(makeMessages(2))
      const operations = [
        { op: 'add', topic: 'goals', category: 'goal', content: '通过考试' },
        { op: 'UPDATE', topic: 'preferences', target: '喜欢甜食', content: '偏好低糖饮食' },
        { op: 'delete', topic: 'events', target: '准备考研' },
        { op: 'NOOP', reason: '无变化' },
      ]
      mockCallLLM.mockResolvedValue({
        content: JSON.stringify({ operations, summary: '' }),
      })
      mockApplyOperations.mockReturnValue({
        changed: true,
        results: operations.map(operation => ({
          operation,
          action: operation.op === 'NOOP' ? 'NOOP' : operation.op,
          changed: operation.op !== 'NOOP',
          message: 'ok',
        })),
      })

      const result = await worker.trigger(USER_ID)

      expect(result).toBe(true)
      expect(mockApplyOperations).toHaveBeenCalledWith(USER_ID, [
        { op: 'ADD', topic: 'goals', category: 'goal', content: '通过考试', target: undefined, date: undefined, reason: undefined },
        { op: 'UPDATE', topic: 'preferences', category: undefined, content: '偏好低糖饮食', target: '喜欢甜食', date: undefined, reason: undefined },
        { op: 'DELETE', topic: 'events', category: undefined, content: undefined, target: '准备考研', date: undefined, reason: undefined },
        { op: 'NOOP', topic: undefined, category: undefined, content: undefined, target: undefined, date: undefined, reason: '无变化' },
      ])
      expect(mockInvalidateCache).toHaveBeenCalledWith(USER_ID)
    })

    it('全部 NOOP 且摘要未变：不刷新缓存', async () => {
      mockGetUnprocessedMessages.mockReturnValue(makeMessages(1))
      mockCallLLM.mockResolvedValue({
        content: JSON.stringify({
          operations: [{ op: 'NOOP', reason: '无新增长期记忆' }],
          summary: '',
        }),
      })
      mockApplyOperations.mockReturnValue({
        changed: false,
        results: [{ operation: { op: 'NOOP' }, action: 'NOOP', changed: false, message: '无变更' }],
      })

      const result = await worker.trigger(USER_ID)

      expect(result).toBe(true)
      expect(mockMarkProcessed).toHaveBeenCalledWith([1])
      expect(mockInvalidateCache).not.toHaveBeenCalled()
      expect(mockUpdateSummary).not.toHaveBeenCalled()
    })

    it('兼容旧 profile_update / new_memory 输出并转换为 ADD', async () => {
      mockGetUnprocessedMessages.mockReturnValue(makeMessages(1))
      mockCallLLM.mockResolvedValue({
        content: JSON.stringify({
          profile_update: [{ key: '职业', value: '学生' }],
          new_memory: [{ type: 'event', content: '准备考研', importance: 0.8 }],
          summary: '',
        }),
      })
      mockApplyOperations.mockReturnValue({ changed: true, results: [] })

      await worker.trigger(USER_ID)

      expect(mockApplyOperations).toHaveBeenCalledWith(USER_ID, [
        expect.objectContaining({ op: 'ADD', topic: 'profile', category: 'profile', content: '职业: 学生' }),
        expect.objectContaining({ op: 'ADD', topic: 'events', category: 'event', content: '准备考研' }),
      ])
    })

    it('Prompt 中携带当前 Markdown 核心索引（不靠旧数据库转储）', async () => {
      mockGetUnprocessedMessages.mockReturnValue(makeMessages(5))
      mockGetIndexText.mockReturnValue('- [2026-12-27][preference] 喜欢简洁回复')
      mockCallLLM.mockResolvedValue({ content: '{"operations":[{"op":"NOOP"}],"summary":""}' })

      await worker.trigger(USER_ID)

      const request = mockCallLLM.mock.calls[0][0] as { messages: Array<{ content: string }> }
      expect(request.messages[1].content).toContain('- [2026-12-27][preference] 喜欢简洁回复')
      expect(request.messages[1].content).toContain('ADD | UPDATE | DELETE | NOOP')
    })
  })

  describe('并发上限与暂态错误', () => {
    it('全局最多同时处理 2 个用户，队列自动续跑', async () => {
      mockGetUnprocessedMessages.mockImplementation((userId?: string) => (
        userId ? makeMessages(1, userId) : []
      ))
      const resolvers: Array<(value: { content: string }) => void> = []
      mockCallLLM.mockImplementation(() => new Promise(resolve => resolvers.push(resolve)))

      const p1 = worker.trigger('concurrent-1')
      const p2 = worker.trigger('concurrent-2')
      const p3 = worker.trigger('concurrent-3')
      await flushAsync()

      expect(MEMORY_WORKER_MAX_CONCURRENCY).toBe(2)
      expect(mockCallLLM).toHaveBeenCalledTimes(2)
      expect(worker.getStatus().activeCount).toBe(2)
      expect(worker.getStatus().queuedCount).toBe(1)

      resolvers.shift()!({ content: '{"operations":[{"op":"NOOP"}],"summary":""}' })
      await flushAsync()

      expect(mockCallLLM).toHaveBeenCalledTimes(3)
      expect(worker.getStatus().activeCount).toBeLessThanOrEqual(2)

      while (resolvers.length > 0) {
        resolvers.shift()!({ content: '{"operations":[{"op":"NOOP"}],"summary":""}' })
      }
      await Promise.all([p1, p2, p3])
      expect(worker.getStatus().activeCount).toBe(0)
      expect(worker.getStatus().queuedCount).toBe(0)
    })

    it('response.error 时不标记已处理（队列保留等下轮）并记录结构化错误', async () => {
      mockGetUnprocessedMessages.mockReturnValue(makeMessages(5))
      mockCallLLM.mockResolvedValue({ content: '', error: 'API 限流 (429)' })

      const result = await worker.trigger(USER_ID)

      expect(result).toBe(false)
      expect(mockMarkProcessed).not.toHaveBeenCalled()
      expect(mockApplyOperations).not.toHaveBeenCalled()
      expect(mockLogSystem).toHaveBeenCalledWith(
        'MemoryWorker: llm_error',
        expect.objectContaining({ userId: USER_ID, error: 'API 限流 (429)' }),
      )
    })

    it('无未处理消息时直接返回 false', async () => {
      mockGetUnprocessedMessages.mockReturnValue([])

      const result = await worker.trigger(USER_ID)

      expect(result).toBe(false)
      expect(mockCallLLM).not.toHaveBeenCalled()
      expect(mockMarkProcessed).not.toHaveBeenCalled()
    })
  })
})
