// Cloudflare Worker：访问触发的动态缓存 DSH 插件索引，存储使用 Workers KV。
//
// KV 键：
//   index.json    生成的 format 1 索引原文（约 500KB）
//   meta.json     索引元数据（etag/builtAt/统计）+ 刷新租约/失败退避状态 + 补全统计
//   records.json  每个站点 slug 的安装元数据与自动补全/复检调度状态
//
// KV 没有原子 CAS：同 isolate 并发由模块级 inflight 合并；跨 isolate 用 KV 租约认领 +
// 写入后短暂等待再复核 claimToken 的方式尽力防重（同 location 有效，跨 colo 为 best-effort）。

import { buildIndex, toAddedAtSeconds, type BuildStats, type Enrichment, type EnrichmentRecord } from "./build.ts";
import { fetchCandidate, mergeCandidate, syntheticName, USER_AGENT, ZERO_COMMIT, type EnrichmentCandidate } from "./enrich.ts";
import {
  ENRICH_BATCH, LEASE_MS, REVALIDATE_MS, TTL_MS,
  defaultRefreshState, entryRetryDelayMs, isLeaseActive, isStale, shouldTriggerRefresh,
  stateAfterFailure, stateAfterSuccess, syntheticRetryDelayMs, type RefreshState,
} from "./policy.ts";
import { seedIndex, seedRecordsFromIndex } from "./seed.ts";

const INDEX_PATHS = new Set(["/", "/index.json"]);
const STATUS_PATHS = new Set(["/health", "/status"]);
const INDEX_KEY = "index.json";
const META_KEY = "meta.json";
const RECORDS_KEY = "records.json";
// 防止源站异常返回大量空数据时覆盖已有缓存。
const MIN_RETENTION_RATIO = 0.5;
const ENRICH_TIMEOUT_MS = 10_000;
const ENRICH_CONCURRENCY = 3;
// 写入租约后短暂等待，让同 location 的并发写入收敛，再复核 claimToken。
const LEASE_SETTLE_MS = 150;

export interface RefreshSummary {
  inProgress: boolean;
  startedAt?: number;
  consecutiveFailures: number;
  nextAttemptAt?: number;
  lastAttemptAt?: number;
  lastSuccessAt?: number;
  lastDurationMs?: number;
  lastError?: string;
  lastReason?: string;
  totalRefreshes: number;
  lastEnrichment?: RefreshState["lastEnrichment"];
}

export interface IndexMeta {
  builtAt: number;
  sourceFetchedAt: number;
  pluginCount: number;
  etag: string;
  seed: boolean;
  stats: BuildStats | null;
  refresh: RefreshState;
  enrichment: { total: number; synthetic: number; due: number };
}

export interface StoredRecord {
  record: EnrichmentRecord;
  synthetic: boolean;
  lastCheckedAt: number;
  nextCheckAt: number;
  attempts: number;
}

export type StoredRecords = Record<string, StoredRecord>;

export interface StatusView {
  ok: boolean;
  index: {
    builtAt: number;
    sourceFetchedAt: number;
    pluginCount: number;
    etag: string;
    seed: boolean;
    stale: boolean;
    ageMs: number | null;
    stats: BuildStats | null;
  };
  refresh: RefreshSummary;
  enrichment: { total: number; synthetic: number; due: number };
  policy: { ttlMs: number; leaseMs: number; enrichBatch: number; revalidateMs: number; storage: string };
  now: number;
}

interface SiteItem {
  slug: string;
  name: string;
  owner: string;
  addedAt?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function jsonResponse(data: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { status, headers });
}

