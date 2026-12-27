/**
 * 定时任务引擎 - SQLite 跨进程租约
 *
 * 多 PID / Next.js 多 worker 下，同一时刻只有一个 CronEngine 持有租约并执行 tick。
 * TTL 默认 30s，每轮 tick 以原子 UPSERT 抢占/续约，进程异常退出后自然过期。
 */

import { db } from '../../db'

export const DEFAULT_LEASE_NAME = 'cron_engine'
export const DEFAULT_LEASE_TTL_MS = 30_000

export interface CronLease {
  name: string
  ownerId: string
  expiresAt: number
}

/** 幂等创建 cron_leases 表 */
export function initCronLeasesTable(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cron_leases (
      name TEXT PRIMARY KEY,
      owner_id TEXT,
      expires_at INTEGER
    );
  `)
}

/**
 * 原子抢占或续约租约。
 *
 * - 未存在该 name → 插入并成功
 * - 当前租约已过期 → 覆盖为新 owner
 * - 当前 owner 是自己 → 续期
 * - 其他活跃 owner → 失败（changes === 0）
 */
export function acquireOrRenewLease(
  name: string,
  ownerId: string,
  ttlMs: number = DEFAULT_LEASE_TTL_MS,
  now: number = Date.now(),
): boolean {
  initCronLeasesTable()
  const expiresAt = now + Math.max(1_000, ttlMs)
  const result = db.prepare(`
    INSERT INTO cron_leases (name, owner_id, expires_at)
    VALUES (?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      owner_id = excluded.owner_id,
      expires_at = excluded.expires_at
    WHERE cron_leases.expires_at <= ? OR cron_leases.owner_id = excluded.owner_id
  `).run(name, ownerId, expiresAt, now)
  const changes = (result as { changes?: number } | undefined)?.changes
  return changes === undefined ? true : changes > 0
}

export function getLease(name: string): CronLease | null {
  initCronLeasesTable()
  const row = db.prepare('SELECT * FROM cron_leases WHERE name = ?').get(name) as
    | { name: string; owner_id: string | null; expires_at: number | null }
    | undefined
  if (!row || !row.owner_id || row.expires_at == null) return null
  return { name: row.name, ownerId: row.owner_id, expiresAt: row.expires_at }
}

export function isLeaseOwnedBy(name: string, ownerId: string, now: number = Date.now()): boolean {
  const lease = getLease(name)
  return !!lease && lease.ownerId === ownerId && lease.expiresAt > now
}

/** 仅释放自己的租约，不误删其他实例已接管的租约 */
export function releaseLease(name: string, ownerId: string): void {
  initCronLeasesTable()
  db.prepare('DELETE FROM cron_leases WHERE name = ? AND owner_id = ?').run(name, ownerId)
}
