/**
 * 长期记忆工具定义与执行
 *
 * 供 AI 按需调用，动态读取深层主题或显式保存/遗忘长期事实。
 * 与定时任务、学校工具保持解耦，不修改其契约。
 */

import type { ToolDefinition } from '../ai/types'
import {
  InvalidMemoryPathError,
  MAX_MEMORY_CONTENT_CHARS,
  SensitiveMemoryError,
  markdownStore,
  type MarkdownMemoryStore,
} from './markdown-store'
import {
  MarkdownBlockRetriever,
  markdownRetriever,
  type MemoryRetriever,
} from './retriever'

export interface MemoryToolResult {
  success: boolean
  message: string
}

export interface MemoryToolDependencies {
  store?: MarkdownMemoryStore
  retriever?: MemoryRetriever
}

// ============ 工具定义（OpenAI function calling） ============

export const MEMORY_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'memory_search',
      description: '在用户长期 Markdown 记忆区块中按关键词或主题检索相关片段。需要回忆用户过去信息、偏好、事件、目标时使用；返回来源文件、行号和区块标题。',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '要查找的关键词或自然语言问题，支持中英文',
          },
          topic: {
            type: 'string',
            description: '可选主题区块，如 profile、preferences、events、goals 或自定义主题',
          },
          limit: {
            type: 'number',
            description: '最多返回条数，1-20，默认 5',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_read_topic',
      description: '读取指定主题区块的完整 Markdown 记忆文件；不传 topic 时列出已有主题。核心索引已在上方，仅在需要深层细节时调用。',
      parameters: {
        type: 'object',
        properties: {
          topic: {
            type: 'string',
            description: '主题名（不含 .md），如 profile、preferences、events、goals、school、projects',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_save',
      description: '用户明确要求记住某件长期事实，或确认应长期保留其偏好、档案、重要事件、目标时，将其规范化写入 Markdown 核心索引与对应主题区块。相同条目会自动更新而非重复追加；禁止保存密码、密钥或 Token。',
      parameters: {
        type: 'object',
        properties: {
          content: {
            type: 'string',
            description: '要记住的单条长期事实，简洁清楚，不含密钥等敏感信息',
          },
          topic: {
            type: 'string',
            description: '可选主题区块名，如 profile、preferences、events、goals 或安全自定义 slug',
          },
          category: {
            type: 'string',
            description: '可选分类：profile、preference、event、goal、fact',
          },
          date: {
            type: 'string',
            description: '可选日期 YYYY-MM-DD，默认今天（Asia/Shanghai）',
          },
        },
        required: ['content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_forget',
      description: '用户明确要求忘掉或纠正过时错误记忆时，从 MEMORY.md 与主题区块删除精确条目或匹配关键词的记忆。',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '要删除的记忆关键词或完整条目内容',
          },
          topic: {
            type: 'string',
            description: '可选限定主题区块',
          },
          exact: {
            type: 'boolean',
            description: '是否仅按完整条目精确匹配，默认 false',
          },
        },
        required: ['query'],
      },
    },
  },
]

// ============ 参数辅助 ============

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function optionalString(value: unknown): string | undefined {
  return nonEmptyString(value)
}

function optionalLimit(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(1, Math.min(20, Math.floor(value)))
  }
  return undefined
}

// ============ 工具执行 ============

export async function executeMemoryTool(
  userId: string | number,
  toolName: string,
  args: Record<string, unknown>,
  deps: MemoryToolDependencies = {},
): Promise<MemoryToolResult> {
  const store = deps.store || markdownStore
  const retriever = deps.retriever || (deps.store ? new MarkdownBlockRetriever(deps.store) : markdownRetriever)
  const ownerId = String(userId)

  try {
    switch (toolName) {
      case 'memory_search': {
        const query = nonEmptyString(args.query)
        if (!query) return { success: false, message: 'memory_search 缺少 query' }
        const results = await retriever.search(ownerId, query, {
          limit: optionalLimit(args.limit),
          topic: optionalString(args.topic),
        })
        if (results.length === 0) {
          return { success: true, message: `未找到与「${query}」相关的长期记忆。` }
        }
        const lines = results.map((result, index) => {
          const datePart = result.date ? `/${result.date}` : ''
          return `${index + 1}. [${result.source}:${result.line} | ${result.blockTitle}${datePart}] ${result.content}`
        })
        return {
          success: true,
          message: `找到 ${results.length} 条相关长期记忆：\n${lines.join('\n')}`,
        }
      }

      case 'memory_read_topic': {
        const topic = optionalString(args.topic)
        if (!topic) {
          store.ensureInitialized(ownerId)
          const topics = store.listTopics(ownerId)
          if (topics.length === 0) {
            return { success: true, message: '当前还没有主题记忆区块。' }
          }
          return { success: true, message: `已有主题区块：${topics.join('、')}` }
        }
        const content = store.readTopic(ownerId, topic)
        if (content === null) {
          return { success: true, message: `主题区块「${topic}」尚未创建。` }
        }
        const maxOutput = 8000
        const output = content.length > maxOutput
          ? `${content.slice(0, maxOutput)}\n…（内容过长，已截断）`
          : content
        return { success: true, message: output }
      }

      case 'memory_save': {
        const content = nonEmptyString(args.content)
        if (!content) return { success: false, message: 'memory_save 缺少 content' }
        if (content.length > MAX_MEMORY_CONTENT_CHARS) {
          return { success: false, message: `记忆内容过长，请控制在 ${MAX_MEMORY_CONTENT_CHARS} 字以内` }
        }
        const category = optionalString(args.category) || optionalString(args.type)
        const saved = store.saveMemory(ownerId, {
          content,
          topic: optionalString(args.topic),
          category,
          date: optionalString(args.date),
        })

        if (saved.action === 'NOOP') {
          return {
            success: true,
            message: `ℹ️ 该长期记忆已存在，无需重复保存（topics/${saved.topic}.md）。`,
          }
        }
        const verb = saved.action === 'UPDATE' ? '更新' : '保存'
        return {
          success: true,
          message: `✅ 已${verb}长期记忆到 MEMORY.md 与 topics/${saved.topic}.md。`,
        }
      }

      case 'memory_forget': {
        const query = nonEmptyString(args.query)
          || nonEmptyString(args.content)
          || nonEmptyString(args.keyword)
          || nonEmptyString(args.entry)
        if (!query) return { success: false, message: 'memory_forget 缺少 query' }
        const forgotten = store.forgetMemory(ownerId, query, {
          topic: optionalString(args.topic),
          exact: args.exact === true,
        })
        if (forgotten.removed.length === 0) {
          return { success: true, message: `未找到匹配「${query}」的长期记忆，未做修改。` }
        }
        const sources = Array.from(new Set(forgotten.filesChanged))
        return {
          success: true,
          message: `✅ 已遗忘 ${forgotten.removed.length} 条匹配记忆（更新文件：${sources.join('、')}）。`,
        }
      }

      default:
        return { success: false, message: `未知记忆工具: ${toolName}` }
    }
  } catch (err) {
    if (err instanceof SensitiveMemoryError) {
      return {
        success: false,
        message: `⚠️ 检测到疑似${err.reason}，已拒绝写入长期记忆；请不要在记忆中保存密码、密钥或 Token。`,
      }
    }
    if (err instanceof InvalidMemoryPathError) {
      return { success: false, message: `⚠️ ${err.message}` }
    }
    return {
      success: false,
      message: `记忆工具执行失败：${err instanceof Error ? err.message : '未知错误'}`,
    }
  }
}
