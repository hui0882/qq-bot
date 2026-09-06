/**
 * 文本工具调用恢复模块单元测试
 *
 * 背景：部分模型（如 dots3-note-prev）多轮对话下不返回原生 tool_calls，
 * 而是把工具调用以文本格式输出在 response.content 中（样本提取自
 * data/logs/2026-09-05.jsonl，ID 已脱敏），导致原始调用文本被直接发给用户。
 *
 * 用例覆盖：单块/多块/解析失败块/正常文本混合/空正文/HTML 实体转义/
 * JSON 参数体/裸 invoke 块/剥离日志。
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'

const { mockLogSystem } = vi.hoisted(() => ({ mockLogSystem: vi.fn() }))

vi.mock('@/lib/logger', () => ({
  logger: {
    logSystem: mockLogSystem,
    logTool: vi.fn(),
    logAI: vi.fn(),
  },
}))

import { extractTextToolCalls } from '../tool-call-recovery'

// ---------------------------------------------------------------------------
// 真实样本（data/logs/2026-09-05.jsonl，ID 脱敏）
// ---------------------------------------------------------------------------

/** 样本 A：多行 JSON 数组参数 */
const SAMPLE_MULTI_LINE = [
  '<dots_function_call>',
  '<invoke name="batch_delete_scheduled_tasks">',
  '<parameter name="task_ids">',
  '["taskaaaa", "taskbbbb"]',
  '</parameter>',
  '</invoke>',
  '</dots_function_call>',
].join('\n')

/** 样本 B：单行参数混合 JSON 对象体（create_scheduled_task） */
const SAMPLE_INLINE = [
  '<dots_function_call>',
  '<invoke name="create_scheduled_task">',
  '<parameter name="schedule_type">oneTime</parameter>',
  '<parameter name="schedule_config">{"at": "2026-09-05T16:54"}</parameter>',
  '<parameter name="prompt">提醒喝水</parameter>',
  '<parameter name="name">喝水提醒</parameter>',
  '</invoke>',
  '</dots_function_call>',
].join('\n')

/** 样本 C：HTML 实体转义（&#91; → [、&#93; → ]） */
const SAMPLE_HTML_ENTITY = [
  '<dots_function_call>',
  '<invoke name="batch_delete_scheduled_tasks">',
  '<parameter name="task_ids">',
  '&#91;"taskcccc"&#93;',
  '</parameter>',
  '</invoke>',
  '</dots_function_call>',
].join('\n')

describe('extractTextToolCalls - 无调用块的正常内容', () => {
  beforeEach(() => {
    mockLogSystem.mockClear()
  })

  it('纯正常文本原样返回，不产生恢复日志', () => {
    const content = '好的，已经帮您创建好了！记得喝水哦。'
    const result = extractTextToolCalls(content)

    expect(result.cleanedContent).toBe(content)
    expect(result.toolCalls).toHaveLength(0)
    expect(mockLogSystem).not.toHaveBeenCalled()
  })

  it('空字符串原样返回', () => {
    const result = extractTextToolCalls('')
    expect(result.cleanedContent).toBe('')
    expect(result.toolCalls).toHaveLength(0)
  })

  it('含 <invoke> 字样的普通文本（非调用块）不被误伤', () => {
    const content = '如何理解 function invoke name 这种写法？'
    const result = extractTextToolCalls(content)
    expect(result.cleanedContent).toBe(content)
    expect(result.toolCalls).toHaveLength(0)
  })
})

describe('extractTextToolCalls - 单个调用块', () => {
  beforeEach(() => {
    mockLogSystem.mockClear()
  })

  it('纯调用块：恢复出工具调用，正文剥离后为空', () => {
    const result = extractTextToolCalls(SAMPLE_MULTI_LINE)

    expect(result.toolCalls).toHaveLength(1)
    const call = result.toolCalls[0]
    expect(call.id).toEqual(expect.stringMatching(/^recovered_/))
    expect(call.name).toBe('batch_delete_scheduled_tasks')
    expect(call.arguments).toEqual({ task_ids: ['taskaaaa', 'taskbbbb'] })

    expect(result.cleanedContent).toBe('')
  })

  it('调用块夹在正文中：剩余正文被 trim 保留', () => {
    const content = `我这就帮您删除。\n${SAMPLE_MULTI_LINE}\n请稍等。`
    const result = extractTextToolCalls(content)

    expect(result.toolCalls).toHaveLength(1)
    expect(result.cleanedContent).toBe('我这就帮您删除。\n请稍等。')
    expect(result.cleanedContent).not.toContain('<dots_function_call>')
  })

  it('单行参数与 JSON 对象参数体均正确解析', () => {
    const result = extractTextToolCalls(SAMPLE_INLINE)

    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls[0].name).toBe('create_scheduled_task')
    expect(result.toolCalls[0].arguments).toEqual({
      schedule_type: 'oneTime',
      schedule_config: { at: '2026-09-05T16:54' },
      prompt: '提醒喝水',
      name: '喝水提醒',
    })
  })

  it('HTML 实体转义的 JSON 数组参数正确反转义并解析', () => {
    const result = extractTextToolCalls(SAMPLE_HTML_ENTITY)

    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls[0].arguments).toEqual({ task_ids: ['taskcccc'] })
  })

  it('非 JSON 的普通字符串参数保留为字符串（不做类型猜测）', () => {
    const content = [
      '<dots_function_call>',
      '<invoke name="update_scheduled_task">',
      '<parameter name="task_id">taskdddd</parameter>',
      '<parameter name="time_shift">-1m</parameter>',
      '</invoke>',
      '</dots_function_call>',
    ].join('\n')
    const result = extractTextToolCalls(content)

    expect(result.toolCalls[0].arguments).toEqual({ task_id: 'taskdddd', time_shift: '-1m' })
  })

  it('发现可解析调用块时打 toolcall.recovery 日志（parsed: true）', () => {
    extractTextToolCalls(SAMPLE_MULTI_LINE)

    expect(mockLogSystem).toHaveBeenCalledTimes(1)
    const [message, data] = mockLogSystem.mock.calls[0]
    expect(message).toBe('toolcall.recovery')
    expect(data.parsed).toBe(true)
  })
})

