// src/lib/config.ts
import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync } from 'fs'
import { join } from 'path'
import type { PlatformConfig, CommandDefinition } from '@/types/napcat'
import { initializeDatabase } from './db/init'

/** 配置接口返回给前端的密钥脱敏占位符（与设置页展示风格一致） */
export const MASKED_SECRET = '••••••••'

/** 判断提交值是否为脱敏占位符（兼容历史 '***' 与当前圆点掩码） */
export function isMaskedSecretValue(value: unknown): boolean {
  return value === '***' || value === MASKED_SECRET
}

/**
 * 合并默认命令定义与用户自定义定义
 * 以默认定义为基础，用用户同名项覆盖，再追加用户独有的项
 */
function mergeDefinitions(
  defaults: CommandDefinition[],
  userDefs?: CommandDefinition[],
): CommandDefinition[] {
  if (!userDefs || userDefs.length === 0) return defaults
  const map = new Map<string, CommandDefinition>()
  for (const def of defaults) map.set(def.name, def)
  for (const def of userDefs) map.set(def.name, def) // 用户覆盖默认
  return Array.from(map.values())
}

const CONFIG_PATH = join(process.cwd(), 'data', 'config.json')
const TEMPLATE_PATH = join(process.cwd(), 'data', 'config.template.json')

const DEFAULT_CONFIG: PlatformConfig = {
  channel: {
    active: 'qqbot',
    switcherEnabled: false,
  },
  qqbot: {
    appId: '',
    clientSecret: '',
  },
  ws: {
    url: '',
    token: '',
    reconnect: true,
    reconnectInterval: 5000,
    maxReconnectInterval: 30000,
  },
  tts: {
    enabled: false,
    apiUrl: '',
    apiKey: '',
    model: '',
    voice: '',
    style: '',
    format: 'wav',
  },
  voiceReply: {
    mode: 'off',
    allowUserOverride: false,
  },
  friendRequest: {
    mode: 'auto',
    welcomeMessage: '',
  },
  auth: {
    token: 'napcat-admin-token',
  },
  log: {
    maxEntries: 5000,
    persistToFile: true,
    logDir: 'data/logs',
  },
  commands: {
    enabled: true,
    prefix: '/',
    allowUserOverride: false,
    definitions: [
      {
        name: 'help',
        description: '查看所有可用命令',
        usage: '/help',
        enabled: true,
        handler: 'builtin:help',
      },
      {
        name: 'response-type',
        description: '设置回复模式（语音/文本）',
        usage: '/response-type <voice|text|auto>',
        enabled: true,
        handler: 'builtin:response-type',
        args: [
          {
            name: 'mode',
            required: true,
            values: ['voice', 'text', 'auto'],
            description: '回复模式',
          },
        ],
        conditions: {
          requireAllowUserOverride: true,
          requireTtsEnabled: true,
        },
      },
      {
        name: 'prompt',
        description: '设置/查看/清除个人提示词',
        usage: '/prompt [内容|clear]',
        enabled: true,
        handler: 'builtin:prompt',
      },
      {
        name: 'set-config',
        description: '配置学校平台账号密码',
        usage: '/set-config [账号] [密码]',
        enabled: true,
        handler: 'builtin:set-homework-config',
      },
      {
        name: 'homework',
        description: '查询待提交作业',
        usage: '/homework',
        enabled: true,
        handler: 'builtin:homework',
      },
      {
        name: 'clear',
        description: '清空 AI 对话上下文',
        usage: '/clear',
        enabled: true,
        handler: 'builtin:clear',
      },
      {
        name: 'cron',
        description: '定时任务管理',
        usage: '/cron [list|delete|pause|resume|run|logs] [id]',
        enabled: true,
        handler: 'builtin:cron',
      },
    ],
  },
  ai: {
    enabled: false,
    baseUrl: '',
    apiKey: '',
    model: '',
    maxTokens: 2048,
    temperature: 0.7,
    maxContextRounds: 10,
    defaultReplyType: 'text',
    debugContext: false,
    fileReplyEnabled: false,
    systemPrompt: '你是一个友好、有帮助的 AI 助手。请用中文回复。',
  },
  school: {
    enabledCommands: true,
    enabledAI: true,
  },
}

export type ConfigChangeListener = (config: PlatformConfig, changedKeys: string[]) => void

class ConfigManager {
  private config: PlatformConfig
  private listeners: ConfigChangeListener[] = []
  private watcher: import('chokidar').FSWatcher | null = null

  constructor() {
    // 初始化数据库（如果需要，会自动从 JSON 迁移）
    this.initDatabase()
    this.config = this.loadConfig()
    this.startWatcher()

    // 延迟启动定时任务调度器（避免循环依赖）
    this.initScheduler()
  }

  private async initDatabase(): Promise<void> {
    try {
      await initializeDatabase()
    } catch (err) {
      console.error('[Config] 初始化数据库失败:', err)
    }
  }

