// 自动补齐/复检安装元数据：直接从 GitHub（raw package.json + git 协议 refs）与 npm registry 获取。
// 不依赖手工维护的 enrichment 表；网络函数接受注入的 fetch，纯解析/合并逻辑可单测。

import type { EnrichmentRecord, MarketVersion } from "./build.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const USER_AGENT = "dsh-plugin-index-worker/2.0";
export const ZERO_COMMIT = "0".repeat(40);
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const REPO_PART = /^[A-Za-z0-9_.-]+$/;

export interface EnrichmentTarget {
  slug: string;
  owner: string;
  name: string;
}

export interface PkgInfo {
  name: string | null;
  version: string | null;
  enginesDsh?: string;
}

export interface NpmInfo {
  name: string;
  latestVersion: string;
  publishedAt: number;
  enginesDsh?: string;
}

export interface EnrichmentCandidate {
  slug: string;
  repoUrl: string;
  /** 网络抓取是否完整到足以更新记录（false 时保留旧记录并退避重试）。 */
  ok: boolean;
  error?: string;
  warnings: string[];
  /** git HEAD commit（成功解析到 refs 时）。 */
  head: string | null;
  /** HEAD 解析成功。 */
  headMissing: boolean;
  pkg: PkgInfo | null;
  pkgMissing: boolean;
  npmByPkg: NpmInfo | null;
  npmByExisting: NpmInfo | null;
}

export function isValidPackageName(name: string): boolean {
  return name.length <= 214 && PACKAGE_NAME.test(name);
}