describe('extractTextToolCalls - 多个调用块', () => {
  beforeEach(() => {
    mockLogSystem.mockClear()
  })

  it('一个 content 内多个调用块全部恢复，顺序保持', () => {
    const content = `${SAMPLE_MULTI_LINE}\n${SAMPLE_INLINE}`
    const result = extractTextToolCalls(content)

    expect(result.toolCalls).toHaveLength(2)
    expect(result.toolCalls[0].name).toBe('batch_delete_scheduled_tasks')
    expect(result.toolCalls[1].name).toBe('create_scheduled_task')
    expect(result.cleanedContent).toBe('')
  })

  it('一个 dots 块内多个 invoke 全部恢复', () => {
    const content = [
      '<dots_function_call>',
      '<invoke name="delete_scheduled_task">',
      '<parameter name="task_id">taskeeee</parameter>',
      '</invoke>',
      '<invoke name="delete_scheduled_task">',
      '<parameter name="task_id">taskffff</parameter>',
      '</invoke>',
      '</dots_function_call>',
    ].join('\n')
    const result = extractTextToolCalls(content)

    expect(result.toolCalls).toHaveLength(2)
    expect(result.toolCalls[0].arguments).toEqual({ task_id: 'taskeeee' })
    expect(result.toolCalls[1].arguments).toEqual({ task_id: 'taskffff' })
    expect(result.cleanedContent).toBe('')
  })
})

describe('extractTextToolCalls - 解析失败与通用格式', () => {
  beforeEach(() => {
    mockLogSystem.mockClear()
  })

  it('未闭合的 dots 块也必须整体剥离（宁可不执行不能泄露）', () => {
    const content = `好的。\n<dots_function_call>\n<invoke name="delete_scheduled_task">\n<parameter name="task_id">taskgggg`
    const result = extractTextToolCalls(content)

    expect(result.cleanedContent).toBe('好的。')
    expect(result.cleanedContent).not.toContain('<dots_function_call>')
    expect(result.cleanedContent).not.toContain('taskgggg')
    expect(result.toolCalls).toHaveLength(0)
    expect(mockLogSystem).toHaveBeenCalled()
    const recoveryLogs = mockLogSystem.mock.calls.filter(c => c[0] === 'toolcall.recovery')
    expect(recoveryLogs.some(c => c[1].parsed === false)).toBe(true)
  })

  it('块内无有效 invoke（残缺参数标签）时剥离整块且 parsed: false', () => {
    const content = [
      '<dots_function_call>',
      '<invoke name="delete_scheduled_task">',
      '<parameter name=task_id', // 缺引号缺闭合，无法解析出参数
      '</dots_function_call>',
    ].join('\n')
    const result = extractTextToolCalls(content)

    expect(result.toolCalls).toHaveLength(0)
    expect(result.cleanedContent).not.toContain('<dots_function_call>')
    const recoveryLogs = mockLogSystem.mock.calls.filter(c => c[0] === 'toolcall.recovery')
    expect(recoveryLogs.some(c => c[1].parsed === false)).toBe(true)
  })

  it('解析失败块与可解析块共存：失败块仍被剥离，成功块正常恢复', () => {
    // 现实场景：未闭合块通常出现在输出末尾（模型输出被截断）
    const broken = '<dots_function_call>\n<invoke name="no_close'
    const content = `先处理这个。\n${SAMPLE_MULTI_LINE}\n中间的正文\n${broken}`
    const result = extractTextToolCalls(content)

    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls[0].name).toBe('batch_delete_scheduled_tasks')
    expect(result.cleanedContent).toBe('先处理这个。\n中间的正文')
    expect(result.cleanedContent).not.toContain('<dots_function_call>')
    expect(result.cleanedContent).not.toContain('no_close')
  })

  it('裸 invoke 块（无 dots 包裹）同样识别并剥离', () => {
    const content = [
      '好的，马上执行。',
      '<invoke name="delete_scheduled_task">',
      '<parameter name="task_id">taskhhhh</parameter>',
      '</invoke>',
    ].join('\n')
    const result = extractTextToolCalls(content)

    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls[0].name).toBe('delete_scheduled_task')
    expect(result.toolCalls[0].arguments).toEqual({ task_id: 'taskhhhh' })
    expect(result.cleanedContent).toBe('好的，马上执行。')
  })

  it('恢复的调用 id 互不重复', () => {
    const result = extractTextToolCalls(`${SAMPLE_MULTI_LINE}\n${SAMPLE_INLINE}`)
    const ids = result.toolCalls.map(c => c.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})