  private async initScheduler(): Promise<void> {
    try {
      // 等待一小段时间确保其他模块初始化完成
      await new Promise(resolve => setTimeout(resolve, 500))
      const { getCronEngine } = await import('@/lib/cron/engine')
      const engine = getCronEngine()
      engine.start()
      console.log('[Config] 定时任务引擎已启动')
    } catch (err) {
      // 动态导入 logger，避免与 src/lib/logger.ts 形成循环依赖
      const { logger } = await import('@/lib/logger')
      logger.logSystem('定时任务引擎启动失败', {
        error: err instanceof Error ? err.message : String(err),
      })
      console.error('[Config] 启动定时任务引擎失败:', err)
    }
  }

  private loadTemplate(): PlatformConfig {
    try {
      if (existsSync(TEMPLATE_PATH)) {
        const raw = readFileSync(TEMPLATE_PATH, 'utf-8')
        return { ...DEFAULT_CONFIG, ...JSON.parse(raw) as Partial<PlatformConfig> }
      }
    } catch { /* ignore */ }
    return { ...DEFAULT_CONFIG }
  }

  private loadConfig(): PlatformConfig {
    try {
      if (!existsSync(CONFIG_PATH)) {
        const dir = join(process.cwd(), 'data')
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
        // 从模板复制，模板不存在则用代码默认值
        if (existsSync(TEMPLATE_PATH)) {
          copyFileSync(TEMPLATE_PATH, CONFIG_PATH)
        } else {
          writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf-8')
        }
        return this.loadTemplate()
      }
      const raw = readFileSync(CONFIG_PATH, 'utf-8')
      const parsed = JSON.parse(raw) as Partial<PlatformConfig>
      // Migrate voiceReply.allowUserOverride → commands.allowUserOverride
      if (parsed.voiceReply?.allowUserOverride !== undefined && !parsed.commands) {
        parsed.commands = {
          ...DEFAULT_CONFIG.commands,
          allowUserOverride: parsed.voiceReply.allowUserOverride,
        }
      }
      return {
        channel: {
          active: parsed.channel?.active === 'napcat' ? 'napcat' : 'qqbot',
          switcherEnabled: parsed.channel?.switcherEnabled === true,
        },
        qqbot: { ...DEFAULT_CONFIG.qqbot, ...parsed.qqbot },
        ws: { ...DEFAULT_CONFIG.ws, ...parsed.ws },
        tts: { ...DEFAULT_CONFIG.tts, ...parsed.tts },
        voiceReply: { ...DEFAULT_CONFIG.voiceReply, ...parsed.voiceReply },
        friendRequest: { ...DEFAULT_CONFIG.friendRequest, ...parsed.friendRequest },
        auth: { ...DEFAULT_CONFIG.auth, ...parsed.auth },
        log: { ...DEFAULT_CONFIG.log, ...parsed.log },
        commands: {
          ...DEFAULT_CONFIG.commands,
          ...parsed.commands,
          definitions: mergeDefinitions(
            DEFAULT_CONFIG.commands.definitions,
            parsed.commands?.definitions,
          ),
        },
        ai: { ...DEFAULT_CONFIG.ai, ...parsed.ai },
        school: {
          enabledCommands: parsed.school?.enabledCommands ?? DEFAULT_CONFIG.school!.enabledCommands,
          enabledAI: parsed.school?.enabledAI ?? DEFAULT_CONFIG.school!.enabledAI,
        },
      }
    } catch {
      return this.loadTemplate()
    }
  }

  private async startWatcher(): Promise<void> {
    try {
      const chokidar = await import('chokidar')
      this.watcher = chokidar.watch(CONFIG_PATH, { ignoreInitial: true })
      this.watcher.on('change', () => {
        const newConfig = this.loadConfig()
        const changedKeys = this.diffConfigs(this.config, newConfig)
        if (changedKeys.length > 0) {
          this.config = newConfig
          for (const listener of this.listeners) {
            listener(newConfig, changedKeys)
          }
        }
      })
    } catch {
      // chokidar not available, hot-reload disabled
    }
  }

