// 纯函数：动态缓存的 TTL、访问触发、single-flight 租约与失败退避策略。
// 不依赖 Workers 运行时，便于单元测试。

export const TTL_MS = 12 * 60 * 60 * 1000;
/** 一次后台刷新最多占用的租约时间；超时视为上次刷新已中断，可被下一次访问重新接管。 */
export const LEASE_MS = 5 * 60 * 1000;
/** 真实元数据自动复检周期。 */
export const REVALIDATE_MS = 7 * 24 * 60 * 60 * 1000;
/** 每次刷新最多自动补全/复检的条目数（控制免费套餐 50 次子请求上限）。 */
export const ENRICH_BATCH = 10;
export const BACKOFF_BASE_MS = 60 * 1000;
export const BACKOFF_CAP_MS = 6 * 60 * 60 * 1000;
export const ENTRY_RETRY_BASE_MS = 10 * 60 * 1000;
export const ENTRY_RETRY_CAP_MS = 24 * 60 * 60 * 1000;
export const SYNTHETIC_RETRY_BASE_MS = 24 * 60 * 60 * 1000;
export const SYNTHETIC_RETRY_CAP_MS = 7 * 24 * 60 * 60 * 1000;

export interface RefreshState {
  version: 1;
  consecutiveFailures: number;
  totalRefreshes: number;
  lastAttemptAt?: number;
  lastAttemptStartedAt?: number;
  lastSuccessAt?: number;
  nextAttemptAt?: number;
  lastError?: string;
  /** 后台刷新租约的开始时间（ms），用于 cross-isolate single-flight。 */
  refreshStartedAt?: number;
  /** 发起本次刷新认领（claim）的唯一标识，用于写入 KV 租约后复核是否仍由当前请求持有。 */
  claimToken?: string;
  lastDurationMs?: number;
  lastReason?: string;
  lastEnrichment?: { checked: number; updated: number; failed: number };
  seededAt?: number;
}

export function defaultRefreshState(): RefreshState {
  return { version: 1, consecutiveFailures: 0, totalRefreshes: 0 };
}

export function isLeaseActive(state: RefreshState, now: number, leaseMs = LEASE_MS): boolean {
  const started = state.refreshStartedAt;
  return typeof started === 'number' && started > 0 && now - started < leaseMs;
}

/** builtAt<=0 表示种子数据，视为已过期（首次访问立即返回种子并触发后台刷新）。 */
export function isStale(builtAt: number, now: number, ttlMs = TTL_MS): boolean {
  return !(builtAt > 0) || now - builtAt >= ttlMs;
}

/** 只有访问时由调用方评估：过期 + 无进行中的刷新 + 已过失败退避时间，才允许启动后台刷新。 */
export function shouldTriggerRefresh(params: {
  builtAt: number;
  state: RefreshState;
  now: number;
  ttlMs?: number;
  leaseMs?: number;
}): boolean {
  const { builtAt, state, now, ttlMs = TTL_MS, leaseMs = LEASE_MS } = params;
  if (!isStale(builtAt, now, ttlMs)) return false;
  if (isLeaseActive(state, now, leaseMs)) return false;
  if (typeof state.nextAttemptAt === 'number' && now < state.nextAttemptAt) return false;
  return true;
}

/** 整体刷新失败退避：指数增长（上限 6h），equal jitter 取 50%~100%。 */
export function backoffDelayMs(failures: number, random: () => number = Math.random, baseMs = BACKOFF_BASE_MS, capMs = BACKOFF_CAP_MS): number {
  const n = Math.max(1, Math.floor(failures));
  const exp = Math.min(capMs, baseMs * 2 ** Math.min(n - 1, 30));
  return Math.round(exp / 2 + random() * (exp / 2));
}

/** 单条元数据临时抓取失败的重试退避：10min 起步翻倍、上限 24h，±25% 抖动。 */
export function entryRetryDelayMs(attempts: number, random: () => number = Math.random, baseMs = ENTRY_RETRY_BASE_MS, capMs = ENTRY_RETRY_CAP_MS): number {
  const n = Math.max(1, Math.floor(attempts));
  const exp = Math.min(capMs, baseMs * 2 ** Math.min(n - 1, 30));
  return Math.min(capMs, Math.round(exp * (0.75 + 0.5 * random())));
}

/** 仍是合成名称（无法自动解析到真实包名）的条目复检退避：24h 起步翻倍、上限 7 天。 */
export function syntheticRetryDelayMs(attempts: number, random: () => number = Math.random): number {
  const n = Math.max(1, Math.floor(attempts));
  const exp = Math.min(SYNTHETIC_RETRY_CAP_MS, SYNTHETIC_RETRY_BASE_MS * 2 ** Math.min(n - 1, 30));
  return Math.min(SYNTHETIC_RETRY_CAP_MS, Math.round(exp * (0.75 + 0.5 * random())));
}

/** 刷新成功/失败后的状态写入辅助（纯函数，返回新对象）。 */
export function stateAfterSuccess(state: RefreshState, now: number, enrichment: { checked: number; updated: number; failed: number }): RefreshState {
  return {
    ...state,
    consecutiveFailures: 0,
    lastSuccessAt: now,
    nextAttemptAt: 0,
    lastError: undefined,
    refreshStartedAt: undefined,
    claimToken: undefined,
    lastDurationMs: typeof state.lastAttemptStartedAt === 'number' ? now - state.lastAttemptStartedAt : undefined,
    lastEnrichment: enrichment,
  };
}

export function stateAfterFailure(state: RefreshState, now: number, message: string, random: () => number = Math.random): RefreshState {
  const failures = (state.consecutiveFailures ?? 0) + 1;
  return {
    ...state,
    consecutiveFailures: failures,
    lastError: message,
    nextAttemptAt: now + backoffDelayMs(failures, random),
    refreshStartedAt: undefined,
    claimToken: undefined,
    lastDurationMs: typeof state.lastAttemptStartedAt === 'number' ? now - state.lastAttemptStartedAt : undefined,
  };
}
