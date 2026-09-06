/**
 * Memory Worker 单元测试
 *
 * 测试内容：
 * 1. extractJsonBlock 解析容错：栅栏剥离 / 平衡块截取 / 字符串内花括号与转义
 * 2. 解析失败时本批消息标记为已处理（防无限重试、防未处理消息堆积）
 * 3. 容错增强生效：带栅栏 / 前后缀说明文本的响应也能成功消化队列
 * 4. LLM 暂态错误（response.error）时不标记已处理，保留队列等下轮重试
 */

import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest'

// ============ Mock 依赖 ============

const {
  mockGetUnprocessedMessages,
  mockGetProfiles,
  mockGetSummary,
  mockMarkProcessed,
  mockUpdateProfiles,
  mockAddMemories,
  mockUpdateSummary,
  mockInvalidateCache,
  mockCallLLM,
  mockGetUserAIConfig,
  mockLogSystem,
} = vi.hoisted(() => ({
  mockGetUnprocessedMessages: vi.fn(),
  mockGetProfiles: vi.fn(),
  mockGetSummary: vi.fn(),
  mockMarkProcessed: vi.fn(),
  mockUpdateProfiles: vi.fn(),
  mockAddMemories: vi.fn(),
  mockUpdateSummary: vi.fn(),
  mockInvalidateCache: vi.fn(),
  mockCallLLM: vi.fn(),
  mockGetUserAIConfig: vi.fn(),
  mockLogSystem: vi.fn(),
}))

vi.mock('../manager', () => ({
  memoryManager: {
    getUnprocessedMessages: mockGetUnprocessedMessages,
    getProfiles: mockGetProfiles,
    getSummary: mockGetSummary,
    markProcessed: mockMarkProcessed,
    updateProfiles: mockUpdateProfiles,
    addMemories: mockAddMemories,
    updateSummary: mockUpdateSummary,
    invalidateCache: mockInvalidateCache,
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

// Mock 之后再导入被测模块
import { extractJsonBlock, getMemoryWorker } from '../worker'
import type { MemoryMessage } from '../store'

// ============ 测试数据 ============

const USER_ID = '10002'

function makeMessages(count: number): MemoryMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    user_id: USER_ID,
    role: 'user' as const,
    content: `测试消息 ${i + 1}`,
    intent: null,
    created_at: 1700000000000 + i,
    processed: 0,
  }))
}

const VALID_RESULT = {
  profile_update: [{ key: '职业', value: '学生' }],
  new_memory: [{ type: 'event', content: '准备考研', importance: 0.8 }],
  summary: '用户近期在讨论考研复习计划。',
}

function joinedErrorLog(): string {
  return errorSpy.mock.calls.map((c) => c.map(String).join(' ')).join('\n')
}

let worker: ReturnType<typeof getMemoryWorker>
let errorSpy: MockInstance

// ============ 测试 ============

