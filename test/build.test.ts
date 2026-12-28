import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMarketIndex } from "@deepseek-ai/dsh-plugin-market-index";
import { buildIndex, type Enrichment } from "../src/build.ts";

const enrichment: Enrichment = {
  generatedAt: "2026-12-28T00:00:00.000Z",
  sources: [],
  bySlug: {
    alpha: {
      name: "dsh-alpha",
      npmPublishedAt: 1798460000,
      repository: { url: "https://github.com/acme/dsh-alpha" },
      versions: [
        { version: "1.2.3", publishTimestamp: 1798460000, source: { type: "npm" }, engines: { dsh: ">=0.4.0-0" } },
      ],
    },
    beta: {
      name: "dsh-beta",
      npmPublishedAt: 1798460001,
      versions: [
        { version: "0.1.0", publishTimestamp: 1798460001, source: { type: "npm" } },
      ],
    },
    broken: {
      name: "dsh-broken",
      versions: [
        { version: "not-semver", publishTimestamp: 1798460000, source: { type: "npm" } },
        { version: "1.0.0", publishTimestamp: 1798460000, source: { type: "git", url: "http://insecure.example/repo", commit: "abc" } },
      ],
    },
  },
};

test("builds a validated format-1 index with site-native categories and sorting", () => {
  const site = [
    { slug: "beta", name: "Beta", owner: "acme", stars: 7, category: "tools", catName: "工具与能力", kind: "plugin", featured: 0, addedAt: "2026-09-02", desc: "B" },
    { slug: "alpha", name: "Alpha", owner: "acme", stars: 42, category: "ui", catName: "界面增强", kind: "plugin", featured: 1, addedAt: "2026-08-14", desc: "A" },
    { slug: "missing", name: "Missing", owner: "nobody", category: "ui", catName: "界面增强", kind: "plugin" },
    { slug: "alpha-dupe", name: "Alpha clone", owner: "acme", category: "ui", catName: "界面增强", kind: "plugin" },
    { slug: "broken", name: "Broken", owner: "acme", category: "tools", catName: "工具与能力", kind: "plugin" },
  ];
  enrichment.bySlug["alpha-dupe"] = { name: "dsh-alpha", versions: enrichment.bySlug.alpha.versions };
  const { index, stats } = buildIndex(site, enrichment);
  assert.equal(index.format, 1);
  assert.equal(index.plugins.length, 2);
  assert.equal(stats.skippedNoEnrichment, 1);
  assert.equal(stats.skippedDuplicate, 1);
  assert.equal(stats.skippedInvalid, 1);

  // site-native category order and titles
  assert.deepEqual(Object.keys(index.metadata.categories), ["ui", "tools"]);
  assert.deepEqual(index.metadata.categories.ui.title, { en: "UI Enhancements", zh: "界面增强" });
  assert.deepEqual(index.metadata.categories.tools.title, { en: "Tools & Capabilities", zh: "工具与能力" });

  // featured label
  assert.deepEqual(index.metadata.labels.featured.title, { en: "Featured", zh: "精选" });

  // DSH always adds Default order + Publish date; only two custom keys keep the menu at 4 items.
  assert.deepEqual(Object.keys(index.metadata.sortKeys), ["github_stars_asc", "name_asc"]);
  assert.equal(index.metadata.sortKeys.github_stars_asc.order, "asc");
  assert.equal(index.metadata.sortKeys.name_asc.order, "asc");

  // plugins are ordered by stars descending so DSH's Default order matches the site's default sort
  assert.deepEqual(index.plugins.map((p) => p.name), ["dsh-alpha", "dsh-beta"]);
  const alpha = index.plugins[0]!;
  const beta = index.plugins[1]!;
  assert.deepEqual(alpha.metadata.labels, ["featured"]);
  assert.equal(beta.metadata.labels, undefined);
  assert.equal(alpha.metadata.sortKeys.github_stars_asc, 42);
  assert.equal(beta.metadata.sortKeys.github_stars_asc, 7);
  assert.equal(alpha.metadata.sortKeys.name_asc, 0);
  const alphaNpm = new Date(1798460000 * 1000).toISOString().slice(0, 10);
  const betaNpm = new Date(1798460001 * 1000).toISOString().slice(0, 10);
  assert.equal(alpha.description, '★ 42 · npm 发布 ' + alphaNpm + ' · A');
  assert.equal(beta.description, '★ 7 · npm 发布 ' + betaNpm + ' · B');
  assert.equal(alpha.icon, 'https://opengraph.githubassets.com/dsh-alpha/acme/Alpha');
  assert.equal(beta.metadata.sortKeys.name_asc, 1);
  assert.equal(alpha.versions[0].publishTimestamp, Date.parse('2026-08-14T00:00:00Z') / 1000);
  assert.equal(beta.versions[0].publishTimestamp, Date.parse('2026-09-02T00:00:00Z') / 1000);
  assert.equal(alpha.homepage, "https://deepseek-harness-plugin.com/zh-CN/plugins/alpha/");
  assert.equal(alpha.metadata.category, "ui");

  const parsed = parseMarketIndex(index, "https://example.test/index.json");
  assert.equal(parsed.plugins.length, 2);
  assert.equal(parsed.metadata.categories.ui.title.zh, "界面增强");
});

test("rejects non-array site data", () => {
  assert.throws(() => buildIndex({}, enrichment), /not an array/);
});
