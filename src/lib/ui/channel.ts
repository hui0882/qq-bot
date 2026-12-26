// src/lib/ui/channel.ts
// 通道状态与导航可见性纯逻辑（供导航壳、概览页、联系人提示与单测共用）

export type ChannelName = 'qqbot' | 'napcat'
export type StatusTone = 'success' | 'warning' | 'danger' | 'default'

export interface ChannelState {
  /** 当前实际生效的通道 */
  active: ChannelName
  /** 配置文件中记录的通道选择 */
  configured?: ChannelName
  /** 是否允许在 Web 端切换通道（配置文件开关） */
  switcherEnabled: boolean
  qqbotStatus: string
  qqbotConfigured: boolean
  napcatStatus: string
}

export interface StatusView {
  label: string
  tone: StatusTone
  description: string
}

/**
 * 「联系人」导航项是否可见：
 * - 已加载通道状态且 switcherEnabled === false → 隐藏（官方单聊模式）
 * - switcherEnabled === true → 显示（旧 NapCat 通道能力）
 * - 状态尚未加载（null/undefined）→ 暂按兼容策略显示，避免首屏闪烁与请求失败时误隐藏
 */
export function isContactsNavVisible(
  state: Pick<ChannelState, 'switcherEnabled'> | null | undefined,
): boolean {
  if (!state) return true
  return state.switcherEnabled === true
}

const QQBOT_STATUS_MAP: Record<string, StatusView> = {
  connected: {
    label: '已连接',
    tone: 'success',
    description: 'QQ 官方机器人已连接，可正常收发消息',
  },
  connecting: {
    label: '连接中',
    tone: 'warning',
    description: '正在连接 QQ 官方机器人网关',
  },
  disconnected: {
    label: '未连接',
    tone: 'default',
    description: 'QQ 官方机器人尚未连接',
  },
  error: {
    label: '连接异常',
    tone: 'danger',
    description: 'QQ 官方机器人连接异常，请检查凭证与网络',
  },
}

/** 将 /api/channel 的 qqbotStatus 映射为统一状态视图（标签 / 色调 / 说明） */
export function getQqbotStatusView(status: string | null | undefined): StatusView {
  if (!status) {
    return { label: '未知', tone: 'default', description: '尚未获取 QQ 官方机器人状态' }
  }
  return QQBOT_STATUS_MAP[status] ?? {
    label: status,
    tone: 'default',
    description: `QQ 官方机器人状态：${status}`,
  }
}

export function getChannelLabel(channel: string | null | undefined): string {
  switch (channel) {
    case 'qqbot':
      return 'QQ 官方机器人'
    case 'napcat':
      return 'NapCat'
    default:
      return '未知通道'
  }
}

export function getChannelTone(channel: string | null | undefined): StatusTone {
  if (channel === 'qqbot') return 'success'
  if (channel === 'napcat') return 'warning'
  return 'default'
}

/** 当前有效通道是否为旧 NapCat 面板 */
export function isLegacyNapcatState(
  state: Pick<ChannelState, 'active'> | null | undefined,
): boolean {
  return state?.active === 'napcat'
}
