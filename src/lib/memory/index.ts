/**
 * Memory 模块入口
 *
 * 提供完整的用户记忆管理能力：
 * - 多用户隔离与短期对话消息
 * - 双层 Markdown 区块长期记忆（MEMORY.md + topics/*.md）
 * - 中文友好的可扩展检索接口
 * - 记忆工具（search / read / save / forget）
 * - 异步 Mem0 式记忆整理
 */

export { memoryManager, getMemoryManager } from './manager'
export type { BuiltContext } from './manager'

export { memoryCache, getMemoryCache } from './cache'
export type { CachedContext, MemoryCacheOptions } from './cache'

export { memoryWorker, getMemoryWorker, MEMORY_WORKER_MAX_CONCURRENCY } from './worker'

export * as memoryStore from './store'
export type {
  MemoryMessage,
  MemorySummary,
  MemoryProfile,
  MemoryEntry,
  MemoryEntryType,
} from './store'

export {
  MarkdownMemoryStore,
  getMarkdownMemoryStore,
  createMarkdownMemoryStore,
  markdownStore,
  deleteUserMemoryDirectory,
  safeUserId,
  safeTopicName,
  formatMemoryDate,
  detectSensitiveMemory,
  InvalidMemoryPathError,
  SensitiveMemoryError,
  MEMORY_INDEX_FILENAME,
  MEMORY_TOPICS_DIRNAME,
  MAX_INDEX_CHARS,
  MAX_INDEX_ENTRIES,
  MAX_MEMORY_CONTENT_CHARS,
} from './markdown-store'
export type {
  MemoryIndexEntry,
  MemoryBlock,
  MemoryOperation,
  MemoryOperationType,
  SaveMemoryInput,
  SaveMemoryResult,
  ApplyOperationsResult,
  LegacyMemorySnapshot,
  MarkdownMemoryStoreOptions,
} from './markdown-store'

export {
  MarkdownBlockRetriever,
  markdownRetriever,
  getMemoryRetriever,
  tokenizeMemorySearch,
  computeFreshness,
} from './retriever'
export type {
  MemoryRetriever,
  EmbeddingRetriever,
  EmbeddingRetrieverConfig,
  MemoryRetrieverStrategyConfig,
  MemorySearchOptions,
  MemorySearchResult,
} from './retriever'

export { MEMORY_TOOLS, executeMemoryTool } from './tools'