export function isValidVersion(version: string): boolean {
  return VERSION.test(version);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type NpmLookup = { kind: "ok"; info: NpmInfo } | { kind: "missing" } | { kind: "error"; error: string };

export async function fetchNpm(name: string, fetchImpl: FetchLike, timeoutMs: number): Promise<NpmLookup> {
  try {
    const res = await fetchImpl("https://registry.npmjs.org/" + encodeURIComponent(name), {
      headers: { accept: "application/json", "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) return { kind: "missing" };
    if (!res.ok) return { kind: "error", error: `npm registry HTTP ${res.status}` };
    const text = await res.text();
    if (text.length > 4_000_000) return { kind: "error", error: "npm packument too large" };
    let json: any;
    try { json = JSON.parse(text); } catch { return { kind: "error", error: "npm packument is not JSON" }; }
    const latest = json?.["dist-tags"]?.latest;
    if (typeof latest !== "string" || !VERSION.test(latest)) return { kind: "missing" };
    const published = Date.parse(json?.time?.[latest] ?? "");
    if (!Number.isFinite(published)) return { kind: "missing" };
    const manifest = json?.versions?.[latest];
    const dsh = manifest?.engines?.dsh;
    const info: NpmInfo = { name: typeof json?.name === "string" && json.name ? json.name : name, latestVersion: latest, publishedAt: Math.floor(published / 1000) };
    if (typeof dsh === "string" && dsh.trim()) info.enginesDsh = dsh.trim();
    return { kind: "ok", info };
  } catch (error) {
    return { kind: "error", error: "npm fetch failed: " + errorMessage(error) };
  }
}

type RawPkgLookup = { kind: "ok"; pkg: PkgInfo } | { kind: "missing" } | { kind: "error"; error: string };

export async function fetchRawPackage(owner: string, repo: string, fetchImpl: FetchLike, timeoutMs: number): Promise<RawPkgLookup> {
  try {
    const url = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/HEAD/package.json`;
    const res = await fetchImpl(url, {
      headers: { accept: "application/json", "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) return { kind: "missing" };
    if (!res.ok) return { kind: "error", error: `raw package.json HTTP ${res.status}` };
    const text = await res.text();
    if (text.length > 1_000_000) return { kind: "missing" };
    let json: any;
    try { json = JSON.parse(text); } catch { return { kind: "missing" }; }
    if (!json || typeof json !== "object") return { kind: "missing" };
    const name = typeof json.name === "string" && json.name.trim() ? json.name.trim() : null;
    const version = typeof json.version === "string" && json.version.trim() ? json.version.trim() : null;
    const dsh = json.engines?.dsh;
    const pkg: PkgInfo = { name, version };
    if (typeof dsh === "string" && dsh.trim()) pkg.enginesDsh = dsh.trim();
    return { kind: "ok", pkg };
  } catch (error) {
    return { kind: "error", error: "raw package.json failed: " + errorMessage(error) };
  }
}

type HeadLookup = { kind: "ok"; commit: string } | { kind: "missing" } | { kind: "error"; error: string };

/** 从 git smart-HTTP 的 info/refs 响应第一行（pkt-line）解析 HEAD commit，只读取开头几 KB。 */
export async function fetchGitHead(owner: string, repo: string, fetchImpl: FetchLike, timeoutMs: number): Promise<HeadLookup> {
  try {
    const url = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git/info/refs?service=git-upload-pack`;
    const res = await fetchImpl(url, {
      headers: { accept: "*/*", "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) return { kind: "missing" };
    if (!res.ok) return { kind: "error", error: `git refs HTTP ${res.status}` };
    let text = "";
    if (res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let bytes = 0;
      try {
        while (bytes < 16384) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) {
            text += decoder.decode(value, { stream: true });
            bytes += value.byteLength;
            if (/[0-9a-f]{40} HEAD/.test(text)) break;
          }
        }
      } finally {
        try { await reader.cancel(); } catch { /* ignore */ }
      }
    } else {
      text = await res.text();
    }
    const match = /[0-9a-f]{40} HEAD/.exec(text);
    if (!match) return { kind: "error", error: "git refs: HEAD ref not found" };
    return { kind: "ok", commit: match[0].slice(0, 40) };
  } catch (error) {
    return { kind: "error", error: "git refs failed: " + errorMessage(error) };
  }
}

/** 合成 npm 包名（与原网站展示对齐：无法解析真实包名的条目仍保留在索引中）。 */
export function syntheticName(slug: string, taken?: Set<string>): string {
  const base = String(slug).toLowerCase().replace(/[^a-z0-9._~-]/g, "-").replace(/^[^a-z0-9]+/, "x") || "x";
  let candidate = "@dsh-site/" + base.slice(0, 180);
  if (taken?.has(candidate)) {
    let n = 2;
    while (taken.has(candidate + "-" + n)) n++;
    candidate = candidate + "-" + n;
  }
  return candidate;
}

/** 抓取一个条目的自动补全候选（不修改存储）。 */
export async function fetchCandidate(
  target: EnrichmentTarget,
  existingName: string | null,
  fetchImpl: FetchLike = fetch,
  timeoutMs = 10_000,
): Promise<EnrichmentCandidate> {
  const owner = target.owner.trim();
  const repo = target.name.trim();
  const validRepo = REPO_PART.test(owner) && REPO_PART.test(repo) && owner !== "." && owner !== ".." && repo !== "." && repo !== "..";
  const safeSlug = String(target.slug).toLowerCase().replace(/[^a-z0-9._~-]/g, "-");
  const repoUrl = validRepo ? `https://github.com/${owner}/${repo}` : `https://github.com/dsh-site/${safeSlug}`;
  const candidate: EnrichmentCandidate = {
    slug: target.slug, repoUrl, ok: true, warnings: [], head: null, headMissing: true, pkg: null, pkgMissing: true, npmByPkg: null, npmByExisting: null,
  };
  const realExisting = existingName && !existingName.startsWith("@dsh-site/") && isValidPackageName(existingName) ? existingName : null;
  if (realExisting) {
    const npm = await fetchNpm(realExisting, fetchImpl, timeoutMs);
    if (npm.kind === "ok") { candidate.npmByExisting = npm.info; return candidate; }
    if (npm.kind === "error") candidate.warnings.push(npm.error);
  }
  if (!validRepo) return candidate;
  const [raw, head] = await Promise.all([
    fetchRawPackage(owner, repo, fetchImpl, timeoutMs),
    fetchGitHead(owner, repo, fetchImpl, timeoutMs),
  ]);
  if (raw.kind === "ok") { candidate.pkg = raw.pkg; candidate.pkgMissing = false; }
  else if (raw.kind === "error") candidate.warnings.push(raw.error);
  if (head.kind === "ok") { candidate.head = head.commit; candidate.headMissing = false; }
  else if (head.kind === "error") candidate.warnings.push(head.error);
  const rawFailed = raw.kind === "error";
  const headFailed = head.kind === "error";
  if (realExisting) {
    if (rawFailed || headFailed) { candidate.ok = false; candidate.error = candidate.warnings.join("; ") || "repo metadata fetch failed"; }
    return candidate;
  }
  if (headFailed) {
    candidate.ok = false;
    candidate.error = candidate.warnings.join("; ") || "repo metadata fetch failed";
    return candidate;
  }
  if (candidate.pkg) {
    const pkgName = candidate.pkg.name;
    if (pkgName && isValidPackageName(pkgName) && !pkgName.startsWith("@dsh-site/")) {
      const npm = await fetchNpm(pkgName, fetchImpl, timeoutMs);
      if (npm.kind === "ok") candidate.npmByPkg = npm.info;
      else if (npm.kind === "error") candidate.warnings.push(npm.error);
    }
  }
  return candidate;
}

function cloneRecord(rec: EnrichmentRecord): EnrichmentRecord {
  return JSON.parse(JSON.stringify(rec)) as EnrichmentRecord;
}

/** 稳定的键排序序列化，用于判断记录是否真的发生变化（不受对象键顺序影响）。 */
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((item) => canonical(item)).join(",") + "]";
  const object = value as Record<string, unknown>;
  return "{" + Object.keys(object).sort().filter((key) => object[key] !== undefined).map((key) => JSON.stringify(key) + ":" + canonical(object[key])).join(",") + "}";
}

export interface MergeOutcome {
  record: EnrichmentRecord | null;
  synthetic: boolean;
  changed: boolean;
}

/**
 * 把候选合并进现有记录（纯函数）。
 * - 已有真实记录：只用 npm 最新版本/发布时间做增量更新，或当仓库 package.json 同名时才更新 git 版本；不会被降级为合成记录。
 * - 合成/缺失记录：优先用真实包名的 npm 源，其次同名 git 源，最后保持合成名。
 * takenNames 是「其他 slug」已占用的包名（小写）。
 */
export function mergeCandidate(
  candidate: EnrichmentCandidate,
  existing: EnrichmentRecord | null,
  existingSynthetic: boolean,
  takenNames: Set<string>,
): MergeOutcome {
  if (!candidate.ok && existing) {
    return { record: existing, synthetic: existingSynthetic, changed: false };
  }
  if (existing && !existingSynthetic) {
    if (candidate.npmByExisting) {
      const info = candidate.npmByExisting;
      const rec = cloneRecord(existing);
      let changed = false;
      if (rec.npmPublishedAt !== info.publishedAt) { rec.npmPublishedAt = info.publishedAt; changed = true; }
      if (!rec.repository) { rec.repository = { url: candidate.repoUrl }; changed = true; }
      if (!rec.versions.some((v) => v.version === info.latestVersion)) {
        const added: MarketVersion = { version: info.latestVersion, publishTimestamp: info.publishedAt, source: { type: "npm" } };
        if (info.enginesDsh) added.engines = { dsh: info.enginesDsh };
        rec.versions = [added, ...rec.versions].slice(0, 20);
        changed = true;
      }
      return { record: rec, synthetic: false, changed };
    }
    if (candidate.ok && candidate.pkg && candidate.head && candidate.pkg.name && candidate.pkg.version && VERSION.test(candidate.pkg.version) && candidate.pkg.name.toLowerCase() === existing.name.toLowerCase()) {
      const rec = cloneRecord(existing);
      let changed = false;
      const versionString = candidate.pkg.version;
      const hit = rec.versions.find((v) => v.version === versionString);
      if (hit) {
        if (hit.source.type === "git" && (hit.source.commit !== candidate.head || hit.source.url !== candidate.repoUrl)) {
          hit.source = { type: "git", url: candidate.repoUrl, commit: candidate.head };
          changed = true;
        }
      } else {
        const added: MarketVersion = { version: versionString, publishTimestamp: rec.versions[0]?.publishTimestamp ?? 0, source: { type: "git", url: candidate.repoUrl, commit: candidate.head } };
        if (candidate.pkg.enginesDsh) added.engines = { dsh: candidate.pkg.enginesDsh };
        rec.versions = [added, ...rec.versions].slice(0, 20);
        changed = true;
      }
      if (!rec.repository) { rec.repository = { url: candidate.repoUrl }; changed = true; }
      return { record: rec, synthetic: false, changed };
    }
    return { record: existing, synthetic: false, changed: false };
  }
  const npmInfo = candidate.npmByPkg;
  if (npmInfo && !takenNames.has(npmInfo.name.toLowerCase())) {
    const added: MarketVersion = { version: npmInfo.latestVersion, publishTimestamp: npmInfo.publishedAt, source: { type: "npm" } };
    if (npmInfo.enginesDsh) added.engines = { dsh: npmInfo.enginesDsh };
    const record: EnrichmentRecord = { name: npmInfo.name, npmPublishedAt: npmInfo.publishedAt, repository: { url: candidate.repoUrl }, versions: [added] };
    const changed = !existing || canonical(existing) !== canonical(record);
    return { record, synthetic: false, changed };
  }
  const pkgName = candidate.pkg?.name ?? null;
  let finalName: string;
  let synthetic: boolean;
  if (pkgName && isValidPackageName(pkgName) && !pkgName.startsWith("@dsh-site/") && !takenNames.has(pkgName.toLowerCase())) {
    finalName = pkgName;
    synthetic = false;
  } else {
    finalName = syntheticName(candidate.slug, takenNames);
    synthetic = true;
  }
  const versionString = candidate.pkg?.version && VERSION.test(candidate.pkg.version) ? candidate.pkg.version : "0.0.0";
  const previous = existing?.versions?.[0];
  let commit = candidate.head;
  if (!commit) {
    const prevSource = previous?.source;
    commit = prevSource && prevSource.type === "git" && typeof prevSource.commit === "string" ? prevSource.commit : ZERO_COMMIT;
  }
  const added: MarketVersion = { version: versionString, publishTimestamp: previous?.publishTimestamp ?? 0, source: { type: "git", url: candidate.repoUrl, commit } };
  if (candidate.pkg?.enginesDsh) added.engines = { dsh: candidate.pkg.enginesDsh };
  const record: EnrichmentRecord = { name: finalName, repository: { url: candidate.repoUrl }, versions: [added] };
  const changed = !existing || canonical(existing) !== canonical(record);
  return { record, synthetic, changed };
}
