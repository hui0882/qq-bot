/**
 * 文本工具调用恢复模块
 *
 * 背景：部分模型（如网关的 dots3-note-prev）在多轮对话场景下不返回原生
 * tool_calls，而是把工具调用以文本格式输出在 response.content 里：
 *
 *   <dots_function_call>
 *   <invoke name="工具名">
 *   <parameter name="参数名">参数值（可为多行 JSON）</parameter>
 *   </invoke>
 *   </dots_function_call>
 *
 * 若不处理，原始调用文本会被直接发给用户（线上事故：2026-09-05，当日
 * 日志中出现 114 次）。本模块负责：
 * 1. 从文本中识别并解析调用块，恢复为结构化 toolCalls
 * 2. 从正文中剥离所有调用块（含解析失败的块——宁可不执行也不能泄露）
 *
 * 解析以真实日志样本为准：参数标签支持单行/多行值、JSON 对象/数组体、
 * HTML 实体转义（&#91; &#93; 等）；同时兼容无 dots 包裹的裸 <invoke> 块。
 */

import { logger } from '@/lib/logger'

/** 从文本中恢复出的工具调用 */
export interface RecoveredToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface ExtractTextToolCallsResult {
  /** 剥掉所有调用块后的剩余正文（trim，正常文本不受影响） */
  cleanedContent: string
  /** 恢复出的工具调用列表 */
  toolCalls: RecoveredToolCall[]
}

/** dots 风格调用块（开标签） */
const DOTS_OPEN_RE = /<dots_function_call>/
/** dots 块整体（非贪婪，含换行；吞掉块后一个换行避免残留空行） */
const DOTS_BLOCK_RE = /<dots_function_call>[\s\S]*?<\/dots_function_call>[ \t]*\r?\n?/g
/** 裸 invoke 块（非贪婪，含换行） */
const INVOKE_BLOCK_RE = /<invoke\s+name\s*=\s*["']([^"']+)["'][^>]*>[\s\S]*?<\/invoke>[ \t]*\r?\n?/
/** 未闭合的裸 invoke 开标签（兜底：剥到文末，防止残缺调用文本出站） */
const INVOKE_OPEN_RE = /<invoke\s+name\s*=\s*["']([^"']+)["'][^>]*>/
/** 参数标签：name 属性 + 任意值（含换行） */
const PARAMETER_RE = /<parameter\s+name\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/parameter>/g

/** 常见 HTML 实体反转义（真实样本中出现 &#91;/&#93; 转义 JSON 数组括号） */
const HTML_ENTITIES: Record<string, string> = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&#91;': '[',
  '&#93;': ']',
  '&amp;': '&',
}

/** 自增序号：保证同进程内恢复 id 不重复 */
let recoverySeq = 0

/**
 * 从模型文本回复中提取文本格式的工具调用块
 *
 * - 无调用块时原样返回（cleanedContent === content），不产生日志
 * - 解析失败的块同样从 cleanedContent 剥离，并打 toolcall.recovery { parsed: false }
 */
export function extractTextToolCalls(content: string): ExtractTextToolCallsResult {
  if (!content || !DOTS_OPEN_RE.test(content) && !INVOKE_OPEN_RE.test(content)) {
    return { cleanedContent: content, toolCalls: [] }
  }

  const toolCalls: RecoveredToolCall[] = []
  let parsed = true
  let hadBlock = false

  // 1. 先剥离完整的 dots 调用块（整体删除，内部结构交给逐 invoke 解析）
  let working = content.replace(DOTS_BLOCK_RE, (block) => {
    hadBlock = true
    const calls = parseDotsBlock(block)
    if (calls.length === 0) {
      parsed = false
    } else {
      toolCalls.push(...calls)
    }
    return ''
  })

  // 2. dots 开标签未闭合：从开标签处剥到文末（防泄露兜底）
  working = working.replace(/<dots_function_call>[\s\S]*$/, () => {
    hadBlock = true
    parsed = false
    return ''
  })

  // 3. 裸 invoke 块（无 dots 包裹）
  working = working.replace(INVOKE_BLOCK_RE, (block, name: string) => {
    hadBlock = true
    const call = parseInvokeBlock(name, block)
    if (call) {
      toolCalls.push(call)
    } else {
      parsed = false
    }
    return ''
  })

  // 4. 未闭合的裸 invoke 开标签：剥到文末
  working = working.replace(INVOKE_OPEN_RE, () => {
    hadBlock = true
    parsed = false
    return ''
  })

  if (!hadBlock) {
    // 只有开标签正则误报（如普通文本提到 <invoke）、实际未命中任何块
    return { cleanedContent: content, toolCalls: [] }
  }

  const cleanedContent = working.trim()

  logger.logSystem('toolcall.recovery', {
    parsed,
    callCount: toolCalls.length,
    rawLength: content.length,
    cleanedLength: cleanedContent.length,
  })

  return { cleanedContent, toolCalls }
}

/**
 * 解析一个完整的 <dots_function_call> 块，返回其中全部 invoke 调用
 * （块内可包含多个 <invoke>；无法解析出有效调用时返回空数组）
 */
function parseDotsBlock(block: string): RecoveredToolCall[] {
  const calls: RecoveredToolCall[] = []
  const invokeRe = /<invoke\s+name\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/invoke>/g
  let match: RegExpExecArray | null

  while ((match = invokeRe.exec(block)) !== null) {
    const call = parseInvokeBlock(match[1], match[0])
    if (call) {
      calls.push(call)
    }
  }

  return calls
}

/**
 * 解析单个 <invoke> 块文本，提取工具名与参数
 */
function parseInvokeBlock(name: string, block: string): RecoveredToolCall | null {
  const trimmedName = name.trim()
  if (!trimmedName) return null

  const args: Record<string, unknown> = {}
  let match: RegExpExecArray | null
  PARAMETER_RE.lastIndex = 0

  while ((match = PARAMETER_RE.exec(block)) !== null) {
    const key = match[1].trim()
    if (!key) continue
    args[key] = parseParameterValue(match[2])
  }

  return {
    id: `recovered_${Date.now()}_${recoverySeq++}`,
    name: trimmedName,
    arguments: args,
  }
}

/**
 * 解析参数值：HTML 实体反转义 → trim → JSON 体（对象/数组）解析，
 * 解析失败时保留为字符串（不做激进类型猜测，符合工具 JSON schema 的 string 期望）
 */
function parseParameterValue(raw: string): unknown {
  let value = unescapeHtmlEntities(raw).trim()

  if (value.startsWith('{') || value.startsWith('[')) {
    try {
      return JSON.parse(value)
    } catch {
      // 非 JSON 字符串（如手动拼写的花括号文本），保留原字符串
    }
  }

  return value
}

/** HTML 实体反转义（&amp; 最后处理，避免二次反转义） */
function unescapeHtmlEntities(input: string): string {
  let result = input
  for (const [entity, char] of Object.entries(HTML_ENTITIES)) {
    if (entity === '&amp;') continue
    result = result.split(entity).join(char)
  }
  return result.split('&amp;').join('&')
}
