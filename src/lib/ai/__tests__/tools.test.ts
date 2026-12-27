/**
 * AI 工具执行单元测试
 *
 * 重点覆盖 executeToolCall 对定时任务工具结果的真实成败判定：
 * 修复前 cron 分支无条件返回 success: true，导致"创建成功"假消息被当成成功。
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'

// Hoisted mocks
const { mockExecuteCronToolCall, mockExecuteMemoryTool } = vi.hoisted(() => ({
  mockExecuteCronToolCall: vi.fn(),
  mockExecuteMemoryTool: vi.fn(),
}))

vi.mock('@/lib/config', () => ({
  configManager: {
    getConfig: () => ({
      channel: { active: 'qqbot', switcherEnabled: false },
      log: { maxEntries: 100, persistToFile: false, logDir: 'data/logs' },
      ai: {},
    }),
    onUpdate: vi.fn(),
  },
}))

// Mock 定时任务工具模块（CRON_TOOLS 为静态导入，executeCronToolCall 为动态导入）
vi.mock('@/lib/cron/tools', () => ({
  CRON_TOOLS: [],
  executeCronToolCall: mockExecuteCronToolCall,
}))

vi.mock('@/lib/memory/tools', () => ({
  MEMORY_TOOLS: [],
  executeMemoryTool: mockExecuteMemoryTool,
}))

// Mock AI 配置查询，避免引入真实 db
vi.mock('@/lib/db/queries/ai', () => ({
  getUserAIConfig: vi.fn(),
  upsertUserAIConfig: vi.fn(),
}))

import { executeToolCall } from '../tools'

describe('executeToolCall - 定时任务工具成功判定', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    '创建失败：缺少任务名称',
    '更新失败：任务不存在',
    '删除失败：数据库错误',
    '暂停失败：未知错误',
    '恢复失败：计算错误',
    '查询失败：缺少任务 ID',
    '批量创建失败：tasks 不能为空',
    '批量更新失败：task_ids 不能为空',
    '批量删除失败：task_ids 不能为空',
    '批量暂停失败：task_ids 不能为空',
    '批量恢复失败：task_ids 不能为空',
    '批量操作失败：action 必须为 pause 或 resume',
  ])('消息以"X失败："开头（%s）应判定为失败', async (message) => {
    mockExecuteCronToolCall.mockResolvedValue(message)

    const result = await executeToolCall(123, 'create_scheduled_task', {})

    expect(result.success).toBe(false)
    expect(result.message).toBe(message)
  })

  it('以"❌"开头的消息（任务不存在）应判定为失败', async () => {
    mockExecuteCronToolCall.mockResolvedValue('❌ 任务不存在，请检查任务 ID')

    const result = await executeToolCall(123, 'get_scheduled_task_detail', {})

    expect(result.success).toBe(false)
    expect(result.message).toBe('❌ 任务不存在，请检查任务 ID')
  })

  it('"未知的定时任务工具"消息应判定为失败', async () => {
    mockExecuteCronToolCall.mockResolvedValue('未知的定时任务工具: foo_tool')

    const result = await executeToolCall(123, 'foo_tool', {})

    expect(result.success).toBe(false)
  })

  it('正常创建成功消息应判定为成功', async () => {
    mockExecuteCronToolCall.mockResolvedValue(
      '定时任务创建成功！\n\n任务名称：测试任务\n任务 ID：abc123',
    )

    const result = await executeToolCall(123, 'create_scheduled_task', {})

    expect(result.success).toBe(true)
  })

  it('暂停/恢复等成功提示（emoji 前缀）应判定为成功', async () => {
    mockExecuteCronToolCall.mockResolvedValue('⏸️ 已暂停任务「测试」')

    const result = await executeToolCall(123, 'pause_scheduled_task', {})

    expect(result.success).toBe(true)
  })

  it('警示类消息（⚠️ 开头）应判定为 warning + success=false，供模型识别空更新/告警', async () => {
    mockExecuteCronToolCall.mockResolvedValue('⚠️ 任务「测试」已经是暂停状态')

    const result = await executeToolCall(123, 'pause_scheduled_task', {})

    expect(result.success).toBe(false)
    expect(result.status).toBe('warning')
  })

  it('executeCronToolCall 抛异常时判定为失败', async () => {
    mockExecuteCronToolCall.mockRejectedValue(new Error('boom'))

    const result = await executeToolCall(123, 'resume_scheduled_task', {})

    expect(result.success).toBe(false)
    expect(result.message).toContain('定时任务工具执行失败')
    expect(result.message).toContain('boom')
  })

  it.each([
    'batch_create_scheduled_tasks',
    'batch_update_scheduled_tasks',
    'batch_delete_scheduled_tasks',
    'batch_pause_resume_scheduled_tasks',
  ])('批量工具 %s 应路由到 executeCronToolCall（而非落入 default 未知工具）', async (toolName) => {
    mockExecuteCronToolCall.mockResolvedValue('批量操作完成：成功 1 / 失败 0')

    const args = toolName === 'batch_create_scheduled_tasks' ? { tasks: [] } : { task_ids: [] }
    const result = await executeToolCall(123, toolName, args)

    expect(mockExecuteCronToolCall).toHaveBeenCalledWith(toolName, args, '123')
    expect(result.success).toBe(true)
    expect(result.message).toBe('批量操作完成：成功 1 / 失败 0')
  })

  it('批量全部成功应判定为 success', async () => {
    const message = '批量操作完成：成功 2 / 失败 0'
    mockExecuteCronToolCall.mockResolvedValue(message)
    const result = await executeToolCall(123, 'batch_delete_scheduled_tasks', {})
    expect(result.success).toBe(true)
    expect(result.status).toBe('success')
    expect(result.message).toBe(message)
  })

  it('批量部分失败应判定为 partial + success=false，不伪装成完全成功', async () => {
    const message = '批量操作完成：成功 1 / 失败 2\n✅ abc12345 任务A: 已删除\n❌ xyz98765 任务B: 任务不存在\n❌ qwe45678 任务C: 任务不存在'
    mockExecuteCronToolCall.mockResolvedValue(message)
    const result = await executeToolCall(123, 'batch_delete_scheduled_tasks', {})
    expect(result.success).toBe(false)
    expect(result.status).toBe('partial')
    expect(result.message).toBe(message)
  })
})


describe('executeToolCall - 长期记忆工具路由', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    ['memory_search', { query: '学校' }],
    ['memory_read_topic', { topic: 'profile' }],
    ['memory_save', { content: '喜欢简洁回复' }],
    ['memory_forget', { query: '旧偏好' }],
  ])('%s 路由到 executeMemoryTool 并透传 userId/args', async (toolName, args) => {
    mockExecuteMemoryTool.mockResolvedValue({ success: true, message: `${toolName} ok` })

    const result = await executeToolCall(456, toolName, args)

    expect(mockExecuteMemoryTool).toHaveBeenCalledWith(456, toolName, args)
    expect(mockExecuteCronToolCall).not.toHaveBeenCalled()
    expect(result).toEqual({ success: true, message: `${toolName} ok` })
  })
})