function summarize(state: RefreshState, now: number): RefreshSummary {
  const summary: RefreshSummary = {
    inProgress: isLeaseActive(state, now),
    consecutiveFailures: state.consecutiveFailures ?? 0,
    totalRefreshes: state.totalRefreshes ?? 0,
  };
  if (state.refreshStartedAt !== undefined) summary.startedAt = state.refreshStartedAt;
  if (state.nextAttemptAt) summary.nextAttemptAt = state.nextAttemptAt;
  if (state.lastAttemptAt !== undefined) summary.lastAttemptAt = state.lastAttemptAt;
  if (state.lastSuccessAt !== undefined) summary.lastSuccessAt = state.lastSuccessAt;
  if (state.lastDurationMs !== undefined) summary.lastDurationMs = state.lastDurationMs;
  if (state.lastError !== undefined) summary.lastError = state.lastError;
  if (state.lastReason !== undefined) summary.lastReason = state.lastReason;
  if (state.lastEnrichment !== undefined) summary.lastEnrichment = state.lastEnrichment;
  return summary;
}

// 种子索引的惰性缓存（同一 isolate 内复用 body/etag）。
let seedCache: { body: string; etag: Promise<string> } | undefined;
function getSeed(): { body: string; etag: Promise<string> } {
  if (!seedCache) {
    const body = JSON.stringify(seedIndex);
    seedCache = { body, etag: sha256Hex(body) };
  }
  return seedCache;
}

function seedStoredRecords(now: number): StoredRecords {
  const out: StoredRecords = {};
  for (const seeded of seedRecordsFromIndex(seedIndex)) {
    out[seeded.slug] = {
      record: seeded.record,
      synthetic: seeded.synthetic,
      lastCheckedAt: 0,
      nextCheckAt: seeded.synthetic ? 0 : now + REVALIDATE_MS,
      attempts: 0,
    };
  }
  return out;
}

function countDue(records: StoredRecords, now: number): { total: number; synthetic: number; due: number } {
  let synthetic = 0;
  let due = 0;
  let total = 0;
  for (const slug of Object.keys(records)) {
    const stored = records[slug];
    total++;
    if (stored.synthetic) synthetic++;
    if (stored.nextCheckAt <= now) due++;
  }
  return { total, synthetic, due };
}

async function loadMeta(env: Cloudflare.Env, now: number): Promise<IndexMeta> {
  const raw = await env.INDEX_KV.get(META_KEY, "text");
  if (raw !== null) {
    try {
      const parsed = JSON.parse(raw) as Partial<IndexMeta>;
      return {
        builtAt: typeof parsed.builtAt === "number" ? parsed.builtAt : 0,
        sourceFetchedAt: typeof parsed.sourceFetchedAt === "number" ? parsed.sourceFetchedAt : 0,
        pluginCount: typeof parsed.pluginCount === "number" ? parsed.pluginCount : seedIndex.plugins.length,
        etag: typeof parsed.etag === "string" ? parsed.etag : "",
        seed: parsed.seed !== false,
        stats: parsed.stats ?? null,
        refresh: { ...defaultRefreshState(), ...(parsed.refresh ?? {}) },
        enrichment: parsed.enrichment ?? { total: seedIndex.plugins.length, synthetic: 0, due: 0 },
      };
    } catch { /* 损坏的 meta 当作缺失，回退种子 */ }
  }
  const seed = getSeed();
  const records = seedStoredRecords(now);
  return {
    builtAt: 0,
    sourceFetchedAt: 0,
    pluginCount: seedIndex.plugins.length,
    etag: await seed.etag,
    seed: true,
    stats: null,
    refresh: defaultRefreshState(),
    enrichment: countDue(records, now),
  };
}

async function loadRecords(env: Cloudflare.Env, now: number): Promise<StoredRecords> {
  const raw = await env.INDEX_KV.get(RECORDS_KEY, "text");
  if (raw !== null) {
    try {
      const parsed = JSON.parse(raw) as StoredRecords;
      if (parsed && typeof parsed === "object") return parsed;
    } catch { /* 回退种子 */ }
  }
  return seedStoredRecords(now);
}

