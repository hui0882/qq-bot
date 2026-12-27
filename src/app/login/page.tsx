// src/app/login/page.tsx
'use client'

import { Suspense, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { Alert, Button, Card, Input, Spinner } from '@heroui/react'
import { Bot, Lock, ShieldCheck, Sparkles } from 'lucide-react'
import { normalizePostLoginPath } from '@/lib/auth/redirect'

function LoginForm() {
  const [token, setToken] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const searchParams = useSearchParams()
  const from = normalizePostLoginPath(searchParams.get('from'))

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError('')
    setLoading(true)

    try {
      const res = await fetch('/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      })
      const data = await res.json()

      if (data.success) {
        window.location.href = from
      } else {
        setError(data.message || 'Token 错误')
      }
    } catch {
      setError('网络错误')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="w-full max-w-md animate-fade-in">
      <Card className="hero-gradient border-0 p-0">
        <Card.Content className="gap-0 p-6 sm:p-8">
          <div className="mb-7 flex flex-col items-center text-center">
            <div className="icon-gradient mb-4 inline-flex size-16 items-center justify-center rounded-3xl animate-scale-in">
              <Bot className="size-8" />
            </div>
            <h1 className="text-2xl font-semibold tracking-tight text-foreground">NapCat 管理平台</h1>
            <p className="mt-2 text-sm text-muted">QQ 官方机器人 · 个人智能助手工作台</p>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <label htmlFor="login-token" className="text-sm font-medium text-foreground">
                访问 Token
              </label>
              <div className="relative">
                <Lock className="pointer-events-none absolute left-3.5 top-1/2 z-10 size-4 -translate-y-1/2 text-muted" />
                <Input
                  id="login-token"
                  aria-label="访问 Token"
                  type="password"
                  fullWidth
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder="输入 Token..."
                  autoFocus
                  required
                  className="pl-10"
                />
              </div>
            </div>

            {error && (
              <Alert status="danger" className="animate-scale-in">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Title>{error}</Alert.Title>
                </Alert.Content>
              </Alert>
            )}

            <Button type="submit" isDisabled={loading} fullWidth size="lg" className="mt-1">
              {loading ? (
                <>
                  <Spinner size="sm" color="current" />
                  验证中...
                </>
              ) : (
                <>
                  <ShieldCheck className="size-4" />
                  登录控制台
                </>
              )}
            </Button>
          </form>

          <p className="mt-6 flex items-center justify-center gap-1.5 text-xs text-muted">
            <Sparkles className="size-3.5" />
            NapCat Platform · HeroUI v3
          </p>
        </Card.Content>
      </Card>
    </div>
  )
}

export default function LoginPage() {
  return (
    <div className="flex min-h-screen items-center justify-center p-4">
      <Suspense fallback={<Spinner size="lg" color="accent" />}>
        <LoginForm />
      </Suspense>
    </div>
  )
}
