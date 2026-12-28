// 将 deepseek-harness-plugin.com 的 plugin-data.json 转成 DSH plugin market format 1 索引。
// 分类、标签与排序对齐站点原版：
//   默认顺序（数组按 stars 降序） = 站点「最受欢迎（星标高→低）」
//   DSH 内置「发布时间」（versions[].publishTimestamp 取站点 addedAt）= 站点「最新收录」
//   自定义键 github_stars_asc = 「星标低→高」、name_asc = 「名称 A→Z」
// DSH 的「默认顺序」「发布时间」文案由客户端硬编码，索引无法改名。
// 只做纯数据转换，不访问网络，方便单元测试。

export interface SitePlugin {
  slug: string;
  name: string;
  owner: string;
  stars?: number | null;
  category: string;
  catName?: string;
  featured?: number;
  official?: number;
  kind?: string;
  addedAt?: string;
  desc?: string;
}

export interface MarketVersion {
  version: string;
  publishTimestamp: number;
  source: Record<string, unknown> & { type: "npm" | "git" };
  engines?: { dsh?: string };
}

export interface EnrichmentRecord {
  name: string;
  npmPublishedAt?: number;
  repository?: { url: string; directory?: string };
  versions: MarketVersion[];
}

export interface Enrichment {
  generatedAt: string;
  sources: string[];
  bySlug: Record<string, EnrichmentRecord>;
}

export interface BuiltPlugin {
  name: string;
  title: string;
  icon?: string;
  description?: string;
  author?: string;
  homepage: string;
  repository?: { url: string; directory?: string };
  metadata: {
    category: string;
    labels?: string[];
    sortKeys: Record<string, number | null>;
  };
  versions: MarketVersion[];
}

export interface BuiltIndex {
  format: 1;
  title: { en: string; zh: string };
  description: { en: string; zh: string };
  metadata: {
    categories: Record<string, { title: { en: string; zh: string } }>;
    labels: Record<string, { title: { en: string; zh: string } }>;
    sortKeys: Record<string, { title: { en: string; zh: string }; order: "asc" | "desc" }>;
  };
  plugins: BuiltPlugin[];
}

export interface BuildStats {
  total: number;
  included: number;
  skippedNoEnrichment: number;
  skippedDuplicate: number;
  skippedInvalid: number;
}

export interface BuildOptions {
  siteBaseUrl?: string;
}

const DEFAULT_SITE_BASE_URL = "https://deepseek-harness-plugin.com/zh-CN/plugins/";

/** 站点分类的原始顺序（分类筛选按钮）。 */
const CATEGORY_ORDER = ["ui", "theme", "session", "memory", "tools", "skill", "workflow", "notify", "model", "dev", "fun"] as const;

const CATEGORY_TITLES: Record<string, { en: string; zh: string }> = {
  ui: { en: "UI Enhancements", zh: "界面增强" },
  theme: { en: "Themes & Appearance", zh: "主题与外观" },
  session: { en: "Sessions & Messages", zh: "会话与消息" },
  memory: { en: "Memory", zh: "记忆" },
  tools: { en: "Tools & Capabilities", zh: "工具与能力" },
  skill: { en: "Skills", zh: "技能" },
  workflow: { en: "Workflow & Automation", zh: "工作流与自动化" },
  notify: { en: "Notifications & Integrations", zh: "通知与集成" },
  model: { en: "Models & Providers", zh: "模型与提供方" },
  dev: { en: "Development & Runtime", zh: "开发与运行时" },
  fun: { en: "Just for Fun", zh: "趣味" },
};

/** 站点「精选」筛选按钮，映射为 DSH 的标签。 */
const LABELS: BuiltIndex["metadata"]["labels"] = {
  featured: { title: { en: "Featured", zh: "精选" } },
};

/** DSH 还内置「默认顺序」「发布时间」两项；这里只声明另外两个站点排序键。 */
const SORT_KEYS: BuiltIndex["metadata"]["sortKeys"] = {
  github_stars_asc: { title: { en: "Stars ↑", zh: "星标低→高" }, order: "asc" },
  name_asc: { title: { en: "Name A→Z", zh: "名称 A→Z" }, order: "asc" },
};

