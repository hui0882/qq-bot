/**
 * 定时任务引擎 - 调度引擎
 *
 * 新架构的主引擎类，整合预取缓冲、CAS 抢占、执行处理、宕机恢复。
 *
 * 主循环（每次 tick）：
 * 1. 巡检 DB 中"无主 pending"并推入堆（finalize 续期记录的兜底入堆通道）
 * 2. peek 查看堆顶 Execution
 * 3. 如果 scheduledAt > now，sleep 等待
 * 4. 弹出堆顶，以 DB 复查任务仍存在且可调度（已删除/终态 → 取消记录并跳过）
 * 5. CAS 抢占 pending → running
 * 6. 执行 Execution
 * 7. 执行完成后（finalize 已把续期 Execution 写入 DB），把该任务的下一条
 *    pending 主动入堆补充
 */

import type { Task, TaskExecution, EngineConfig, EngineStatus, ExecutionResult } from './types'
import { PreFetchBuffer } from './buffer'
import {
  casRunning,
  findPendingByTask,
  markCancelled,
} from './processor'
import {
  recover,
  fillBuffer,
  pushTaskToBuffer,
  pushOrphanPendingExecutions,
  isTaskActiveInDb,
  computeRecoveryGraceMs,
} from './recovery'
import { finalizeExecution } from './finalize'
import { rowToEngineTask } from './row-to-task'
import { normalizeScheduleAtSeconds } from './units'
import { executeTask } from './executor'
import { db } from '../../db'
import { logger } from '../../logger'
import { repairCronTasks } from '../repair'
import { acquireOrRenewLease, releaseLease, DEFAULT_LEASE_NAME, DEFAULT_LEASE_TTL_MS } from './lease'

// ============ 默认配置 ============

const DEFAULT_CONFIG: Required<EngineConfig> = {
  // 缓冲默认值必须 >= MAX_TASKS_PER_USER(20)，避免 20 个任务中第 16-20 个长期饥饿
  bufferSize: 25,
  tickInterval: 10_000,
  maxConcurrent: 3,
  executionTimeout: 60_000,
  maxRetries: 2,
  missedPolicy: 'skip',
  leaseName: DEFAULT_LEASE_NAME,
  leaseTtlMs: DEFAULT_LEASE_TTL_MS,
}

// ============ 引擎类 ============

/**
 * Cron 调度引擎
 *
 * 状态机驱动 + 预取缓冲 + 宕机恢复
 */
export class CronEngine {
  /** 引擎配置 */
  private config: Required<EngineConfig>

  /** 预取缓冲 */
  private buffer: PreFetchBuffer

  /** 是否正在运行 */
  private running = false

  /** 主循环定时器 */
  private timer: ReturnType<typeof setInterval> | null = null

  /** 正在执行的 Promise 集合 */
  private executing: Map<string, Promise<void>> = new Map()

  /** 已注册的任务（内存缓存） */
  private tasks: Map<string, Task> = new Map()

  /** 上次日志记录的等待 scheduledAt（避免 tick 等待分支刷屏） */
  private lastLoggedWaitScheduledAt: number | null = null

  /** 当前实例 SQLite lease owner 标识 */
  private readonly leaseOwnerId = `${process.pid}:${crypto.randomUUID()}`

  /** 当前是否持有调度租约（leader） */
  private leader = false

  /** 等待租约日志只打一次，避免每 tick 刷屏 */
  private loggedLeaseHeldByOther = false

  /** 并发满载日志去重 */
  private loggedConcurrencyFull = false

  constructor(config?: EngineConfig) {
    this.config = { ...DEFAULT_CONFIG, ...config }
    this.buffer = new PreFetchBuffer(this.config.bufferSize)
    // 记录实例创建与 pid：多个 Next.js bundle 各自 new 引擎时便于排查多实例问题
    logger.logSystem('CronEngine: instance_created', { pid: process.pid })
  }