/** 抓取站点 plugin-data.json（瞬时失败重试，尊重 Retry-After）。 */
async function fetchSiteData(url: string): Promise<{ data: unknown; fetchedAt: number }> {
  let lastError: unknown = new Error("source fetch failed");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { accept: "application/json", "user-agent": USER_AGENT },
        signal: AbortSignal.timeout(20_000),
      });
      if (response.status === 429 || response.status >= 500) {
        lastError = new Error(`source fetch failed: ${response.status} ${response.statusText}`);
        const retryAfter = Number(response.headers.get("retry-after") ?? "0");
        const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 10_000) : 500 * 2 ** attempt;
        await sleep(wait);
        continue;
      }
      if (!response.ok) throw new Error(`source fetch failed: ${response.status} ${response.statusText}`);
      const data: unknown = await response.json();
      if (!Array.isArray(data)) throw new Error("source JSON is not an array");
      return { data, fetchedAt: Date.now() };
    } catch (error) {
      lastError = error;
      if (attempt < 2) await sleep(500 * 2 ** attempt);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function extractSiteItems(siteData: unknown): SiteItem[] {
  if (!Array.isArray(siteData)) throw new Error("site data is not an array");
  const out: SiteItem[] = [];
  const seen = new Set<string>();
  for (const raw of siteData) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.slug !== "string" || !entry.slug.trim()) continue;
    if (entry.kind !== undefined && entry.kind !== "plugin") continue;
    if (typeof entry.name !== "string" || !entry.name.trim()) continue;
    if (typeof entry.category !== "string" || !entry.category.trim()) continue;
    if (seen.has(entry.slug)) continue;
    seen.add(entry.slug);
    out.push({
      slug: entry.slug,
      name: entry.name,
      owner: typeof entry.owner === "string" ? entry.owner : "",
      addedAt: typeof entry.addedAt === "string" ? entry.addedAt : undefined,
    });
  }
  return out;
}

/** 新条目的占位记录：先保证展示，随后由补全批次自动升级。 */
function placeholderRecord(item: SiteItem, taken: Set<string>): { record: EnrichmentRecord; synthetic: boolean } {
  const owner = item.owner.trim();
  const repo = item.name.trim();
  const safeSlug = item.slug.toLowerCase().replace(/[^a-z0-9._~-]/g, "-");
  const validRepo = /^[A-Za-z0-9_.-]+$/.test(owner) && /^[A-Za-z0-9_.-]+$/.test(repo) && owner !== "." && owner !== ".." && repo !== "." && repo !== "..";
  const repoUrl = validRepo ? `https://github.com/${owner}/${repo}` : `https://github.com/dsh-site/${safeSlug}`;
  const name = syntheticName(item.slug, taken);
  const record: EnrichmentRecord = {
    name,
    repository: { url: repoUrl },
    versions: [{ version: "0.0.0", publishTimestamp: toAddedAtSeconds(item.addedAt) ?? 0, source: { type: "git", url: repoUrl, commit: ZERO_COMMIT } }],
  };
  return { record, synthetic: true };
}

