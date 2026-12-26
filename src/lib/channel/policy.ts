// src/lib/channel/policy.ts
// 通道选择策略（纯函数，方便单测）
import type { PlatformConfig } from '@/types/napcat'
import type { ChannelName } from './types'

type ChannelConfigLike = Pick<PlatformConfig, 'channel'>

/**
 * 计算当前实际生效的通道。
 * switcherEnabled=false 时强制走 qqbot，即使配置文件里 active 写了 napcat。
 */
export function resolveEffectiveChannel(config: ChannelConfigLike): ChannelName {
  if (!config.channel?.switcherEnabled) return 'qqbot'
  return config.channel.active === 'napcat' ? 'napcat' : 'qqbot'
}

/**
 * 是否允许切换到 NapCat 通道（只认配置文件中的 switcherEnabled）
 */
export function canSwitchToNapcat(config: ChannelConfigLike): boolean {
  return config.channel?.switcherEnabled === true
}