  // ============ 启动/停止 ============

  /**
   * 启动引擎
   *
   * 1. 从数据库加载所有 enabled 任务
   * 2. 执行宕机恢复
   * 3. 填充预取缓冲
   * 4. 启动主循环
   */
  start(): void {
    if (this.running) {
      logger.logSystem('CronEngine: already_running')
      return
    }

    const started = globalForEngineStart.__napcatCronEngineStarted
    if (started && started.pid === process.pid && started.instance !== this && started.instance.running) {
      logger.logSystem('CronEngine: start_skipped_another_instance_running', { pid: process.pid })
      return
    }

    this.running = true
    logger.logSystem('CronEngine: starting', {
      pid: process.pid,
      bufferSize: this.config.bufferSize,
      tickInterval: this.config.tickInterval,
      maxConcurrent: this.config.maxConcurrent,
      leaseName: this.config.leaseName,
      leaseTtlMs: this.config.leaseTtlMs,
    })

    try {
      // 启动时抢占/续约 SQLite lease；未抢到时进入 standby，后续 tick 自动重试接管
      const acquired = this.ensureLeadership()
      this.timer = setInterval(() => {
        this.tick().catch((err) => {
          logger.logSystem('CronEngine: tick_error', { error: String(err) })
        })
      }, this.config.tickInterval)

      globalForEngineStart.__napcatCronEngineStarted = { pid: process.pid, instance: this }
      logger.logSystem('CronEngine: started', {
        pid: process.pid,
        leaseOwned: acquired,
        recoveryDone: acquired,
      })
    } catch (err) {
      this.running = false
      this.leader = false
      if (this.timer !== null) {
        clearInterval(this.timer)
        this.timer = null
      }
      releaseLease(this.config.leaseName, this.leaseOwnerId)
      const errorMessage = err instanceof Error ? err.message : String(err)
      logger.logSystem('CronEngine: start_failed', { error: errorMessage })
      throw err
    }
  }

  /**
   * 停止引擎并释放自己的租约
   */
  stop(): void {
    if (!this.running) return

    this.running = false
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.leader) {
      releaseLease(this.config.leaseName, this.leaseOwnerId)
    }
    this.leader = false
    this.loggedLeaseHeldByOther = false
    this.loggedConcurrencyFull = false