const COMMIT_SHA = /^[0-9a-f]{40}$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** 只保留符合 DSH format 1 基本约束的版本；无效的版本会被丢弃而不是让整个索引失败。 */
function normalizeVersions(input: unknown): MarketVersion[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: MarketVersion[] = [];
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const v = item as Record<string, unknown>;
    if (typeof v.version !== "string" || !VERSION.test(v.version)) continue;
    if (typeof v.publishTimestamp !== "number" || !Number.isFinite(v.publishTimestamp)) continue;
    if (!v.source || typeof v.source !== "object") continue;
    const src = v.source as Record<string, unknown>;
    let source: MarketVersion["source"];
    if (src.type === "npm") {
      source = { type: "npm" };
      if (typeof src.registry === "string") source.registry = src.registry;
    } else if (src.type === "git") {
      if (typeof src.url !== "string" || !/^https:\/\//.test(src.url)) continue;
      if (typeof src.commit !== "string" || !COMMIT_SHA.test(src.commit)) continue;
      source = { type: "git", url: src.url, commit: src.commit };
      if (typeof src.path === "string" && src.path) source.path = src.path;
    } else {
      continue;
    }
    if (seen.has(v.version)) continue;
    seen.add(v.version);
    const version: MarketVersion = { version: v.version, publishTimestamp: v.publishTimestamp, source };
    if (v.engines && typeof v.engines === "object") {
      const dsh = (v.engines as Record<string, unknown>).dsh;
      if (typeof dsh === "string" && dsh.trim()) version.engines = { dsh };
    }
    out.push(version);
  }
  return out;
}

function normalizeRepository(input: unknown): EnrichmentRecord["repository"] | undefined {
  if (!input || typeof input !== "object") return undefined;
  const r = input as Record<string, unknown>;
  if (typeof r.url !== "string" || !r.url) return undefined;
  const out: { url: string; directory?: string } = { url: r.url };
  if (typeof r.directory === "string" && r.directory) out.directory = r.directory;
  return out;
}

