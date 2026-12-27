/**
 * 定时任务引擎 - 模块导出
 *
 * 新架构的统一导出入口。
 */

// 类型导出
export type {
  Task,
  TaskExecution,
  ExecutionStatus,
  ScheduleType,
  ScheduleConfig,
  MissedPolicy,
  EngineConfig,
  EngineStatus,
} from './types'

// 核心类导出
export { PreFetchBuffer } from './buffer'
export { CronEngine, getCronEngine } from './scheduler'

// 单位换算工具
export { normalizeScheduleAtSeconds } from './units'

// 数据库行转 Task（共享）
export { rowToEngineTask } from './row-to-task'
export type { CronTaskDbRow } from './row-to-task'

// 执行后收尾
export { finalizeExecution } from './finalize'
export type { FinalizeOptions } from './finalize'

// 执行器
export { executeTask, buildAIContext } from './executor'

// 处理器函数导出
export {
  casRunning,
  markSuccess,
  markFailed,
  markRetryPending,
  markCancelled,
  markPending,
  markSkipped,
  rowToExecution,
  serializeExecutionForApi,
  findActiveByTask,
  refreshPendingExecutionSnapshots,
  createExecution,
  getExecution,
  computeNextExecutionTime,
  scheduleNextExecution,
  handleMissedExecution,
  findMissedExecutions,
  findRunningExecutions,
  findPendingExecutions,
  findPendingByTask,
  deleteExecutionsByTask,
  cancelPendingByTask,
} from './processor'

// 恢复函数导出
export { recover, fillBuffer } from './recovery'
export type { RecoveryResult } from './recovery'

// 租约与手动执行
export {
  acquireOrRenewLease,
  releaseLease,
  getLease,
  isLeaseOwnedBy,
  initCronLeasesTable,
  DEFAULT_LEASE_NAME,
  DEFAULT_LEASE_TTL_MS,
} from './lease'
export { runTaskNow } from './run-now'
export type { ManualRunResult } from './run-now'
export { resolveRouteForExecution, resolveRouteForTask, classifyExecutionError } from './route'