async function syncAndEnrich(records: StoredRecords, siteItems: SiteItem[], now: number): Promise<{ checked: number; updated: number; failed: number }> {
  const siteSlugs = new Set(siteItems.map((item) => item.slug));
  const itemBySlug = new Map(siteItems.map((item) => [item.slug, item] as const));
  const nameOwner = new Map<string, string>();
  for (const slug of Object.keys(records)) {
    const name = records[slug]?.record?.name;
    if (name) nameOwner.set(name.toLowerCase(), slug);
  }

  // 1) 站点新增条目：立即写入合成占位记录，保证本次构建即可展示。
  for (const item of siteItems) {
    if (records[item.slug]) continue;
    const placeholder = placeholderRecord(item, new Set(nameOwner.keys()));
    records[item.slug] = {
      record: placeholder.record,
      synthetic: placeholder.synthetic,
      lastCheckedAt: 0,
      nextCheckAt: 0,
      attempts: 0,
    };
    nameOwner.set(placeholder.record.name.toLowerCase(), item.slug);
  }

  // 2) 本批候选：合成条目优先，其次最久未检查的到期真实条目；未到 nextCheckAt 的跳过（单条退避）。
  const batch = Object.keys(records)
    .filter((slug) => siteSlugs.has(slug) && records[slug].nextCheckAt <= now)
    .map((slug) => ({ slug, stored: records[slug] }))
    .sort((a, b) => (Number(b.stored.synthetic) - Number(a.stored.synthetic)) || (a.stored.nextCheckAt - b.stored.nextCheckAt) || (a.stored.lastCheckedAt - b.stored.lastCheckedAt) || a.slug.localeCompare(b.slug))
    .slice(0, ENRICH_BATCH);

  // 3) 小并发抓取候选（不修改存储）。
  const fetched: Array<{ slug: string; item: SiteItem; candidate: EnrichmentCandidate }> = new Array(batch.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(ENRICH_CONCURRENCY, batch.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= batch.length) return;
      const { slug, stored } = batch[index];
      const item = itemBySlug.get(slug);
      if (!item) continue;
      let existingName: string | null = null;
      try { existingName = stored.record?.name ?? null; } catch { /* ignore */ }
      let candidate: EnrichmentCandidate;
      try {
        candidate = await fetchCandidate({ slug, owner: item.owner, name: item.name }, existingName, fetch, ENRICH_TIMEOUT_MS);
      } catch (error) {
        candidate = { slug, repoUrl: "", ok: false, error: errorMessage(error), warnings: [], head: null, headMissing: true, pkg: null, pkgMissing: true, npmByPkg: null, npmByExisting: null };
      }
      fetched[index] = { slug, item, candidate };
    }
  });
  await Promise.all(runners);

  // 4) 顺序合并（保证包名唯一、旧真实记录不被降级）。
  let updated = 0;
  let failed = 0;
  const checkedAt = Date.now();
  for (const entry of fetched) {
    if (!entry) continue;
    const { slug, candidate } = entry;
    const stored = records[slug];
    const existing = stored.record;
    const taken = new Set<string>();
    for (const [name, ownerSlug] of nameOwner) if (ownerSlug !== slug) taken.add(name);
    const outcome = mergeCandidate(candidate, existing, stored.synthetic, taken);
    let attempts = stored.attempts;
    let nextCheckAt: number;
    let recordUpdated = false;
    if (!candidate.ok) {
      failed++;
      attempts = Math.min(attempts + 1, 30);
      nextCheckAt = checkedAt + entryRetryDelayMs(attempts);
    } else if (outcome.record && outcome.changed) {
      attempts = outcome.synthetic ? Math.min(attempts + 1, 30) : 0;
      nextCheckAt = checkedAt + (outcome.synthetic ? syntheticRetryDelayMs(attempts) : REVALIDATE_MS);
      if (existing?.name && existing.name.toLowerCase() !== outcome.record.name.toLowerCase() && nameOwner.get(existing.name.toLowerCase()) === slug) {
        nameOwner.delete(existing.name.toLowerCase());
      }
      nameOwner.set(outcome.record.name.toLowerCase(), slug);
      records[slug] = { record: outcome.record, synthetic: outcome.synthetic, lastCheckedAt: checkedAt, nextCheckAt, attempts };
      recordUpdated = true;
      updated++;
    } else if (outcome.synthetic) {
      attempts = Math.min(attempts + 1, 30);
      nextCheckAt = checkedAt + syntheticRetryDelayMs(attempts);
    } else {
      attempts = 0;
      nextCheckAt = checkedAt + REVALIDATE_MS;
    }
    if (!recordUpdated) {
      records[slug] = { record: existing, synthetic: stored.synthetic, lastCheckedAt: checkedAt, nextCheckAt, attempts };
    }
  }
  return { checked: fetched.filter(Boolean).length, updated, failed };
}

let inflight: Promise<void> | undefined;

/** 同一 isolate 内合并并发的后台刷新；跨 isolate 由 KV 租约 claimToken 复核。 */
function kickRefresh(env: Cloudflare.Env): Promise<void> {
  if (!inflight) inflight = refreshIndex(env).finally(() => { inflight = undefined; });
  return inflight;
}

