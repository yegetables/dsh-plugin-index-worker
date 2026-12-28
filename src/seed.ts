// 种子数据：2026-12-28 的 v8 完整索引快照（693 条），只用于冷启动，保证缓存永不为空。
// 部署后的所有数据都由访问触发的后台刷新自动重新生成，不再手工维护。
import seedJson from "./seed/v8-index.json" with { type: "json" };
import type { BuiltIndex, EnrichmentRecord } from "./build.ts";

export const seedIndex = seedJson as unknown as BuiltIndex;

export function extractSlugFromHomepage(homepage: string): string | null {
  try {
    const url = new URL(homepage);
    const marker = "/plugins/";
    const at = url.pathname.indexOf(marker);
    if (at < 0) return null;
    const rest = url.pathname.slice(at + marker.length).replace(/\/+$/, "");
    if (!rest) return null;
    return decodeURIComponent(rest);
  } catch {
    return null;
  }
}

export interface SeedRecord {
  slug: string;
  record: EnrichmentRecord;
  synthetic: boolean;
}

/** 从种子索引反推每个条目的安装元数据记录（包名/版本/仓库/npm 发布日期）。 */
export function seedRecordsFromIndex(index: BuiltIndex): SeedRecord[] {
  const out: SeedRecord[] = [];
  for (const plugin of index.plugins) {
    const slug = extractSlugFromHomepage(plugin.homepage);
    if (!slug) continue;
    const record = JSON.parse(JSON.stringify({ name: plugin.name, versions: plugin.versions, ...(plugin.repository ? { repository: plugin.repository } : {}) })) as EnrichmentRecord;
    const match = typeof plugin.description === "string" ? /npm 发布 (\d{4}-\d{2}-\d{2})/.exec(plugin.description) : null;
    if (match) {
      const ms = Date.parse(match[1] + "T00:00:00Z");
      if (Number.isFinite(ms)) record.npmPublishedAt = Math.floor(ms / 1000);
    }
    out.push({ slug, record, synthetic: plugin.name.startsWith("@dsh-site/") });
  }
  return out;
}
