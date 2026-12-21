// src/instrumentation.ts
// Next.js 服务端启动钩子：应用通道配置并启动对应通道连接
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { getChannelManager } = await import('./lib/channel/manager')
    getChannelManager().ensureStarted()
  }
}
