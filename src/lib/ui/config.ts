// src/lib/ui/config.ts
// 配置页纯逻辑：密钥脱敏占位判定、保存负载构建（避免掩码覆盖真实密钥）

export const MASKED_SECRET_PLACEHOLDER = '••••••••'

/** 判断配置接口返回/提交的密钥值是否为脱敏占位符（兼容历史 '***' 与圆点掩码） */
export function isMaskedSecretPlaceholder(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  return trimmed === '***' || /^[•*]+$/.test(trimmed)
}

/** 密钥输入框为空或仍为掩码占位符时，视为「不修改真实密钥」 */
export function isSecretKeptUnchanged(value: unknown): boolean {
  return typeof value !== 'string' || value.trim() === '' || isMaskedSecretPlaceholder(value)
}

export interface ConfigSaveShape {
  channel?: { active?: string; switcherEnabled?: boolean }
  qqbot?: { appId?: string; clientSecret?: string }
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
 * - qqbot.clientSecret 留空或保持掩码时不下发，防止真实密钥被空值/掩码覆盖
 * - 其余配置原样保留（由后端继续做掩码过滤）
 */
export function buildConfigSavePayload<T extends ConfigSaveShape>(config: T): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ...(config as Record<string, unknown>),
    channel: { active: resolveEffectiveChannel(config) },
  }

  if (config.qqbot) {
    const qqbot: Record<string, unknown> = { ...config.qqbot }
    if (isSecretKeptUnchanged(qqbot.clientSecret)) {
      delete qqbot.clientSecret
    }
    payload.qqbot = qqbot
  }

  return payload
}

/** 输入框是否应显示「已脱敏」提示 */
export function shouldShowMaskedHint(value: unknown): boolean {
  return isMaskedSecretPlaceholder(value)
}
