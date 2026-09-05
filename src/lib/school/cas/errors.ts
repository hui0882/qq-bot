// src/lib/school/cas/errors.ts
// 统一错误体系：StageError + stageOf（移植自 docs/script/csust/lib/errors.js，丢弃 CLI 专用 emitX 系列）

export class StageError extends Error {
  /** 阶段标识，如 CAPTCHA_REQUIRED / LOGIN_FAILED / CREDENTIAL_EXPIRED / NETWORK_UNREACHABLE / FETCH_ERROR / USAGE_ERROR */
  stage: string;

  constructor(stage: string, message: string) {
    super(message);
    this.stage = stage;
    this.name = 'StageError';
  }
}

/** 归类任意异常到阶段标识（原生 fetch 超时/DNS 错误 → NETWORK_UNREACHABLE） */
export function stageOf(e: unknown): string {
  if (e instanceof StageError) return e.stage;
  const err = e as { name?: unknown; message?: unknown; cause?: { code?: unknown } } | null | undefined;
  const msg = String((err && err.message) || '');
  if ((err && err.name === 'TimeoutError') || /timeout|aborted/i.test(msg)) return 'NETWORK_UNREACHABLE';
  const code = err && err.cause && err.cause.code;
  if (['ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN'].includes(code as string)) {
    return 'NETWORK_UNREACHABLE';
  }
  return 'UNEXPECTED';
}