  private diffConfigs(old: PlatformConfig, curr: PlatformConfig): string[] {
    const keys: string[] = []
    if (old.channel?.active !== curr.channel?.active) keys.push('channel.active')
    if (old.channel?.switcherEnabled !== curr.channel?.switcherEnabled) keys.push('channel.switcherEnabled')
    if (old.qqbot?.appId !== curr.qqbot?.appId) keys.push('qqbot.appId')
    if (old.qqbot?.clientSecret !== curr.qqbot?.clientSecret) keys.push('qqbot.clientSecret')
    if (old.ws.url !== curr.ws.url) keys.push('ws.url')
    if (old.ws.token !== curr.ws.token) keys.push('ws.token')
    if (old.ws.reconnect !== curr.ws.reconnect) keys.push('ws.reconnect')
    if (old.tts?.apiKey !== curr.tts?.apiKey) keys.push('tts.apiKey')
    if (old.tts?.enabled !== curr.tts?.enabled) keys.push('tts.enabled')
    if (old.voiceReply?.mode !== curr.voiceReply?.mode) keys.push('voiceReply.mode')
    if (old.voiceReply?.allowUserOverride !== curr.voiceReply?.allowUserOverride) keys.push('voiceReply.allowUserOverride')
    if (old.friendRequest?.mode !== curr.friendRequest?.mode) keys.push('friendRequest.mode')
    if (old.friendRequest?.welcomeMessage !== curr.friendRequest?.welcomeMessage) keys.push('friendRequest.welcomeMessage')
    if (old.auth.token !== curr.auth.token) keys.push('auth.token')
    if (old.log.maxEntries !== curr.log.maxEntries) keys.push('log.maxEntries')
    if (old.log.persistToFile !== curr.log.persistToFile) keys.push('log.persistToFile')
    if (old.commands?.enabled !== curr.commands?.enabled) keys.push('commands.enabled')
    if (old.commands?.allowUserOverride !== curr.commands?.allowUserOverride) keys.push('commands.allowUserOverride')
    if (old.ai?.enabled !== curr.ai?.enabled) keys.push('ai.enabled')
    if (old.ai?.apiKey !== curr.ai?.apiKey) keys.push('ai.apiKey')
    if (old.ai?.debugContext !== curr.ai?.debugContext) keys.push('ai.debugContext')
    if (old.ai?.systemPrompt !== curr.ai?.systemPrompt) keys.push('ai.systemPrompt')
    if (old.school?.enabledCommands !== curr.school?.enabledCommands) keys.push('school.enabledCommands')
    if (old.school?.enabledAI !== curr.school?.enabledAI) keys.push('school.enabledAI')
    return keys
  }

  getConfig(): PlatformConfig {
    return { ...this.config }
  }

  updateConfig(partial: Partial<PlatformConfig>): void {
    const previous = this.config
    const next: PlatformConfig = {
      channel: {
        ...this.config.channel,
        ...partial.channel,
      },
      qqbot: { ...this.config.qqbot, ...partial.qqbot },
      ws: { ...this.config.ws, ...partial.ws },
      tts: { ...this.config.tts, ...partial.tts },
      voiceReply: { ...this.config.voiceReply, ...partial.voiceReply },
      friendRequest: { ...this.config.friendRequest, ...partial.friendRequest },
      auth: { ...this.config.auth, ...partial.auth },
      log: { ...this.config.log, ...partial.log },
      commands: { ...this.config.commands, ...partial.commands },
      ai: { ...this.config.ai, ...partial.ai },
      school: {
        enabledCommands: partial.school?.enabledCommands ?? this.config.school?.enabledCommands ?? true,
        enabledAI: partial.school?.enabledAI ?? this.config.school?.enabledAI ?? true,
      },
    }
    this.config = next
    const changedKeys = this.diffConfigs(previous, next)
    writeFileSync(CONFIG_PATH, JSON.stringify(this.config, null, 2), 'utf-8')
    if (changedKeys.length > 0) {
      for (const listener of this.listeners) {
        listener(next, changedKeys)
      }
    }
  }

  onUpdate(listener: ConfigChangeListener): () => void {
    this.listeners.push(listener)
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener)
    }
  }

  getMaskedConfig(): PlatformConfig {
    // qqbot.clientSecret 不在 GET /api/config 中明文返回；前端提交掩码时由 POST 路由保留原值
    const clientSecret = this.config.qqbot?.clientSecret
    return {
      ...this.config,
      qqbot: {
        ...this.config.qqbot,
        clientSecret: typeof clientSecret === 'string' && clientSecret.trim() ? MASKED_SECRET : '',
      },
    }
  }

  resetConfig(): PlatformConfig {
    // 从模板恢复默认配置
    const template = this.loadTemplate()
    const previous = this.config
    writeFileSync(CONFIG_PATH, JSON.stringify(template, null, 2), 'utf-8')
    this.config = template
    const changedKeys = this.diffConfigs(previous, template)
    if (changedKeys.length > 0) {
      for (const listener of this.listeners) {
        listener(template, changedKeys)
      }
    }
    return { ...this.config }
  }

  validateToken(token: string): boolean {
    return token === this.config.auth.token
  }

  destroy(): void {
    this.watcher?.close()
  }
}

// Singleton — survives Next.js hot-reload in development
const globalForConfig = globalThis as unknown as { __configManager?: ConfigManager }

export function getConfigManager(): ConfigManager {
  if (!globalForConfig.__configManager) {
    globalForConfig.__configManager = new ConfigManager()
  }
  return globalForConfig.__configManager
}

export const configManager = getConfigManager()