async function refreshIndex(env: Cloudflare.Env): Promise<void> {
  const startedAt = Date.now();
  const meta = await loadMeta(env, startedAt);
  const now = startedAt;
  if (!isStale(meta.builtAt, now, TTL_MS)) return;
  if (isLeaseActive(meta.refresh, now, LEASE_MS)) return;
  if (meta.refresh.nextAttemptAt && now < meta.refresh.nextAttemptAt) return;

  // 认领：写入租约与唯一 claimToken，短暂等待后复核。
  const token = crypto.randomUUID();
  const claimed: RefreshState = {
    ...meta.refresh,
    refreshStartedAt: now,
    claimToken: token,
    lastAttemptAt: now,
    lastAttemptStartedAt: now,
    lastReason: "access",
    totalRefreshes: (meta.refresh.totalRefreshes ?? 0) + 1,
  };
  await env.INDEX_KV.put(META_KEY, JSON.stringify({ ...meta, refresh: claimed }));
  await sleep(LEASE_SETTLE_MS);
  const checkRaw = await env.INDEX_KV.get(META_KEY, "text");
  let current: IndexMeta = { ...meta, refresh: claimed };
  if (checkRaw !== null) {
    try {
      const parsed = JSON.parse(checkRaw) as Partial<IndexMeta>;
      if (parsed && typeof parsed === "object") current = { ...meta, ...parsed, refresh: { ...claimed, ...(parsed.refresh ?? {}) } } as IndexMeta;
    } catch { /* 保留 claimed */ }
  }
  if (current.refresh.claimToken !== token) return; // 被其他 isolate 的认领覆盖，放弃本次刷新
  const state = current.refresh;
  const baseMeta = current;

  try {
    const { data: siteData, fetchedAt: siteFetchedAt } = await fetchSiteData(env.SOURCE_URL);
    const siteItems = extractSiteItems(siteData);
    const previousCount = baseMeta.pluginCount;
    if (siteItems.length === 0) throw new Error("refusing to replace index: source returned no plugins");
    if (previousCount > 0 && siteItems.length < previousCount * MIN_RETENTION_RATIO) {
      throw new Error(`refusing to replace index: site entries dropped from ${previousCount} to ${siteItems.length}`);
    }
    const records = await loadRecords(env, now);
    const enrichmentStats = await syncAndEnrich(records, siteItems, now);
    const bySlug: Record<string, EnrichmentRecord> = {};
    for (const slug of Object.keys(records)) bySlug[slug] = records[slug].record;
    const enrichment: Enrichment = { generatedAt: new Date().toISOString(), sources: [env.SOURCE_URL], bySlug };
    const { index, stats } = buildIndex(siteData, enrichment, { siteBaseUrl: env.SITE_BASE_URL });
    if (index.plugins.length === 0) throw new Error("refusing to publish an empty index");
    if (previousCount > 0 && index.plugins.length < previousCount * MIN_RETENTION_RATIO) {
      throw new Error(`refusing to replace index: plugin count dropped from ${previousCount} to ${index.plugins.length}`);
    }
    const body = JSON.stringify(index);
    const etag = await sha256Hex(body);
    const builtAt = Date.now();
    const counts = countDue(records, builtAt);
    const newMeta: IndexMeta = {
      builtAt,
      sourceFetchedAt: siteFetchedAt,
      pluginCount: index.plugins.length,
      etag,
      seed: false,
      stats,
      refresh: stateAfterSuccess(state, builtAt, enrichmentStats),
      enrichment: counts,
    };
    await env.INDEX_KV.put(RECORDS_KEY, JSON.stringify(records));
    await env.INDEX_KV.put(INDEX_KEY, body);
    await env.INDEX_KV.put(META_KEY, JSON.stringify(newMeta));
    console.log(JSON.stringify({ event: "index.build", reason: "access", builtAt, pluginCount: newMeta.pluginCount, bytes: body.length, durationMs: builtAt - startedAt, stats, enrichment: enrichmentStats }));
  } catch (error) {
    const failedAt = Date.now();
    const message = errorMessage(error);
    const next = stateAfterFailure(state, failedAt, message);
    const failedMeta: IndexMeta = { ...baseMeta, refresh: next };
    try { await env.INDEX_KV.put(META_KEY, JSON.stringify(failedMeta)); } catch (putError) { console.error(JSON.stringify({ event: "index.refresh.state_write_failed", message: errorMessage(putError) })); }
    console.log(JSON.stringify({ event: "index.refresh.failed", reason: "access", failedAt, durationMs: failedAt - startedAt, consecutiveFailures: next.consecutiveFailures, nextAttemptAt: next.nextAttemptAt, message }));
  }
}

