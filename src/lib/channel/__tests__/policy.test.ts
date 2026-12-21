import { describe, it, expect } from 'vitest'
import { canSwitchToNapcat, resolveEffectiveChannel } from '../policy'
import type { ChannelConfig } from '@/types/napcat'

function cfg(channel: ChannelConfig) {
  return { channel }
}

describe('resolveEffectiveChannel', () => {
  it('switcherEnabled=false 且 active=qqbot → qqbot', () => {
    expect(resolveEffectiveChannel(cfg({ active: 'qqbot', switcherEnabled: false }))).toBe('qqbot')
  })

  it('switcherEnabled=false 即使 active=napcat 也强制走 qqbot', () => {
    expect(resolveEffectiveChannel(cfg({ active: 'napcat', switcherEnabled: false }))).toBe('qqbot')
  })

  it('switcherEnabled=true 且 active=napcat → napcat', () => {
    expect(resolveEffectiveChannel(cfg({ active: 'napcat', switcherEnabled: true }))).toBe('napcat')
  })

  it('switcherEnabled=true 且 active=qqbot → qqbot', () => {
    expect(resolveEffectiveChannel(cfg({ active: 'qqbot', switcherEnabled: true }))).toBe('qqbot')
  })
})

describe('canSwitchToNapcat', () => {
  it('只有 switcherEnabled 严格为 true 时才允许', () => {
    expect(canSwitchToNapcat(cfg({ active: 'qqbot', switcherEnabled: false }))).toBe(false)
    expect(canSwitchToNapcat(cfg({ active: 'qqbot', switcherEnabled: true }))).toBe(true)
  })
})