/** 把站点的 YYYY-MM-DD 收录日期转成 Unix 秒（UTC 零点）；无效日期返回 null。 */
export function toAddedAtSeconds(input: unknown): number | null {
  if (typeof input !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(input)) return null;
  const ms = Date.parse(input + "T00:00:00Z");
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

export function buildIndex(siteData: unknown, enrichment: Enrichment, options: BuildOptions = {}): { index: BuiltIndex; stats: BuildStats } {
  if (!Array.isArray(siteData)) throw new Error("site data is not an array");
  const base = options.siteBaseUrl ?? DEFAULT_SITE_BASE_URL;
  const stats: BuildStats = { total: siteData.length, included: 0, skippedNoEnrichment: 0, skippedDuplicate: 0, skippedInvalid: 0 };
  const seenCats = new Map<string, string>();
  const plugins: BuiltPlugin[] = [];
  const seenNames = new Set<string>();

  for (const raw of siteData) {
    if (!raw || typeof raw !== "object") { stats.skippedInvalid++; continue; }
    const entry = raw as Partial<SitePlugin>;
    if (typeof entry.slug !== "string" || !entry.slug.trim()) { stats.skippedInvalid++; continue; }
    if (entry.kind !== undefined && entry.kind !== "plugin") { stats.skippedInvalid++; continue; }
    if (typeof entry.name !== "string" || !entry.name.trim()) { stats.skippedInvalid++; continue; }
    if (typeof entry.category !== "string" || !entry.category.trim()) { stats.skippedInvalid++; continue; }
    const rec = enrichment.bySlug?.[entry.slug];
    if (!rec || typeof rec.name !== "string" || !rec.name) { stats.skippedNoEnrichment++; continue; }
    const normalizedVersions = normalizeVersions(rec.versions);
    // npm 发布日期由刷新流程自动查询并写入 npmPublishedAt；版本里的时间戳已被站点 addedAt 覆盖，不能再用。
    const npmPublished = typeof rec.npmPublishedAt === "number" && Number.isFinite(rec.npmPublishedAt) ? rec.npmPublishedAt : -Infinity;
    const npmPublishedDate = Number.isFinite(npmPublished) ? new Date(npmPublished * 1000).toISOString().slice(0, 10) : null;
    const addedAtSeconds = toAddedAtSeconds(entry.addedAt);
    // DSH 内置「发布时间」按 versions 的 max(publishTimestamp) 排序；
    // 这里把每个版本的 publishTimestamp 设为站点的 addedAt，使该排序等价于「最新收录」。
    const versions = normalizedVersions.map((version) =>
      addedAtSeconds === null ? version : { ...version, publishTimestamp: addedAtSeconds },
    );
    if (versions.length === 0) { stats.skippedInvalid++; continue; }
    const key = rec.name.toLowerCase();
    if (seenNames.has(key)) { stats.skippedDuplicate++; continue; }
    seenNames.add(key);

    const category = entry.category;
    const zhCategory = typeof entry.catName === "string" && entry.catName.trim() ? entry.catName : (CATEGORY_TITLES[category]?.zh ?? category);
    seenCats.set(category, zhCategory);

    const stars = typeof entry.stars === "number" && Number.isFinite(entry.stars) ? entry.stars : null;
    const metadata: BuiltPlugin["metadata"] = {
      category,
      sortKeys: { github_stars_asc: stars, name_asc: null },
    };
    if (entry.featured) metadata.labels = ["featured"];

    const plugin: BuiltPlugin = {
      name: rec.name,
      title: entry.name,
      author: typeof entry.owner === "string" ? entry.owner : undefined,
      homepage: base + encodeURIComponent(entry.slug) + "/",
      metadata,
      versions,
    };
    // 站点详情页的 og:image 使用 https://opengraph.githubassets.com/dsh-<slug>/<owner>/<name>；DSH 卡片图标复用同一来源。
    if (typeof entry.owner === "string" && entry.owner.trim()) {
      plugin.icon = `https://opengraph.githubassets.com/dsh-${encodeURIComponent(entry.slug)}/${encodeURIComponent(entry.owner.trim())}/${encodeURIComponent(entry.name.trim())}`;
    }
    const prefix: string[] = [];
    if (stars !== null && stars > 0) prefix.push(`★ ${stars}`);
    if (npmPublishedDate) prefix.push(`npm 发布 ${npmPublishedDate}`);
    const desc = typeof entry.desc === "string" ? entry.desc.trim() : "";
    if (prefix.length > 0 || desc) plugin.description = [...prefix, desc].filter(Boolean).join(" · ");
    const repository = normalizeRepository(rec.repository);
    if (repository) plugin.repository = repository;

    if (plugin.author === undefined) delete plugin.author;
    plugins.push(plugin);
    stats.included++;
  }

  // DSH 的 sortKeys 只接受有限数值：把名称 A→Z 映射为按名称排序后的名次。
  const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });
  const byName = plugins.map((plugin, index) => ({ plugin, index })).sort((a, b) => collator.compare(a.plugin.title, b.plugin.title) || a.index - b.index);
  byName.forEach(({ plugin }, rank) => { plugin.metadata.sortKeys.name_asc = rank; });

  // 站点默认排序 = 「最受欢迎（星标高→低）」：数组按星标降序，DSH「默认顺序」与站点一致。
  plugins.sort((a, b) => {
    const as = a.metadata.sortKeys.github_stars_asc;
    const bs = b.metadata.sortKeys.github_stars_asc;
    if (as === null && bs === null) return 0;
    if (as === null) return 1;
    if (bs === null) return -1;
    return bs - as;
  });

  // 分类使用站点原版顺序与名称。
  const categories: BuiltIndex["metadata"]["categories"] = {};
  for (const id of CATEGORY_ORDER) {
    if (!seenCats.has(id)) continue;
    const zh = seenCats.get(id) ?? CATEGORY_TITLES[id]?.zh ?? id;
    categories[id] = { title: { en: CATEGORY_TITLES[id]?.en ?? zh, zh } };
  }
  for (const [id, zh] of seenCats) {
    if (categories[id]) continue;
    categories[id] = { title: { en: CATEGORY_TITLES[id]?.en ?? zh, zh } };
  }

  const index: BuiltIndex = {
    format: 1,
    title: { en: "DeepSeek Harness Plugin Directory", zh: "DSH 插件库（deepseek-harness-plugin.com）" },
    description: {
      en: "Plugins listed by the independent community directory deepseek-harness-plugin.com; install metadata is filled automatically from GitHub and npm metadata.",
      zh: "来自独立社区目录 deepseek-harness-plugin.com 的插件；安装元数据由服务自动从 GitHub 与 npm 元数据补齐。",
    },
    metadata: { categories, labels: LABELS, sortKeys: SORT_KEYS },
    plugins,
  };
  return { index, stats };
}
