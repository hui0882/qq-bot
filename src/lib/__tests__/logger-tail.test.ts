import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'
import type { LogEntry } from '@/types/napcat'

const { mockGetConfig, mockOnUpdate } = vi.hoisted(() => ({
  mockGetConfig: vi.fn(),
  mockOnUpdate: vi.fn(),
}))

vi.mock('../config', () => ({
  configManager: {
    getConfig: mockGetConfig,
    onUpdate: mockOnUpdate,
  },
}))

type LoggerModule = typeof import('../logger')
type LoggerLike = ReturnType<LoggerModule['getLogger']>

let tempDirs: string[] = []
let loggerModule: LoggerModule

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'napcat-log-tail-'))
  tempDirs.push(dir)
  return dir
}

function makeEntry(index: number, overrides: Partial<LogEntry> = {}): LogEntry {
  return {
    id: `log-${index}`,
    timestamp: 1_700_000_000_000 + index,
    type: 'system',
    data: { message: `中文测试日志-${index}` },
    ...overrides,
  }
}

function writeJsonl(filePath: string, entries: LogEntry[]): void {
  writeFileSync(filePath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8')
}

async function loadLoggerModule(): Promise<LoggerModule> {
  vi.resetModules()
  ;(globalThis as { __logger?: LoggerLike }).__logger = undefined
  loggerModule = await import('../logger')
  return loggerModule
}

describe('readRecentJsonlTail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetConfig.mockReturnValue({
      log: { maxEntries: 100, persistToFile: false, logDir: '/nonexistent-log-dir' },
    })
    mockOnUpdate.mockReturnValue(() => {})
  })

  afterEach(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
    tempDirs = []
  })

  it('小块文件从尾部读取并按最新在前返回全部有效日志', async () => {
    const dir = makeTempDir()
    const file = join(dir, '2026-12-26.jsonl')
    writeJsonl(file, [makeEntry(1), makeEntry(2), makeEntry(3)])
    await loadLoggerModule()

    const result = loggerModule.readRecentJsonlTail(file, { limit: 100 })

    expect(result.entries.map((entry) => entry.id)).toEqual(['log-3', 'log-2', 'log-1'])
    expect(result.bytesRead).toBe(statSync(file).size)
    expect(result.chunksRead).toBe(1)
    expect(result.reachedStart).toBe(true)
  })

  it('大文件超过多个 64KB 块时仅读取尾部并保持中文 UTF-8 完整', async () => {
    const dir = makeTempDir()
    const file = join(dir, '2026-12-26.jsonl')
    const padding = '性能优化中文内容🙂'.repeat(20)
    const entries = Array.from({ length: 4096 }, (_, index) =>
      makeEntry(index, { data: { message: `第${index}条-${padding}` } }),
    )
    writeJsonl(file, entries)
    await loadLoggerModule()

    const fileSize = statSync(file).size
    expect(fileSize).toBeGreaterThan(loggerModule.DEFAULT_LOG_READ_CHUNK_SIZE * 8)

    const result = loggerModule.readRecentJsonlTail(file, { limit: 100 })
    const expectedIds = Array.from({ length: 100 }, (_, offset) => `log-${4095 - offset}`)

    expect(result.entries.map((entry) => entry.id)).toEqual(expectedIds)
    expect(result.bytesRead).toBeLessThanOrEqual(loggerModule.DEFAULT_LOG_READ_CHUNK_SIZE * 2)
    expect(result.bytesRead).toBeLessThan(fileSize / 2)
    expect(result.chunksRead).toBeLessThan(Math.ceil(fileSize / loggerModule.DEFAULT_LOG_READ_CHUNK_SIZE))
    expect(result.reachedStart).toBe(false)
    expect(JSON.stringify(result.entries)).not.toContain('\ufffd')
    expect((result.entries[0].data as { message: string }).message).toContain('性能优化中文内容🙂')
  })

  it('逐字节跨块读取时正确重组多字节中文并忽略尚未补齐的首行', async () => {
    const dir = makeTempDir()
    const file = join(dir, '2026-12-26.jsonl')
    const entries = [
      makeEntry(1, { data: { message: '最早一行不会进入结果' } }),
      makeEntry(2, { data: { message: '跨块中文边界🎉第二行' } }),
      makeEntry(3, { data: { message: '跨块中文边界🚀最新一行' } }),
    ]
    writeJsonl(file, entries)
    await loadLoggerModule()

    const result = loggerModule.readRecentJsonlTail(file, { limit: 2, chunkSize: 1 })

    expect(result.entries.map((entry) => entry.id)).toEqual(['log-3', 'log-2'])
    expect((result.entries[0].data as { message: string }).message).toBe('跨块中文边界🚀最新一行')
    expect((result.entries[1].data as { message: string }).message).toBe('跨块中文边界🎉第二行')
    expect(result.reachedStart).toBe(false)
  })

  it('损坏 JSON 行、非对象行与噪声日志会被跳过，不中断后续有效日志读取', async () => {
    const dir = makeTempDir()
    const file = join(dir, '2026-12-26.jsonl')
    const lines = [
      JSON.stringify(makeEntry(1)),
      '{"id":"broken","type":"system"',
      'null',
      JSON.stringify(makeEntry(2, { data: { message: 'WS received' } })),
      JSON.stringify(makeEntry(3, { action: 'heartbeat' })),
      JSON.stringify(makeEntry(4)),
      '不是 JSON {"中文": true}',
      JSON.stringify(makeEntry(5)),
    ]
    writeFileSync(file, lines.join('\n') + '\n', 'utf8')
    await loadLoggerModule()

    const result = loggerModule.readRecentJsonlTail(file, { limit: 3, chunkSize: 17 })

    expect(result.entries.map((entry) => entry.id)).toEqual(['log-5', 'log-4', 'log-1'])
  })
})

describe('Logger.loadRecentLogs 跨日期文件加载', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
    tempDirs = []
  })

  it('从最新日期文件向前补齐最近 100 条，并保持旧到新的 buffer 顺序', async () => {
    const logDir = makeTempDir()
    const olderFile = join(logDir, '2026-12-25.jsonl')
    const newerFile = join(logDir, '2026-12-26.jsonl')

    writeJsonl(olderFile, Array.from({ length: 70 }, (_, index) => makeEntry(index)))
    writeJsonl(
      newerFile,
      Array.from({ length: 50 }, (_, index) => makeEntry(1000 + index)),
    )

    mockGetConfig.mockReturnValue({
      log: {
        maxEntries: 100,
        persistToFile: false,
        logDir: relative(process.cwd(), logDir),
      },
    })
    mockOnUpdate.mockReturnValue(() => {})

    const mod = await loadLoggerModule()
    const logger = mod.getLogger()

    expect(logger.getTotal()).toBe(100)

    // getLogs 返回最新在前：先最新文件的 50 条，再从旧文件末尾补 50 条
    const ids = logger.getLogs({ limit: 200 }).map((entry) => entry.id)
    expect(ids).toHaveLength(100)
    expect(ids[0]).toBe('log-1049')
    expect(ids[49]).toBe('log-1000')
    expect(ids[50]).toBe('log-69')
    expect(ids[99]).toBe('log-20')
  })
})