describe('MemoryWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    worker = getMemoryWorker()
    // 静音并捕获错误日志（解析失败会 console.error，同时用于断言日志格式）
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mockGetProfiles.mockReturnValue([])
    mockGetSummary.mockReturnValue(null)
    mockGetUserAIConfig.mockReturnValue(null)
  })

  afterEach(() => {
    errorSpy.mockRestore()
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

  describe('解析失败时消化队列（防无限重试）', () => {
    it('响应无 JSON：本批消息标记为已处理，不再堆积', async () => {
      const messages = makeMessages(5)
      mockGetUnprocessedMessages.mockReturnValue(messages)
      mockCallLLM.mockResolvedValue({ content: '抱歉，我无法完成这个任务。' })

      const result = await worker.trigger(USER_ID)

      expect(result).toBe(false)
      // 关键断言：解析失败也必须消化队列，否则消息堆积、每轮重新触发 LLM
      expect(mockMarkProcessed).toHaveBeenCalledTimes(1)
      expect(mockMarkProcessed).toHaveBeenCalledWith([1, 2, 3, 4, 5])
      // 不应用任何部分结果
      expect(mockUpdateProfiles).not.toHaveBeenCalled()
      expect(mockAddMemories).not.toHaveBeenCalled()
      expect(mockUpdateSummary).not.toHaveBeenCalled()
      expect(mockInvalidateCache).not.toHaveBeenCalled()
    })

    it('响应为截断 JSON：同样标记已处理并放弃本轮', async () => {
      const messages = makeMessages(3)
      mockGetUnprocessedMessages.mockReturnValue(messages)
      mockCallLLM.mockResolvedValue({ content: '{"profile_update": [{"key": "职业"' })

      const result = await worker.trigger(USER_ID)

      expect(result).toBe(false)
      expect(mockMarkProcessed).toHaveBeenCalledTimes(1)
      expect(mockMarkProcessed).toHaveBeenCalledWith([1, 2, 3])
    })

    it('放弃日志包含 Give up parsing 与已处理消息数', async () => {
      const messages = makeMessages(2)
      mockGetUnprocessedMessages.mockReturnValue(messages)
      mockCallLLM.mockResolvedValue({ content: 'not json at all' })

      await worker.trigger(USER_ID)

      const logged = joinedErrorLog()
      expect(logged).toContain(`Give up parsing for user ${USER_ID}`)
      expect(logged).toContain('(2 messages marked processed)')
      expect(logged).toContain('not json at all')
    })

    it('超长失败响应在日志中被截断（防刷屏）', async () => {
      const messages = makeMessages(1)
      mockGetUnprocessedMessages.mockReturnValue(messages)
      const longText = 'x'.repeat(500)
      mockCallLLM.mockResolvedValue({ content: longText })

      await worker.trigger(USER_ID)

      const logged = joinedErrorLog()
      expect(logged).toContain(`${'x'.repeat(200)}...`)
      expect(logged).not.toContain('x'.repeat(201))
    })
  })

  describe('容错增强生效（带栅栏/前后缀的响应成功消化）', () => {
    it('```json 栅栏包裹的合法响应正常处理', async () => {
      const messages = makeMessages(5)
      mockGetUnprocessedMessages.mockReturnValue(messages)
      mockCallLLM.mockResolvedValue({
        content: '```json\n' + JSON.stringify(VALID_RESULT, null, 2) + '\n```',
      })

      const result = await worker.trigger(USER_ID)

      expect(result).toBe(true)
      expect(mockMarkProcessed).toHaveBeenCalledWith([1, 2, 3, 4, 5])
      expect(mockUpdateProfiles).toHaveBeenCalledWith(
        USER_ID,
        expect.arrayContaining([expect.objectContaining({ key: '职业', value: '学生' })])
      )
      expect(mockAddMemories).toHaveBeenCalled()
      expect(mockUpdateSummary).toHaveBeenCalledWith(USER_ID, VALID_RESULT.summary, 5)
      expect(mockInvalidateCache).toHaveBeenCalledWith(USER_ID)
    })

    it('JSON 前后带说明文本的响应正常处理', async () => {
      const messages = makeMessages(1)
      mockGetUnprocessedMessages.mockReturnValue(messages)
      mockCallLLM.mockResolvedValue({
        content: `好的，这是提取结果：${JSON.stringify(VALID_RESULT)} 请查收。`,
      })

      const result = await worker.trigger(USER_ID)

      expect(result).toBe(true)
      expect(mockUpdateSummary).toHaveBeenCalledWith(USER_ID, VALID_RESULT.summary, 1)
    })
  })

  describe('LLM 暂态错误保留重试', () => {
    it('response.error 时不标记已处理（队列保留等下轮）', async () => {
      const messages = makeMessages(5)
      mockGetUnprocessedMessages.mockReturnValue(messages)
      mockCallLLM.mockResolvedValue({ content: '', error: 'API 限流 (429)' })

      const result = await worker.trigger(USER_ID)

      expect(result).toBe(false)
      expect(mockMarkProcessed).not.toHaveBeenCalled()
      expect(mockUpdateProfiles).not.toHaveBeenCalled()
      expect(mockLogSystem).not.toHaveBeenCalled()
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
