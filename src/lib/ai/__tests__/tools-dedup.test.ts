/**
 * AI 工具定义去重单元测试（spec P7 修复）
 *
 * ai/tools.ts 曾内联一份 CRON_TOOLS 拷贝，且已与 cron/tools.ts 漂移
 * （output_format vs outputFormat）；修复后统一从 cron/tools.ts 导入。
 *
 * 断言：PROMPT_TOOLS 中每个定时任务工具与 CRON_TOOLS 同名工具 deep-equal，
 * 防止未来再次出现两份定义漂移。
 */

import { describe, it, expect, vi } from 'vitest'

// 隔离：阻断 db / logger / engine 的导入期副作用（configManager、引擎链）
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

vi.mock('@/lib/db/queries/ai', () => ({
  getUserAIConfig: vi.fn(),
  upsertUserAIConfig: vi.fn(),
}))
vi.mock('@/lib/logger', () => ({
  logger: { logSystem: vi.fn(), logTool: vi.fn(), logAI: vi.fn() },
}))
vi.mock('@/lib/cron/engine', () => ({
  getCronEngine: () => ({
    registerTask: vi.fn(),
    unregisterTask: vi.fn(),
  }),
}))


import { PROMPT_TOOLS } from '../tools'
import { CRON_TOOLS } from '@/lib/cron/tools'

describe('AI 工具定义去重（P7）', () => {
  it('PROMPT_TOOLS 中的 create_scheduled_task 与 CRON_TOOLS 同名工具 deep-equal', () => {
    const fromCron = CRON_TOOLS.find((t) => t.function.name === 'create_scheduled_task')
    const fromPrompt = PROMPT_TOOLS.find((t) => t.function.name === 'create_scheduled_task')

    expect(fromCron).toBeDefined()
    expect(fromPrompt).toBeDefined()
    // 曾经的漂移点：内联拷贝用 output_format，cron/tools.ts 用 outputFormat
    expect(fromPrompt).toEqual(fromCron)
  })

  it('CRON_TOOLS 全部 11 个工具均出现在 PROMPT_TOOLS 且逐个 deep-equal（无漂移拷贝）', () => {
    expect(CRON_TOOLS.length).toBe(11)

    for (const tool of CRON_TOOLS) {
      const mirrored = PROMPT_TOOLS.find((t) => t.function.name === tool.function.name)
      expect(mirrored, `工具 ${tool.function.name} 应存在于 PROMPT_TOOLS`).toBeDefined()
      expect(mirrored).toEqual(tool)
    }
  })

  it('PROMPT_TOOLS 只包含 CRON_TOOLS 与非定时任务工具，无重复同名工具', () => {
    const names = PROMPT_TOOLS.map((t) => t.function.name)
    const uniqueNames = new Set(names)
    expect(uniqueNames.size).toBe(names.length)
    // 非定时任务工具仍然存在
    expect(names).toContain('reply_in_parts')
    expect(names).toContain('set_prompt')
    expect(names).toContain('get_prompt')
    expect(names).toContain('clear_prompt')
    expect(names).toEqual(expect.arrayContaining([
      'memory_search',
      'memory_read_topic',
      'memory_save',
      'memory_forget',
    ]))
  })
})