function buildStatus(meta: IndexMeta, now: number): StatusView {
  return {
    ok: true,
    index: {
      builtAt: meta.builtAt,
      sourceFetchedAt: meta.sourceFetchedAt,
      pluginCount: meta.pluginCount,
      etag: meta.etag,
      seed: meta.seed,
      stale: isStale(meta.builtAt, now, TTL_MS),
      ageMs: meta.builtAt > 0 ? now - meta.builtAt : null,
      stats: meta.stats,
    },
    refresh: summarize(meta.refresh, now),
    enrichment: meta.enrichment,
    policy: { ttlMs: TTL_MS, leaseMs: LEASE_MS, enrichBatch: ENRICH_BATCH, revalidateMs: REVALIDATE_MS, storage: "workers-kv" },
    now,
  };
}

export default {
  async fetch(request: Request, env: Cloudflare.Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "GET, HEAD" });
    }
    const now = Date.now();
    const meta = await loadMeta(env, now);
    if (STATUS_PATHS.has(url.pathname)) {
      return jsonResponse(buildStatus(meta, now), 200, { "cache-control": "no-store" });
    }
    if (!INDEX_PATHS.has(url.pathname)) return jsonResponse({ error: "not_found" }, 404, { "cache-control": "no-store" });

    const stale = isStale(meta.builtAt, now, TTL_MS);
    const shouldRefresh = shouldTriggerRefresh({ builtAt: meta.builtAt, state: meta.refresh, now, ttlMs: TTL_MS, leaseMs: LEASE_MS });
    if (shouldRefresh) {
      ctx.waitUntil(kickRefresh(env).catch((error) => {
        console.error(JSON.stringify({ event: "index.refresh.invoke_failed", message: errorMessage(error) }));
      }));
    }

    const headers = new Headers({
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-cache",
      etag: `"${meta.etag}"`,
    });
    if (meta.builtAt > 0) headers.set("x-index-built-at", new Date(meta.builtAt).toISOString());
    else headers.set("x-index-seed", "true");
    if (meta.sourceFetchedAt > 0) headers.set("x-index-source-fetched-at", new Date(meta.sourceFetchedAt).toISOString());
    headers.set("x-index-age-seconds", meta.builtAt > 0 ? String(Math.max(0, Math.floor((now - meta.builtAt) / 1000))) : "unknown");
    headers.set("x-index-stale", stale ? "true" : "false");
    const refreshHeader = isLeaseActive(meta.refresh, now, LEASE_MS) ? "in-progress" : shouldRefresh ? "triggered" : (meta.refresh.consecutiveFailures > 0 && meta.refresh.nextAttemptAt && now < meta.refresh.nextAttemptAt) ? "backoff" : "idle";
    headers.set("x-index-refresh", refreshHeader);

    const ifNoneMatch = request.headers.get("if-none-match");
    const quoted = `"${meta.etag}"`;
    const notModified = typeof ifNoneMatch === "string" && ifNoneMatch.split(",").some((tag) => {
      const trimmed = tag.trim();
      return trimmed === quoted || trimmed === `W/${quoted}`;
    });
    if (notModified) return new Response(null, { status: 304, headers });

    let body: string | null;
    if (meta.seed) body = getSeed().body;
    else {
      body = await env.INDEX_KV.get(INDEX_KEY, "text");
      if (body === null) body = getSeed().body; // KV 不一致时兜底，保证永不返回空
    }
    if (request.method === "HEAD") return new Response(null, { status: 200, headers });
    return new Response(body, { status: 200, headers });
  },
} satisfies ExportedHandler<Cloudflare.Env>;
