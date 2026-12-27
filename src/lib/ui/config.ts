// src/lib/ui/config.ts
// 配置页纯逻辑：敏感输入默认隐藏/显隐切换、保存负载构建（避免意外掩码覆盖真实密钥）

export const MASKED_SECRET_PLACEHOLDER = '••••••••'

export type QqbotCredentialField = 'appId' | 'clientSecret'

export const QQBOT_CREDENTIAL_FIELDS: readonly QqbotCredentialField[] = ['appId', 'clientSecret']

export const QQBOT_CREDENTIAL_LABELS: Record<QqbotCredentialField, string> = {
  appId: 'QQ 机器人 AppID',
  clientSecret: 'QQ 机器人 ClientSecret',
}

/** 设置页需要默认隐藏 + 小眼睛切换的敏感字段 */
export type SecretVisibilityField =
  | 'qqbotAppId'
  | 'qqbotClientSecret'
  | 'aiApiKey'
  | 'ttsApiKey'

export const SECRET_FIELD_LABELS: Readonly<Record<SecretVisibilityField, string>> = {
  qqbotAppId: QQBOT_CREDENTIAL_LABELS.appId,
  qqbotClientSecret: QQBOT_CREDENTIAL_LABELS.clientSecret,
  aiApiKey: 'AI API Key',
  ttsApiKey: 'TTS API Key',
}

/** 所有敏感字段输入框默认均为隐藏态（type="password"） */
export const DEFAULT_SECRET_VISIBILITY: Readonly<Record<SecretVisibilityField, boolean>> = {
  qqbotAppId: false,
  qqbotClientSecret: false,
  aiApiKey: false,
  ttsApiKey: false,
}

/** QQ 机器人 AppID 与 ClientSecret 输入框默认均为隐藏态（type="password"） */
export const DEFAULT_QQBOT_CREDENTIAL_VISIBILITY: Readonly<Record<QqbotCredentialField, boolean>> = {
  appId: DEFAULT_SECRET_VISIBILITY.qqbotAppId,
  clientSecret: DEFAULT_SECRET_VISIBILITY.qqbotClientSecret,
}

/** 根据显隐状态返回输入框 type：默认隐藏为 password，点击小眼睛后为 text */
export function getCredentialInputType(revealed: boolean): 'text' | 'password' {
  return revealed ? 'text' : 'password'
}

/** 切换显隐状态（纯函数，便于单测与复用） */
export function toggleCredentialReveal(revealed: boolean): boolean {
  return !revealed
}

/** 生成眼睛按钮的可访问标签，如「显示 QQ 机器人 AppID」/「隐藏 QQ 机器人 ClientSecret」 */
export function getVisibilityToggleLabel(name: string, revealed: boolean): string {
  return `${revealed ? '隐藏' : '显示'} ${name}`
}

/** 按敏感字段生成小眼睛按钮的可访问标签，如「显示 AI API Key」/「隐藏 TTS API Key」 */
export function getSecretToggleLabel(field: SecretVisibilityField, revealed: boolean): string {
  return getVisibilityToggleLabel(SECRET_FIELD_LABELS[field], revealed)
}

/** 判断配置接口返回/提交的密钥值是否为脱敏占位符（兼容历史 '***' 与圆点掩码） */
export function isMaskedSecretPlaceholder(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  return trimmed === '***' || /^[•*]+$/.test(trimmed)
}

export interface ConfigSaveShape {
  channel?: { active?: string; switcherEnabled?: boolean }
  qqbot?: { appId?: string; clientSecret?: string }
  ai?: { apiKey?: string }
  tts?: { apiKey?: string }
}

/** 依据 switcherEnabled 计算实际应提交的通道（switcherEnabled 只允许在配置文件修改） */
export function resolveEffectiveChannel(config: ConfigSaveShape): 'qqbot' | 'napcat' {
  return config.channel?.switcherEnabled === true && config.channel.active === 'napcat'
    ? 'napcat'
    : 'qqbot'
}

/**
 * 构造 POST /api/config 请求体：
 * - channel 仅提交 active（按有效通道），不下发 switcherEnabled
 * - qqbot.clientSecret / ai.apiKey / tts.apiKey 仅在仍为意外掩码占位符时不下发，避免误覆盖真实密钥
 * - 空字符串会原样提交：GET 已返回真实配置，清空输入即表示清空已保存的密钥
 * - 其余配置原样保留（由后端继续做其他密钥字段掩码过滤）
 */
export function buildConfigSavePayload<T extends ConfigSaveShape>(config: T): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ...(config as Record<string, unknown>),
    channel: { active: resolveEffectiveChannel(config) },
  }

  if (config.qqbot) {
    const qqbot: Record<string, unknown> = { ...config.qqbot }
    if (isMaskedSecretPlaceholder(qqbot.clientSecret)) {
      delete qqbot.clientSecret
    }
    payload.qqbot = qqbot
  }

  if (config.ai) {
    const ai: Record<string, unknown> = { ...config.ai }
    if (isMaskedSecretPlaceholder(ai.apiKey)) {
      delete ai.apiKey
    }
    payload.ai = ai
  }

  if (config.tts) {
    const tts: Record<string, unknown> = { ...config.tts }
    if (isMaskedSecretPlaceholder(tts.apiKey)) {
      delete tts.apiKey
    }
    payload.tts = tts
  }

  return payload
}
