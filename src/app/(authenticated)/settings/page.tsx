// src/app/(authenticated)/settings/page.tsx
'use client'

import { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Button,
  Checkbox,
  Chip,
  Input,
  Spinner,
  Switch,
  TextArea,
  toast,
} from '@heroui/react'
import {
  Cable,
  Eye,
  EyeOff,
  History,
  KeyRound,
  Logs,
  MessageSquare,
  Radio,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Sparkles,
  Terminal,
  Volume2,
  type LucideIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { PageLoading } from '@/components/loading'
import {
  buildConfigSavePayload,
  DEFAULT_SECRET_VISIBILITY,
  getCredentialInputType,
  getSecretToggleLabel,
  getVisibilityToggleLabel,
  SECRET_FIELD_LABELS,
  toggleCredentialReveal,
  type SecretVisibilityField,
} from '@/lib/ui/config'

interface Config {
  channel?: { active: 'qqbot' | 'napcat'; switcherEnabled: boolean }
  qqbot?: { appId: string; clientSecret: string }
  ws: { url: string; token: string; reconnect: boolean; reconnectInterval: number; maxReconnectInterval: number }
  tts: { enabled: boolean; apiUrl: string; apiKey: string; model: string; voice: string; style: string; format: string }
  voiceReply: { mode: 'off' | 'always' | 'auto'; allowUserOverride: boolean }
  commands?: {
    enabled: boolean
    prefix: string
    allowUserOverride: boolean
    definitions: Array<{
      name: string
      description: string
      usage: string
      enabled: boolean
      handler: string
    }>
  }
  ai?: {
    enabled: boolean
    baseUrl: string
    apiKey: string
    model: string
    maxTokens: number
    temperature: number
    maxContextRounds: number
    defaultReplyType: 'text' | 'voice'
    debugContext: boolean
    fileReplyEnabled: boolean
    systemPrompt: string
  }
  friendRequest: { mode: 'auto' | 'manual'; welcomeMessage: string }
  auth: { token: string }
  log: { maxEntries: number; persistToFile: boolean; logDir: string }
}

interface TestResult {
  status: 'idle' | 'testing' | 'success' | 'partial' | 'error'
  message: string
}

interface ChannelState {
  active: 'qqbot' | 'napcat'
  configured: 'qqbot' | 'napcat'
  switcherEnabled: boolean
  qqbotStatus: string
  qqbotConfigured: boolean
  napcatStatus: string
}

interface Notice {
  text: string
  tone: 'success' | 'warning' | 'danger' | 'accent'
}

const EMPTY_AI = {
  enabled: false,
  baseUrl: '',
  apiKey: '',
  model: '',
  maxTokens: 2048,
  temperature: 0.7,
  maxContextRounds: 10,
  defaultReplyType: 'text' as 'text' | 'voice',
  debugContext: false,
  fileReplyEnabled: false,
  systemPrompt: '',
}

const EMPTY_TTS = {
  enabled: false,
  apiUrl: '',
  apiKey: '',
  model: '',
  voice: '',
  style: '',
  format: 'wav',
}

const EMPTY_COMMANDS = {
  enabled: true,
  prefix: '/',
  allowUserOverride: false,
  definitions: [] as NonNullable<Config['commands']>['definitions'],
}

const TEST_ALERT_STATUS: Record<TestResult['status'], 'success' | 'warning' | 'danger' | 'accent'> = {
  idle: 'accent',
  testing: 'accent',
  success: 'success',
  partial: 'warning',
  error: 'danger',
}

function SectionCard({
  icon: Icon,
  title,
  description,
  tone,
  children,
}: {
  icon: LucideIcon
  title: string
  description?: string
  tone: string
  children: React.ReactNode
}) {
  return (
    <section className="rounded-[1.75rem] border border-border/60 bg-surface p-5 shadow-surface sm:p-6">
      <div className="mb-5 flex items-start gap-3">
        <span className={cn('inline-flex size-10 shrink-0 items-center justify-center rounded-2xl', tone)}>
          <Icon className="size-5" />
        </span>
        <div className="min-w-0">
          <h2 className="text-base font-semibold tracking-tight text-foreground">{title}</h2>
          {description && <p className="mt-0.5 text-xs leading-5 text-muted">{description}</p>}
        </div>
      </div>
      <div className="space-y-4">{children}</div>
    </section>
  )
}

function Field({
  label,
  htmlFor,
  hint,
  children,
}: {
  label: React.ReactNode
  htmlFor?: string
  hint?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={htmlFor} className="block text-sm font-medium text-foreground">{label}</label>
      {children}
      {hint && <p className="text-xs leading-5 text-muted">{hint}</p>}
    </div>
  )
}

function SecretHint({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-1.5 text-xs leading-5 text-muted">
      <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-success" />
      <span>{children}</span>
    </p>
  )
}

function SecretInput({
  id,
  label,
  field,
  value,
  onChange,
  placeholder,
  hint,
}: {
  id: string
  label: string
  field?: SecretVisibilityField
  value: string
  onChange: (v: string) => void
  placeholder?: string
  hint?: React.ReactNode
}) {
  // QQBot / AI / TTS 等敏感输入默认隐藏态（type="password"），点击右侧小眼睛切换
  const [revealed, setRevealed] = useState(
    field ? DEFAULT_SECRET_VISIBILITY[field] : false,
  )
  const toggleLabel = field
    ? getSecretToggleLabel(field, revealed)
    : getVisibilityToggleLabel(label, revealed)

  return (
    <div className="space-y-1.5">
      <div className="relative">
        <Input
          id={id}
          type={getCredentialInputType(revealed)}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          className="w-full pr-11 font-mono"
        />
        <button
          type="button"
          aria-label={toggleLabel}
          aria-pressed={revealed}
          title={toggleLabel}
          onClick={() => setRevealed((prev) => toggleCredentialReveal(prev))}
          className="absolute right-2.5 top-1/2 z-10 inline-flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-muted outline-none transition-colors hover:bg-default hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          {revealed ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
        </button>
      </div>
      {hint}
    </div>
  )
}

function OptionPills<T extends string>({
  value,
  options,
  onChange,
  disabled = false,
}: {
  value: T
  options: { value: T; label: string; description?: string; disabled?: boolean }[]
  onChange: (value: T) => void
  disabled?: boolean
}) {
  return (
    <div className={cn('flex flex-wrap gap-2', disabled && 'pointer-events-none opacity-45')}>
      {options.map((option) => {
        const isActive = value === option.value
        const isDisabled = disabled || option.disabled
        return (
          <button
            key={option.value}
            type="button"
            disabled={isDisabled}
            aria-pressed={isActive}
            title={option.disabled ? '需要接入大语言模型后可用' : undefined}
            onClick={() => onChange(option.value)}
            className={cn(
              'rounded-2xl border px-4 py-2.5 text-left transition-colors',
              isActive
                ? 'border-accent bg-accent-soft text-accent-soft-foreground'
                : 'border-border/70 bg-surface text-foreground hover:border-accent/40 hover:bg-default/40',
              isDisabled && 'cursor-not-allowed opacity-50',
            )}
          >
            <span className="block text-sm font-medium">{option.label}</span>
            {option.description && <span className="mt-0.5 block text-xs text-muted">{option.description}</span>}
          </button>
        )
      })}
    </div>
  )
}

export default function SettingsPage() {
  const [config, setConfig] = useState<Config | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [testResult, setTestResult] = useState<TestResult>({ status: 'idle', message: '' })
  const [channelState, setChannelState] = useState<ChannelState | null>(null)
  const [switching, setSwitching] = useState(false)

  const loadChannel = useCallback(async () => {
    try {
      const res = await fetch('/api/channel')
      const data = await res.json()
      if (data.success) setChannelState(data.data as ChannelState)
    } catch { /* ignore */ }
  }, [])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await fetch('/api/config')
        const data = await res.json()
        if (!cancelled && data.data) setConfig(data.data as Config)
      } catch {
        if (!cancelled) setNotice({ text: '加载配置失败，请刷新重试', tone: 'danger' })
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    void loadChannel()
    return () => { cancelled = true }
  }, [loadChannel])

  const updateAi = (patch: Partial<NonNullable<Config['ai']>>) => {
    setConfig((prev) => (prev ? { ...prev, ai: { ...EMPTY_AI, ...(prev.ai ?? {}), ...patch } } : prev))
  }

  const updateTts = (patch: Partial<Config['tts']>) => {
    setConfig((prev) => (prev ? { ...prev, tts: { ...EMPTY_TTS, ...(prev.tts ?? {}), ...patch } } : prev))
  }

  const updateCommands = (patch: Partial<NonNullable<Config['commands']>>) => {
    setConfig((prev) => (prev ? { ...prev, commands: { ...EMPTY_COMMANDS, ...(prev.commands ?? {}), ...patch } } : prev))
  }

  const handleSwitchChannel = async (channel: 'qqbot' | 'napcat') => {
    if (!config) return
    if (channel === 'napcat') {
      if (!window.confirm('NapCat 属于非合规接入通道，存在账号风控风险。确定切换到 NapCat 吗？')) return
    }
    setSwitching(true)
    setNotice(null)
    try {
      const res = await fetch('/api/channel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel }),
      })
      const data = await res.json()
      if (data.success) {
        setConfig({
          ...config,
          channel: { active: channel, switcherEnabled: config.channel?.switcherEnabled ?? false },
        })
        setChannelState(data.data as ChannelState)
        const text = `已切换到 ${channel === 'qqbot' ? 'QQ 官方机器人' : 'NapCat'} 通道`
        setNotice({ text, tone: 'success' })
        toast.success(text)
      } else {
        const text = `切换失败: ${data.message}`
        setNotice({ text, tone: 'danger' })
        toast.danger('通道切换失败', { description: data.message })
      }
    } catch {
      const text = '切换失败: 请求异常'
      setNotice({ text, tone: 'danger' })
      toast.danger(text)
    } finally {
      setSwitching(false)
    }
  }

  const handleSave = async () => {
    if (!config) return
    setSaving(true)
    setNotice(null)
    try {
      const payload = buildConfigSavePayload(config)
      const res = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await res.json()
      if (data.success) {
        const text = data.message || '保存成功，热重载已触发'
        setNotice({ text, tone: 'success' })
        toast.success('配置已保存', { description: text })
        await loadChannel()
      } else {
        const text = `保存失败: ${data.message}`
        setNotice({ text, tone: 'danger' })
        toast.danger('保存失败', { description: data.message || '请检查配置后重试' })
      }
    } catch {
      const text = '保存失败: 请求异常'
      setNotice({ text, tone: 'danger' })
      toast.danger(text)
    } finally {
      setSaving(false)
    }
  }

  const handleReset = async () => {
    if (!window.confirm('确定要恢复默认配置吗？当前所有配置将被覆盖。')) return
    setSaving(true)
    setNotice(null)
    try {
      const res = await fetch('/api/config/reset', { method: 'POST' })
      const data = await res.json()
      if (data.success && data.data) {
        setConfig(data.data as Config)
        setNotice({ text: '已恢复默认配置', tone: 'success' })
        toast.success('已恢复默认配置')
        await loadChannel()
      } else {
        const text = `恢复失败: ${data.message}`
        setNotice({ text, tone: 'danger' })
        toast.danger(text)
      }
    } catch {
      setNotice({ text: '恢复失败: 请求异常', tone: 'danger' })
      toast.danger('恢复失败: 请求异常')
    } finally {
      setSaving(false)
    }
  }

  const handleRestart = async () => {
    if (!window.confirm('确定要重启服务吗？页面会短暂断开后自动恢复。')) return
    setNotice({ text: '服务正在重启，请稍候...', tone: 'accent' })
    toast.info('服务正在重启', { description: '页面会短暂断开后自动恢复' })
    try {
      await fetch('/api/system/restart', { method: 'POST' })
    } catch {
      // 服务已断开，正常
    }
    // 轮询等待服务恢复
    setTimeout(() => {
      const check = setInterval(async () => {
        try {
          const res = await fetch('/api/config')
          if (res.ok) {
            clearInterval(check)
            window.location.reload()
          }
        } catch { /* 服务还没起来 */ }
      }, 2000)
    }, 3000)
  }

  const handleTestConnection = async () => {
    if (!config) return
    if (!config.ws.url) {
      setTestResult({ status: 'error', message: '请先填写 WS 地址' })
      return
    }
    setTestResult({ status: 'testing', message: '测试中...' })

    // Step 1: Test WS connection
    let testUrl = config.ws.url
    if (config.ws.token) {
      const sep = testUrl.includes('?') ? '&' : '?'
      testUrl = `${testUrl}${sep}access_token=${encodeURIComponent(config.ws.token)}`
    }

    try {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(testUrl)
        const timeout = setTimeout(() => { ws.close(); reject(new Error('超时')) }, 5000)
        ws.onopen = () => { clearTimeout(timeout); ws.close(); resolve() }
        ws.onerror = () => { clearTimeout(timeout); reject(new Error('连接失败')) }
      })
    } catch (err) {
      setTestResult({ status: 'error', message: `WS 连接失败: ${(err as Error).message}` })
      return
    }

    // Step 2: Test API via WS proxy
    try {
      const res = await fetch('/api/ws', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'get_login_info' }),
      })
      const data = await res.json()

      if (data.status === 'ok' && data.data?.user_id) {
        setTestResult({
          status: 'success',
          message: `连接正常 — ${data.data.nickname} (${data.data.user_id})`,
        })
      } else {
        setTestResult({
          status: 'partial',
          message: `WS 已连接，但无法获取数据: ${data.message || '未知错误'}`,
        })
      }
    } catch (err) {
      setTestResult({
        status: 'partial',
        message: `WS 已连接，但 API 请求失败: ${(err as Error).message}`,
      })
    }
  }

  if (loading || !config) {
    return <PageLoading text={loading ? '加载配置中...' : '暂无可编辑配置'} />
  }

  const switcherEnabled = config.channel?.switcherEnabled === true
  const activeChannel: 'qqbot' | 'napcat' = channelState?.active
    ?? (switcherEnabled && config.channel?.active === 'napcat' ? 'napcat' : 'qqbot')
  const ai = config.ai ?? EMPTY_AI
  const tts = config.tts ?? EMPTY_TTS
  const commands = config.commands ?? EMPTY_COMMANDS
  const commandDefinitions = commands.definitions ?? []

  return (
    <div className="space-y-5 animate-fade-in">
      {/* 页头 */}
      <div>
        <p className="text-xs font-medium uppercase tracking-[0.18em] text-muted">Workspace</p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-foreground">系统设置</h1>
        <p className="mt-1 text-sm text-muted">
          通道凭证、AI 聊天、语音回复、命令与日志策略 · 保存后由既有后端触发热重载
        </p>
      </div>

      {notice && (
        <Alert status={notice.tone} className="animate-fade-in">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{notice.text}</Alert.Title>
          </Alert.Content>
        </Alert>
      )}

      {/* 消息通道 / QQ 官方机器人配置（置顶第一屏） */}
      <SectionCard
        icon={Radio}
        title="消息通道"
        description="QQ 官方机器人配置与通道状态；switcherEnabled 只允许在配置文件中修改"
        tone="bg-accent-soft text-accent-soft-foreground"
      >
        <div className="grid gap-4 md:grid-cols-2">
          <Field label={SECRET_FIELD_LABELS.qqbotAppId} htmlFor="cfg-qqbot-appid">
            <SecretInput
              id="cfg-qqbot-appid"
              field="qqbotAppId"
              label={SECRET_FIELD_LABELS.qqbotAppId}
              value={config.qqbot?.appId ?? ''}
              onChange={(v) => setConfig({
                ...config,
                qqbot: { appId: v, clientSecret: config.qqbot?.clientSecret ?? '' },
              })}
              placeholder="AppID"
            />
          </Field>

          <Field label={SECRET_FIELD_LABELS.qqbotClientSecret} htmlFor="cfg-qqbot-secret">
            <SecretInput
              id="cfg-qqbot-secret"
              field="qqbotClientSecret"
              label={SECRET_FIELD_LABELS.qqbotClientSecret}
              value={config.qqbot?.clientSecret ?? ''}
              onChange={(v) => setConfig({
                ...config,
                qqbot: { appId: config.qqbot?.appId ?? '', clientSecret: v },
              })}
              placeholder="ClientSecret"
            />
          </Field>
        </div>

        <SecretHint>AppID 与 ClientSecret 默认隐藏显示，点击右侧眼睛图标可查看或核对真实配置。</SecretHint>

        <div className="space-y-3 border-t border-border/50 pt-4">
          <div className="flex flex-wrap items-center gap-2.5">
            <Chip
              color={activeChannel === 'qqbot' ? 'success' : 'warning'}
              size="md"
              variant="soft"
            >
              {activeChannel === 'qqbot' ? 'QQ 官方机器人' : 'NapCat（高风险）'}
            </Chip>
            {channelState && (
              <span className="text-xs text-muted">
                {activeChannel === 'qqbot'
                  ? `连接状态：${channelState.qqbotStatus}${channelState.qqbotConfigured ? '' : '（未配置 AppID/ClientSecret）'}`
                  : `连接状态：${channelState.napcatStatus}`}
              </span>
            )}
          </div>

          {switcherEnabled ? (
            <div className="space-y-2.5">
              <div className="flex flex-wrap gap-2.5">
                <Button
                  variant={activeChannel === 'qqbot' ? 'primary' : 'secondary'}
                  onPress={() => { void handleSwitchChannel('qqbot') }}
                  isDisabled={switching || activeChannel === 'qqbot'}
                >
                  QQ 官方机器人
                </Button>
                <Button
                  variant={activeChannel === 'napcat' ? 'danger' : 'danger-soft'}
                  onPress={() => { void handleSwitchChannel('napcat') }}
                  isDisabled={switching || activeChannel === 'napcat'}
                >
                  NapCat（高风险）
                </Button>
              </div>
              <Alert status="warning">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Description>
                    NapCat 属于非合规接入通道，存在账号风控风险，仅作为临时备选路线。
                  </Alert.Description>
                </Alert.Content>
              </Alert>
            </div>
          ) : (
            <div className="flex items-start gap-2 rounded-2xl border border-border/60 bg-default/40 px-4 py-3 text-xs leading-5 text-muted">
              <ShieldCheck className="mt-0.5 size-4 shrink-0 text-success" />
              <span>
                通道切换未启用（如需切换，请在配置文件中将 <code className="font-mono">channel.switcherEnabled</code> 设为 true）。
                当前固定使用 QQ 官方机器人单聊模式，旧 NapCat WebSocket 区域已折叠隐藏。
              </span>
            </div>
          )}
        </div>
      </SectionCard>

      {/* WS（旧 NapCat，仅在开启切换器时展示） */}
      {switcherEnabled && (
        <SectionCard
          icon={Cable}
          title="WebSocket 连接（旧 NapCat 通道）"
          description="仅 NapCat 兼容通道使用；开启通道切换器后展示"
          tone="bg-warning-soft text-warning-soft-foreground"
        >
          <Field label="WS 地址" htmlFor="cfg-ws-url">
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                id="cfg-ws-url"
                type="text"
                value={config.ws.url}
                onChange={(e) => setConfig({ ...config, ws: { ...config.ws, url: e.target.value } })}
                placeholder="ws://127.0.0.1:3001"
                className="w-full flex-1 font-mono"
              />
              <Button
                variant="secondary"
                onPress={() => { void handleTestConnection() }}
                isDisabled={testResult.status === 'testing'}
                className="shrink-0"
              >
                {testResult.status === 'testing' ? <Spinner size="sm" color="current" /> : <RefreshCw className="size-4" />}
                {testResult.status === 'testing' ? '测试中...' : '测试连接'}
              </Button>
            </div>
          </Field>

          {testResult.status !== 'idle' && (
            <Alert status={TEST_ALERT_STATUS[testResult.status]} className="animate-fade-in">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Title>{testResult.message}</Alert.Title>
              </Alert.Content>
            </Alert>
          )}

          <Field label="WS Token" htmlFor="cfg-ws-token">
            <SecretInput
              id="cfg-ws-token"
              label="WS Token"
              value={config.ws.token}
              onChange={(v) => setConfig({ ...config, ws: { ...config.ws, token: v } })}
              placeholder="access_token"
              hint={
                <p className="text-xs text-muted">
                  Token 默认隐藏显示，点击右侧眼睛图标可查看；如需更换请直接输入新 Token。
                </p>
              }
            />
          </Field>

          <Switch
            isSelected={config.ws.reconnect}
            onChange={(isSelected) => setConfig({ ...config, ws: { ...config.ws, reconnect: isSelected } })}
          >
            <Switch.Content>
              <Switch.Control>
                <Switch.Thumb />
              </Switch.Control>
              <span className="text-sm font-medium text-foreground">自动重连</span>
            </Switch.Content>
          </Switch>

          <div className="grid gap-4 md:grid-cols-2">
            <Field label="重连间隔 (ms)" htmlFor="cfg-ws-interval">
              <Input
                id="cfg-ws-interval"
                type="number"
                value={String(config.ws.reconnectInterval)}
                onChange={(e) => setConfig({ ...config, ws: { ...config.ws, reconnectInterval: parseInt(e.target.value) || 5000 } })}
                className="w-full"
              />
            </Field>
            <Field label="最大重连间隔 (ms)" htmlFor="cfg-ws-max-interval">
              <Input
                id="cfg-ws-max-interval"
                type="number"
                value={String(config.ws.maxReconnectInterval)}
                onChange={(e) => setConfig({ ...config, ws: { ...config.ws, maxReconnectInterval: parseInt(e.target.value) || 30000 } })}
                className="w-full"
              />
            </Field>
          </div>
        </SectionCard>
      )}

      {/* AI 聊天 */}
      <SectionCard
        icon={Sparkles}
        title="AI 聊天"
        description="接入大语言模型，实现智能对话回复"
        tone="bg-accent-soft text-accent-soft-foreground"
      >
        <Switch
          isSelected={ai.enabled}
          onChange={(isSelected) => updateAi({ enabled: isSelected })}
        >
          <Switch.Content>
            <Switch.Control>
              <Switch.Thumb />
            </Switch.Control>
            <div>
              <span className="text-sm font-medium text-foreground">启用 AI 回复</span>
              <p className="text-xs text-muted">开启后私聊消息将由 AI 处理回复</p>
            </div>
          </Switch.Content>
        </Switch>

        <Field
          label="系统提示词"
          htmlFor="cfg-ai-system-prompt"
          hint="定义 AI 的角色和行为规则，所有用户共享此提示词。语音模式会自动追加简洁回复规则。"
        >
          <TextArea
            id="cfg-ai-system-prompt"
            value={ai.systemPrompt ?? ''}
            onChange={(e) => updateAi({ systemPrompt: e.target.value })}
            placeholder="你是一个友好、有帮助的 AI 助手。请用中文回复。"
            rows={4}
            className="w-full"
          />
        </Field>

        <Field label="API 地址" htmlFor="cfg-ai-base-url">
          <Input
            id="cfg-ai-base-url"
            type="text"
            value={ai.baseUrl ?? ''}
            onChange={(e) => updateAi({ baseUrl: e.target.value })}
            placeholder="https://api.openai.com/v1"
            className="w-full font-mono"
          />
        </Field>

        <Field label={SECRET_FIELD_LABELS.aiApiKey} htmlFor="cfg-ai-api-key">
          <SecretInput
            id="cfg-ai-api-key"
            field="aiApiKey"
            label={SECRET_FIELD_LABELS.aiApiKey}
            value={ai.apiKey ?? ''}
            onChange={(v) => updateAi({ apiKey: v })}
            placeholder="sk-..."
            hint={<SecretHint>AI API Key 默认隐藏显示，点击右侧眼睛图标可查看或核对真实配置。</SecretHint>}
          />
        </Field>

        <div className="grid gap-4 md:grid-cols-2">
          <Field label="模型名称" htmlFor="cfg-ai-model">
            <Input
              id="cfg-ai-model"
              type="text"
              value={ai.model ?? ''}
              onChange={(e) => updateAi({ model: e.target.value })}
              placeholder="gpt-4o"
              className="w-full"
            />
          </Field>
          <Field label="最大 Token 数" htmlFor="cfg-ai-max-tokens">
            <Input
              id="cfg-ai-max-tokens"
              type="number"
              value={String(ai.maxTokens ?? 2048)}
              onChange={(e) => updateAi({ maxTokens: parseInt(e.target.value) || 2048 })}
              className="w-full"
            />
          </Field>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Temperature" htmlFor="cfg-ai-temperature">
            <Input
              id="cfg-ai-temperature"
              type="number"
              step="0.1"
              min={0}
              max={2}
              value={String(ai.temperature ?? 0.7)}
              onChange={(e) => {
                const parsed = Number.parseFloat(e.target.value)
                updateAi({ temperature: Number.isFinite(parsed) ? parsed : 0.7 })
              }}
              className="w-full"
            />
          </Field>
          <Field label="上下文轮数" htmlFor="cfg-ai-context-rounds">
            <Input
              id="cfg-ai-context-rounds"
              type="number"
              min={1}
              max={50}
              value={String(ai.maxContextRounds ?? 10)}
              onChange={(e) => updateAi({ maxContextRounds: parseInt(e.target.value) || 10 })}
              className="w-full"
            />
          </Field>
        </div>

        <Field label="默认回复方式">
          <OptionPills
            value={ai.defaultReplyType ?? 'text'}
            onChange={(value) => updateAi({ defaultReplyType: value })}
            options={[
              { value: 'text', label: '文本' },
              { value: 'voice', label: '语音' },
            ]}
          />
        </Field>

        <div className="grid gap-3 sm:grid-cols-2">
          <Switch
            isSelected={ai.debugContext}
            onChange={(isSelected) => updateAi({ debugContext: isSelected })}
          >
            <Switch.Content>
              <Switch.Control>
                <Switch.Thumb />
              </Switch.Control>
              <span className="text-sm text-foreground">记录模型上下文（调试模式）</span>
            </Switch.Content>
          </Switch>
          <Switch
            isSelected={ai.fileReplyEnabled}
            onChange={(isSelected) => updateAi({ fileReplyEnabled: isSelected })}
          >
            <Switch.Content>
              <Switch.Control>
                <Switch.Thumb />
              </Switch.Control>
              <span className="text-sm text-foreground">收到文件时触发 AI 回复</span>
            </Switch.Content>
          </Switch>
        </div>
      </SectionCard>

      <div className="grid items-start gap-5 xl:grid-cols-2">
        {/* 语音回复 */}
        <SectionCard
          icon={Volume2}
          title="语音回复与 TTS"
          description="回复模式与 TTS 语音合成模型配置"
          tone="bg-success-soft text-success-soft-foreground"
        >
          <Switch
            isSelected={config.voiceReply?.allowUserOverride || false}
            onChange={(isSelected) => setConfig({
              ...config,
              voiceReply: { ...config.voiceReply, allowUserOverride: isSelected },
            })}
          >
            <Switch.Content>
              <Switch.Control>
                <Switch.Thumb />
              </Switch.Control>
              <div>
                <span className="text-sm font-medium text-foreground">允许用户自定义</span>
                <p className="text-xs text-muted">用户可通过 /response-type 命令自行设置回复模式</p>
              </div>
            </Switch.Content>
          </Switch>

          <OptionPills
            disabled={config.voiceReply?.allowUserOverride}
            value={config.voiceReply?.mode ?? 'off'}
            onChange={(mode) => setConfig({ ...config, voiceReply: { ...config.voiceReply, mode } })}
            options={[
              { value: 'off', label: '关闭', description: '文本回复' },
              { value: 'always', label: '始终语音回复', description: '消息转语音' },
              { value: 'auto', label: '自动', description: 'AI 判断', disabled: true },
            ]}
          />

          {config.voiceReply?.allowUserOverride && (
            <p className="text-xs text-warning">用户自定义已开启，全局回复模式设置已禁用</p>
          )}

          <div className="space-y-4 border-t border-border/50 pt-4">
            <Switch
              isSelected={tts.enabled}
              onChange={(isSelected) => updateTts({ enabled: isSelected })}
            >
              <Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
                <div>
                  <span className="text-sm font-medium text-foreground">启用 TTS 语音合成</span>
                  <p className="text-xs text-muted">开启后语音回复将调用当前 TTS 模型配置</p>
                </div>
              </Switch.Content>
            </Switch>

            <div className="grid gap-4 md:grid-cols-2">
              <Field label="TTS API 地址" htmlFor="cfg-tts-api-url">
                <Input
                  id="cfg-tts-api-url"
                  type="text"
                  value={tts.apiUrl ?? ''}
                  onChange={(e) => updateTts({ apiUrl: e.target.value })}
                  placeholder="https://api.example.com/v1/chat/completions"
                  className="w-full font-mono"
                />
              </Field>
              <Field label={SECRET_FIELD_LABELS.ttsApiKey} htmlFor="cfg-tts-api-key">
                <SecretInput
                  id="cfg-tts-api-key"
                  field="ttsApiKey"
                  label={SECRET_FIELD_LABELS.ttsApiKey}
                  value={tts.apiKey ?? ''}
                  onChange={(v) => updateTts({ apiKey: v })}
                  placeholder="TTS API Key"
                  hint={<SecretHint>TTS API Key 默认隐藏显示，点击右侧眼睛图标可查看或核对真实配置。</SecretHint>}
                />
              </Field>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <Field label="TTS 模型" htmlFor="cfg-tts-model">
                <Input
                  id="cfg-tts-model"
                  type="text"
                  value={tts.model ?? ''}
                  onChange={(e) => updateTts({ model: e.target.value })}
                  placeholder="模型 ID"
                  className="w-full"
                />
              </Field>
              <Field label="TTS 音色" htmlFor="cfg-tts-voice">
                <Input
                  id="cfg-tts-voice"
                  type="text"
                  value={tts.voice ?? ''}
                  onChange={(e) => updateTts({ voice: e.target.value })}
                  placeholder="音色名称"
                  className="w-full"
                />
              </Field>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <Field label="TTS 风格" htmlFor="cfg-tts-style">
                <Input
                  id="cfg-tts-style"
                  type="text"
                  value={tts.style ?? ''}
                  onChange={(e) => updateTts({ style: e.target.value })}
                  placeholder="风格标签"
                  className="w-full"
                />
              </Field>
              <Field label="TTS 音频格式" htmlFor="cfg-tts-format" hint="支持 wav 或 mp3">
                <Input
                  id="cfg-tts-format"
                  type="text"
                  value={tts.format ?? ''}
                  onChange={(e) => updateTts({ format: e.target.value })}
                  placeholder="wav"
                  className="w-full font-mono"
                />
              </Field>
            </div>
          </div>
        </SectionCard>

        {/* 好友请求 */}
        <SectionCard
          icon={MessageSquare}
          title="好友请求"
          description="收到好友申请时的处理方式"
          tone="bg-warning-soft text-warning-soft-foreground"
        >
          <OptionPills
            value={config.friendRequest?.mode ?? 'auto'}
            onChange={(mode) => setConfig({ ...config, friendRequest: { ...config.friendRequest, mode } })}
            options={[
              { value: 'auto', label: '自动同意', description: '直接添加为好友' },
              { value: 'manual', label: '手动同意', description: '在好友请求中处理' },
            ]}
          />

          <Field
            label="欢迎消息"
            htmlFor="cfg-friend-welcome"
            hint="添加好友成功后自动发送，不调用 AI，但会记录到对话上下文"
          >
            <TextArea
              id="cfg-friend-welcome"
              value={config.friendRequest?.welcomeMessage || ''}
              onChange={(e) => setConfig({ ...config, friendRequest: { ...config.friendRequest, welcomeMessage: e.target.value } })}
              placeholder="添加好友后自动发送的消息（留空则不发送）"
              rows={3}
              className="w-full"
            />
          </Field>
        </SectionCard>
      </div>

      {/* 命令管理 */}
      <SectionCard
        icon={Terminal}
        title="命令管理"
        description="控制命令系统总开关、用户覆盖权限与各命令启用状态"
        tone="bg-default/70 text-default-foreground"
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Switch
            isSelected={commands.enabled}
            onChange={(isSelected) => updateCommands({ enabled: isSelected })}
          >
            <Switch.Content>
              <Switch.Control>
                <Switch.Thumb />
              </Switch.Control>
              <span className="text-sm text-foreground">启用命令系统</span>
            </Switch.Content>
          </Switch>

          <Switch
            isSelected={commands.allowUserOverride}
            onChange={(isSelected) => updateCommands({ allowUserOverride: isSelected })}
          >
            <Switch.Content>
              <Switch.Control>
                <Switch.Thumb />
              </Switch.Control>
              <span className="text-sm text-foreground">允许用户自定义回复模式</span>
            </Switch.Content>
          </Switch>
        </div>

        {commandDefinitions.length > 0 ? (
          <div className="space-y-2">
            <p className="text-xs font-medium text-muted">命令列表：</p>
            <div className="grid gap-2 sm:grid-cols-2">
              {commandDefinitions.map((def, i) => (
                <div key={def.name} className="soft-panel rounded-2xl px-3.5 py-2.5">
                  <Checkbox
                    isSelected={def.enabled}
                    onChange={(checked) => {
                      const defs = [...(config.commands?.definitions || [])]
                      defs[i] = { ...defs[i], enabled: checked }
                      updateCommands({ definitions: defs })
                    }}
                  >
                    <Checkbox.Content>
                      <Checkbox.Control>
                        <Checkbox.Indicator />
                      </Checkbox.Control>
                      <span className="font-mono text-xs font-medium text-foreground">/{def.name}</span>
                      <span className="text-xs text-muted">— {def.description}</span>
                    </Checkbox.Content>
                  </Checkbox>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <p className="text-xs text-muted">当前没有可配置的命令定义</p>
        )}
      </SectionCard>

      <div className="grid gap-5 xl:grid-cols-2">
        {/* 平台认证 */}
        <SectionCard
          icon={KeyRound}
          title="平台认证"
          description="管理登录控制台所用的访问 Token"
          tone="bg-accent-soft text-accent-soft-foreground"
        >
          <Field label="登录 Token" htmlFor="cfg-auth-token" hint="修改后需要重新登录">
            <SecretInput
              id="cfg-auth-token"
              label="登录 Token"
              value={config.auth.token}
              onChange={(v) => setConfig({ ...config, auth: { ...config.auth, token: v } })}
              placeholder="登录凭证"
            />
          </Field>
        </SectionCard>

        {/* 日志 */}
        <SectionCard
          icon={Logs}
          title="日志"
          description="控制内存日志上限与文件持久化"
          tone="bg-success-soft text-success-soft-foreground"
        >
          <Field label="最大日志条数" htmlFor="cfg-log-max-entries">
            <Input
              id="cfg-log-max-entries"
              type="number"
              value={String(config.log.maxEntries)}
              onChange={(e) => setConfig({ ...config, log: { ...config.log, maxEntries: parseInt(e.target.value) || 5000 } })}
              className="w-48"
            />
          </Field>

          <Switch
            isSelected={config.log.persistToFile}
            onChange={(isSelected) => setConfig({ ...config, log: { ...config.log, persistToFile: isSelected } })}
          >
            <Switch.Content>
              <Switch.Control>
                <Switch.Thumb />
              </Switch.Control>
              <span className="text-sm text-foreground">持久化到文件</span>
            </Switch.Content>
          </Switch>
        </SectionCard>
      </div>

      {/* 保存 / 重置 / 重启 */}
      <div className="sticky bottom-3 z-20 flex flex-wrap items-center gap-3 rounded-[1.5rem] border border-border/60 bg-surface/90 p-3.5 shadow-overlay backdrop-blur">
        <Button onPress={() => { void handleSave() }} isDisabled={saving}>
          {saving ? <Spinner size="sm" color="current" /> : <Save className="size-4" />}
          {saving ? '保存中...' : '保存配置'}
        </Button>
        <Button variant="danger-soft" onPress={() => { void handleReset() }} isDisabled={saving}>
          <RotateCcw className="size-4" />
          恢复默认配置
        </Button>
        <Button variant="secondary" onPress={() => { void handleRestart() }}>
          <RefreshCw className="size-4" />
          重启服务
        </Button>
        <span className="ml-auto hidden items-center gap-1.5 text-xs text-muted sm:inline-flex">
          <History className="size-3.5" />
          修改仅在点击「保存配置」后生效
        </span>
      </div>
    </div>
  )
}
