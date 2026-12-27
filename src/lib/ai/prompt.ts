// src/lib/ai/prompt.ts
import type { ChatMessage } from './types'

/** 静态长期记忆工具使用规则（始终放在稳定 system 前缀，不随轮次变化） */
export const MEMORY_SYSTEM_GUIDE = `## 长期记忆使用规则
- 首条 system 末尾的【核心记忆索引】来自用户 MEMORY.md，是稳定的长期记忆索引；它只保留精选条目，不代表全部细节。
- 需要回忆深层偏好、档案、事件或目标时，按需调用 memory_search 检索片段，再用 memory_read_topic 读取相关主题区块。
- 只有用户明确要求记住/纠正/忘掉长期信息，或确认该信息属于应长期保留的事实、偏好、目标时，才调用 memory_save 或 memory_forget。
- 禁止在长期记忆中保存密码、验证码、API Key、Token 或其他密钥。`

/** 静态当前时间约定：实际时间只附在最新 user 消息，避免破坏 system 前缀缓存 */
export const CURRENT_TIME_SYSTEM_RULE = `## 当前时间约定
- 本轮当前时间以最新一条 user 消息开头的 [当前时间: YYYY-MM-DD HH:mm (Asia/Shanghai)] 为准。
- 历史消息前缀 [MM-DD HH:mm] 表示该消息的发送时间；相对时间推算均以当前时间为基准。
- 系统提示词保持静态，不包含精确到秒的动态时间戳；旧定时任务说明中关于“系统提示词附带当前时间”的描述已废弃，请以最新 user 消息头部为准。`

/** 格式化 Asia/Shanghai（UTC+8，无夏令时）时间，精确到分钟 */
export function formatShanghaiMinute(now: Date = new Date()): string {
  const shanghai = new Date(now.getTime() + 8 * 60 * 60 * 1000)
  const year = shanghai.getUTCFullYear()
  const month = String(shanghai.getUTCMonth() + 1).padStart(2, '0')
  const day = String(shanghai.getUTCDate()).padStart(2, '0')
  const hour = String(shanghai.getUTCHours()).padStart(2, '0')
  const minute = String(shanghai.getUTCMinutes()).padStart(2, '0')
  return `${year}-${month}-${day} ${hour}:${minute}`
}

/** 最新 user 消息头部附注，不写入 Memory 原始消息 */
export function buildCurrentUserTurn(userMessage: string, now: Date = new Date()): string {
  return `[当前时间: ${formatShanghaiMinute(now)} (Asia/Shanghai)]\n${userMessage}`
}

/**
 * 根据回复类型构建系统提示词。
 * 支持从全局配置读取自定义 system prompt，语音模式自动追加简洁规则。
 */
export function buildSystemPrompt(
  replyType: 'text' | 'voice',
  customSystemPrompt?: string,
): ChatMessage {
  const base = customSystemPrompt || '你是一个友好、有帮助的 AI 助手。请用中文回复。'

  // 分段回复工具说明
  const splitToolHint = '\n\n重要：当用户的问题需要详细解释或较长回复时（如解释概念、提供建议、回答复杂问题），' +
    '请使用 reply_in_parts 工具先给出简短的第一反应，然后再详细回复。' +
    '这会让用户感受到你在认真倾听和关心他们。' +
    '对于简单的问候、简短回答等不需要分段的情况，直接回复即可。'

  if (replyType === 'voice') {
    return {
      role: 'system',
      content: `${base}\n\n你的回复将通过语音播报，请遵守以下规则：\n` +
        '1. 回复简洁干净，控制在 100 字以内\n' +
        '2. 不使用 markdown 格式、代码块、列表符号\n' +
        '3. 不使用括号注释、表情符号\n' +
        '4. 语句通顺自然，适合朗读\n' +
        '5. 直接回答问题，不要说"好的""没问题"等开场白' +
        splitToolHint,
    }
  }

  return {
    role: 'system',
    content: base + splitToolHint,
  }
}
