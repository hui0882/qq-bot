// src/lib/ai/tools.ts
// AI 工具定义与执行（原生 function calling）

import { getUserAIConfig, upsertUserAIConfig } from '@/lib/db/queries/ai'
import type { ToolDefinition } from './types'
// 定时任务工具统一定义（spec P7 去重：删除本文件的内联拷贝，避免两份定义漂移）
import { CRON_TOOLS } from '@/lib/cron/tools'
import { MEMORY_TOOLS, executeMemoryTool } from '@/lib/memory/tools'

// ============ 工具定义（OpenAI 格式） ============

export const PROMPT_TOOLS: ToolDefinition[] = [
  ...CRON_TOOLS,
  ...MEMORY_TOOLS,
  {
    type: 'function',
    function: {
      name: 'reply_in_parts',
      description: '分段回复工具。当用户的问题需要详细解释、提供建议、回答复杂问题时，必须使用此工具。' +
        '它会让回复更自然，像真人聊天一样先给出简短反应，再详细解答。' +
        '只有简单的问候、确认、简短回答（少于20字）才不需要使用此工具。',
      parameters: {
        type: 'object',
        properties: {
          first_response: {
            type: 'string',
            description: '简短的第一反应（10-30字），表达关心和理解，如"我来帮你分析一下"、"这个问题很好"、"别担心，我来帮你看看"',
          },
        },
        required: ['first_response'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_prompt',
      description: '设置或修改用户的个人提示词。当用户表达任何关于回复风格、角色设定、行为偏好的要求时使用此工具。例如："以后回答要简洁"、"你是一个猫娘"、"记住用幽默风格"、"以后你的回答风格能更加可爱"等。',
      parameters: {
        type: 'object',
        properties: {
          content: {
            type: 'string',
            description: '完整的提示词内容，需要将用户的偏好转化为清晰的提示词语句',
          },
        },
        required: ['content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_prompt',
      description: '查看用户当前的个人提示词。当用户询问"我的提示词是什么"、"你现在是什么设定"时使用。',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'clear_prompt',
      description: '清除用户的个人提示词，恢复使用全局默认提示词。当用户说"清除提示词"、"恢复默认"、"去掉提示词"时使用。',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
]

// ============ 工具执行结果 ============

export type ToolResultStatus = 'success' | 'partial' | 'warning' | 'error'

export interface ToolResult {
  success: boolean
  message: string
  /** 结构化状态，供模型区分成功 / 部分失败 / 告警 / 失败 */
  status?: ToolResultStatus
  /** 可选结构化数据 */
  data?: unknown
}

/**
 * 分类定时任务工具返回文本：
 * - ❌ / 失败前缀 / 未知工具 → error, success=false
 * - ⚠️（含"没有可修改内容"等空更新）→ warning, success=false
 * - 批量部分失败 → partial, success=false
 * - 其余 → success
 */
export function classifyCronToolMessage(message: string): ToolResult {
  const cleaned = typeof message === 'string' ? message : String(message)

  const batchMatch = cleaned.match(/批量操作完成：成功\s*(\d+)\s*\/\s*失败\s*(\d+)/)
  if (batchMatch) {
    const ok = parseInt(batchMatch[1], 10)
    const failed = parseInt(batchMatch[2], 10)
    if (failed > 0) {
      return {
        success: false,
        status: ok > 0 ? 'partial' : 'error',
        message: cleaned,
        data: { successCount: ok, failedCount: failed },
      }
    }
    return {
      success: true,
      status: 'success',
      message: cleaned,
      data: { successCount: ok, failedCount: 0 },
    }
  }

  if (/^(创建失败|更新失败|删除失败|暂停失败|恢复失败|查询失败|批量创建失败|批量更新失败|批量删除失败|批量暂停失败|批量恢复失败|批量操作失败)/.test(cleaned)
    || cleaned.startsWith('❌')
    || cleaned.startsWith('未知的定时任务工具')) {
    return { success: false, status: 'error', message: cleaned }
  }

  if (cleaned.startsWith('⚠️')) {
    return { success: false, status: 'warning', message: cleaned }
  }

  return { success: true, status: 'success', message: cleaned }
}

/**
 * 执行工具调用，返回结果
 */
export async function executeToolCall(userId: string | number, toolName: string, args: Record<string, unknown>): Promise<ToolResult> {
  switch (toolName) {
    case 'set_prompt': {
      const content = args.content as string
      if (!content || content.trim().length === 0) {
        return { success: false, message: '提示词内容不能为空' }
      }
      if (content.length > 2000) {
        return { success: false, message: '提示词过长，请控制在 2000 字以内' }
      }
      upsertUserAIConfig(userId, {
        enabled: 1,
        custom_system_prompt: content.trim(),
      })
      return { success: true, message: `✅ 好的，我已经记住了你的偏好！以后会按照这个风格回复你。` }
    }

    case 'get_prompt': {
      const config = getUserAIConfig(userId)
      if (config?.custom_system_prompt) {
        return { success: true, message: `📝 当前个人提示词：${config.custom_system_prompt}` }
      }
      return { success: true, message: '📝 你还没有设置个人提示词，当前使用全局默认提示词。' }
    }

    case 'clear_prompt': {
      upsertUserAIConfig(userId, {
        enabled: 1,
        custom_system_prompt: null,
      })
      return { success: true, message: '✅ 个人提示词已清除，将使用全局默认提示词。' }
    }

    // 长期 Markdown 记忆工具（按需检索、读取主题区块、保存与遗忘）
    case 'memory_search':
    case 'memory_read_topic':
    case 'memory_save':
    case 'memory_forget': {
      return executeMemoryTool(userId, toolName, args)
    }

    // 定时任务工具（动态导入避免循环依赖）
    case 'create_scheduled_task':
    case 'list_scheduled_tasks':
    case 'get_scheduled_task_detail':
    case 'update_scheduled_task':
    case 'delete_scheduled_task':
    case 'pause_scheduled_task':
    case 'resume_scheduled_task':
    case 'batch_create_scheduled_tasks':
    case 'batch_update_scheduled_tasks':
    case 'batch_delete_scheduled_tasks':
    case 'batch_pause_resume_scheduled_tasks': {
      try {
        const { executeCronToolCall } = await import('@/lib/cron/tools')
        const message = await executeCronToolCall(toolName, args as Record<string, any>, String(userId))
        return classifyCronToolMessage(message)
      } catch (err) {
        return { success: false, message: `定时任务工具执行失败: ${(err as Error).message}` }
      }
    }

    default: {
      // 尝试 school 工具（动态导入避免循环依赖）
      try {
        const { executeSchoolTool } = await import('@/lib/school/tools')
        const result = await executeSchoolTool(userId, toolName, args)
        return { ...result, status: result.success ? 'success' : 'error' }
      } catch {
        return { success: false, message: `未知工具: ${toolName}` }
      }
    }
  }
}