    logger.logSystem('CronEngine: stopped')
  }

  /**
   * 抢占/续约租约；首次成为 leader 时执行 repair / loadTasks / recover。
   * 未持有租约的实例不读任务、不巡检、不执行，仅等待租约过期后接管。
   */
  private ensureLeadership(): boolean {
    if (!this.running) return false
    const acquired = acquireOrRenewLease(
      this.config.leaseName,
      this.leaseOwnerId,
      this.config.leaseTtlMs,
    )
    if (!acquired) {
      if (this.leader) {
        this.leader = false
        logger.logSystem('CronEngine: lease_lost', { leaseName: this.config.leaseName })
      }
      if (!this.loggedLeaseHeldByOther) {
        this.loggedLeaseHeldByOther = true
        logger.logSystem('CronEngine: lease_held_by_other', { leaseName: this.config.leaseName })
      }
      return false
    }

    this.loggedLeaseHeldByOther = false
    if (!this.leader) {
      this.initializeLeaderState()
      this.leader = true
      logger.logSystem('CronEngine: lease_acquired', {
        leaseName: this.config.leaseName,
        ttlMs: this.config.leaseTtlMs,
      })
    }
    return true
  }

  /** leader 初始化：修复旧数据、加载任务、宕机恢复、填充缓冲 */
  private initializeLeaderState(): void {
    try {
      const fixed = repairCronTasks()
      if (fixed > 0) logger.logSystem('CronEngine: repair_done', { fixed })
    } catch (err) {
      logger.logSystem('cron.repair_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
    }

    this.loadTasks()
    this.buffer.clear()
    const enabledTasks = this.getEnabledTasks()
    const recoveryResult = recover(this.buffer, enabledTasks, this.config.missedPolicy, {
      graceMs: computeRecoveryGraceMs(this.config.tickInterval),
      runningTimeoutMs: this.config.executionTimeout,
    })
    logger.logSystem('CronEngine: recovery_done', {
      recoveredRunning: recoveryResult.recoveredRunning,
      handledMissed: recoveryResult.handledMissed,
      graceKept: recoveryResult.graceKept,
      buffered: recoveryResult.buffered,
    })
  }

  // ============ 主循环 ============

  /**
   * 单次 Tick
   *
   * 1. 巡检 DB 中未入堆的"无主 pending"并推入堆
   * 2. 查看堆顶 Execution，已到执行时间则弹出
   * 3. 以 DB 复查任务仍存在且可调度（已删除/终态 → 取消记录并跳过）
   * 4. CAS 抢占 pending → running 后异步执行
   * 5. 执行完成后（finalize 内部）把该任务下一条 pending 主动入堆
   */
  private async tick(): Promise<void> {
    if (!this.running) return
    if (!this.ensureLeadership()) return

    // 先检查并发额度，再 pop + CAS：避免先 casRunning 抢占后才发现满载造成 running 泄漏
    if (this.executing.size >= this.config.maxConcurrent) {
      if (!this.loggedConcurrencyFull) {
        this.loggedConcurrencyFull = true
        logger.logSystem('CronEngine: concurrency_limit', {
          running: this.executing.size,
          maxConcurrent: this.config.maxConcurrent,
        })
      }
      return
    }
    this.loggedConcurrencyFull = false

    this.sweepOrphanPendings()

    const now = Date.now()
    const exec = this.buffer.peek()

    if (!exec) {
      this.refillBuffer()
      return
    }

    if (exec.scheduledAt > now) {
      if (this.lastLoggedWaitScheduledAt !== exec.scheduledAt) {
        this.lastLoggedWaitScheduledAt = exec.scheduledAt
        logger.logSystem('CronEngine: tick_waiting', {
          executionId: exec.id,
          taskId: exec.taskId,
          taskName: exec.taskName,
          scheduledAt: exec.scheduledAt,
          now,
          waitMs: exec.scheduledAt - now,
        })
      }
      return
    }

    const nextExec = this.buffer.pop()
    if (!nextExec) return

    if (!isTaskActiveInDb(nextExec.taskId)) {
      markCancelled(nextExec.id)
      logger.logSystem('CronEngine: execution_skipped_task_gone', {
        executionId: nextExec.id,
        taskId: nextExec.taskId,
        taskName: nextExec.taskName,
        scheduledAt: nextExec.scheduledAt,
      })
      return
    }

    if (!casRunning(nextExec.id, now)) {
      logger.logSystem('CronEngine: cas_failed', { executionId: nextExec.id })
      return
    }

    const execPromise = this.executeExecution(nextExec)
    this.executing.set(nextExec.id, execPromise)
    execPromise.finally(() => {
      this.executing.delete(nextExec.id)
    })
  }

  // ============ 执行逻辑 ============

  /**
   * 执行 Execution
   *
   * 流程：
   * 1. 执行开始前打 cron.execution_fired 日志
   * 2. 执行器执行（LLM 重试已收口在 callLLM）
   * 3. finalizeExecution 统一收尾（写执行记录终态、同步 cron_tasks、
   *    补下一条调度、终态判定、失败告知）
   *
   * @param exec - 要执行的 Execution
   */
  private async executeExecution(exec: TaskExecution): Promise<void> {
    const firedAt = Date.now()
    logger.logSystem('cron.execution_fired', {
      executionId: exec.id,
      taskId: exec.taskId,
      taskName: exec.taskName,
      scheduledAt: exec.scheduledAt,
      firedAt,
    })

    try {
      const result = await executeTask(exec)
      await finalizeExecution(
        this.resolveTask(exec),
        exec,
        result,
        this.config.maxRetries,
      )
    } catch (err) {
      // 执行器抛异常（正常路径 executeTask 内部已捕获；此处兜底）
      const errorMessage = err instanceof Error ? err.message : String(err)
      logger.logSystem('CronEngine: execution_error', {
        executionId: exec.id,
        taskId: exec.taskId,
        error: errorMessage,
      })
      await finalizeExecution(
        this.resolveTask(exec),
        exec,
        {
          status: 'failed',
          error: errorMessage,
          duration: Date.now() - firedAt,
          attempts: 1,
        },
        this.config.maxRetries,
      )
    } finally {
      // P0-1 核心修复：finalize 的 scheduleNextExecution 已把续期 Execution 写入 DB，
      // 但不会自动进引擎堆。此处把该任务的下一条 pending 主动入堆，
      // interval/cron 任务才能连续触发（无下一条时为 no-op）。
      this.pushNextPendingToBuffer(exec.taskId)
    }
  }

  /**
   * 把任务的下一条 pending Execution 主动入堆（finalize 后调用，P0-1）
   *
   * 与 pushTaskToBuffer 的差异：finalize 刚写入的续期记录必然存在且任务刚被
   * finalize 复查过，此处只做"取最早 pending → 入堆"两步；
   * 去重交给 buffer.hasTask/push，缓冲满时留给 tick 的周期巡检兜底。
   *
   * @param taskId - 任务 ID
   */
  private pushNextPendingToBuffer(taskId: string): void {
    if (!this.running) return
    if (this.buffer.isFull || this.buffer.hasTask(taskId)) return

    const pending = findPendingByTask(taskId)
    if (pending && this.buffer.push(pending)) {
      logger.logSystem('CronEngine: next_execution_buffered', {
        taskId,
        executionId: pending.id,
        scheduledAt: pending.scheduledAt,
      })
    }
  }

  /**
   * 周期巡检 DB 中未入堆的 pending 并推入缓冲（P0-1 放大器修复）
   *
   * 每次 tick 执行（缓冲已满时跳过查询）；推入逻辑与去重、容量上限
   * 见 recovery.pushOrphanPendingExecutions。
   */
  private sweepOrphanPendings(): void {
    if (this.buffer.isFull) return

    const pushed = pushOrphanPendingExecutions(this.buffer)
    if (pushed > 0) {
      logger.logSystem('CronEngine: orphan_pending_pushed', {
        count: pushed,
        buffered: this.buffer.size,
      })
    }
  }

  /**
   * 解析任务定义：优先内存缓存，缓存缺失时从 DB 读取；
   * 都不存在时返回由 exec 快照构造的占位任务（finalize 会重读 DB 并处理删除场景）
   */
  private resolveTask(exec: TaskExecution): Task {
    const cached = this.tasks.get(exec.taskId)
    if (cached) return cached

    const row = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(exec.taskId)
    if (row) return rowToEngineTask(row as Parameters<typeof rowToEngineTask>[0])

    return {
      id: exec.taskId,
      userId: exec.userId,
      name: exec.taskName,
      schedule: { type: exec.scheduleType },
      scheduleRaw: '',
      prompt: exec.prompt,
      outputFormat: exec.outputFormat,
      enabled: true,
      createdAt: exec.createdAt,
      updatedAt: exec.createdAt,
      silent: exec.silent,
      mode: exec.mode,
      timezone: exec.timezone,
      channel: exec.channel,
      scene: exec.scene,
      targetId: exec.targetId,
    }
  }

  /**
   * 补充缓冲
   *
   * 当缓冲未满时，为没有 pending Execution 的任务创建新的 Execution。
   */
  private refillBuffer(): void {
    if (this.buffer.isFull) return

    const enabledTasks = this.getEnabledTasks()
    const count = fillBuffer(this.buffer, enabledTasks)

    // 无待执行任务时不刷屏写入 buffer_refilled 日志
    if (count > 0) {
      logger.logSystem('CronEngine: buffer_refilled', {
        count,
        buffered: this.buffer.size,
      })
    }
  }

  // ============ 任务管理 ============

  /**
   * 从数据库加载任务
   */
  private loadTasks(): void {
    const rows = db.prepare(`
      SELECT * FROM cron_tasks WHERE enabled = 1
    `).all() as Array<Parameters<typeof rowToEngineTask>[0]>

    this.tasks.clear()
    for (const row of rows) {
      const task = rowToEngineTask(row)
      this.tasks.set(task.id, task)
    }

    logger.logSystem('CronEngine: tasks_loaded', { count: this.tasks.size })
  }

  /**
   * 获取所有启用的任务
   */
  private getEnabledTasks(): Task[] {
    return Array.from(this.tasks.values()).filter((t) => t.enabled && !t.status)
  }

  /**
   * 注册任务（创建或更新时调用）
   *
   * 1. 更新内存任务缓存
   * 2. 重新注册（更新）时先移除缓冲中旧的 Execution，避免取消后的旧记录残留
   * 3. 注册后立即把该任务最早的 pending Execution 推入缓冲，
   *    使新任务无需等待下个 tick 的 refill 即可生效
   */
  registerTask(task: Task): void {
    this.tasks.set(task.id, task)

    this.buffer.removeByTask(task.id)

    if (this.running && this.leader) {
      pushTaskToBuffer(this.buffer, task)
    }
  }

  /**
   * 将任务最早的 pending Execution 推入缓冲（手动触发场景）
   *
   * 用于"立即执行"等路径：执行记录已创建，但不需要更新任务定义，
   * 仅把已有 pending 记录放入调度队列即可。
   *
   * @param taskId - 任务 ID
   * @returns 是否成功入队
   */
  enqueuePendingExecution(taskId: string): boolean {
    if (!this.running || !this.leader || this.buffer.isFull || this.buffer.hasTask(taskId)) {
      return false
    }

    const pending = findPendingByTask(taskId)
    if (!pending) return false

    return this.buffer.push(pending)
  }

  /**
   * 注销任务（删除或禁用时调用）
   */
  unregisterTask(taskId: string): void {
    this.tasks.delete(taskId)
    this.buffer.removeByTask(taskId)
  }

  // ============ 状态查询 ============

  /**
   * 获取引擎运行状态
   */
  getStatus(): EngineStatus {
    return {
      running: this.running,
      buffered: this.buffer.size,
      runningCount: this.executing.size,
      totalTasks: this.tasks.size,
      enabledTasks: this.getEnabledTasks().length,
      leaseOwned: this.leader,
    }
  }

  /**
   * 获取缓冲内容（用于调试）
   */
  getBufferedExecutions(): TaskExecution[] {
    return this.buffer.toArray()
  }
}

// ============ 单例 ============

const globalForEngine = globalThis as unknown as { __napcatCronEngine?: CronEngine }

/**
 * 进程级引擎启动登记（P1-C）
 *
 * getCronEngine 单例已保证多 bundle 共享实例；此登记兜底"绕过单例直接 new
 * CronEngine 并 start"的场景，保证同一进程内只有一个实例进入主循环。
 */
const globalForEngineStart = globalThis as unknown as {
  __napcatCronEngineStarted?: { pid: number; instance: CronEngine }
}

/**
 * 获取引擎单例
 *
 * 实例挂在 globalThis 上，确保多个 bundle（server/RSC/API route）共享同一实例，
 * 避免各 bundle 各自创建引擎导致重复执行/缓冲不一致。
 */
export function getCronEngine(config?: EngineConfig): CronEngine {
  if (!globalForEngine.__napcatCronEngine) {
    globalForEngine.__napcatCronEngine = new CronEngine(config)
  }
  return globalForEngine.__napcatCronEngine
}
