import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMarketIndex } from "@deepseek-ai/dsh-plugin-market-index";
import { buildIndex, type EnrichmentRecord } from "../src/build.ts";
import {
  ZERO_COMMIT, fetchCandidate, fetchGitHead, fetchNpm, fetchRawPackage, mergeCandidate, syntheticName,
  type EnrichmentCandidate, type FetchLike,
} from "../src/enrich.ts";
import { extractSlugFromHomepage, seedIndex, seedRecordsFromIndex } from "../src/seed.ts";

function mockFetch(routes: Record<string, () => Response>): FetchLike {
  return async (input: string) => {
    for (const [prefix, handler] of Object.entries(routes)) {
      if (input.startsWith(prefix)) return handler();
    }
    throw new Error("unexpected fetch " + input);
  };
}

const HEAD = "1eb7a85cc7c38980a0619301e2519062baa8d4b9";
const pkt = `001e# service=git-upload-pack\n00000159${HEAD} HEAD\u0000multi_ack thin-pack\n0000`;
function packument(name: string, latest: string, time: string): string {
  return JSON.stringify({ name, "dist-tags": { latest }, time: { [latest]: time }, versions: { [latest]: { engines: { dsh: ">=0.4.0-0" } } } });
}

test("fetchGitHead parses the HEAD commit from git smart-HTTP refs", async () => {
  const ok = await fetchGitHead("acme", "dsh-alpha", async () => new Response(pkt, { status: 200 }), 1000);
  assert.equal(ok.kind, "ok");
  if (ok.kind === "ok") assert.equal(ok.commit, HEAD);
  const missing = await fetchGitHead("acme", "gone", async () => new Response("nope", { status: 404 }), 1000);
  assert.equal(missing.kind, "missing");
  const failed = await fetchGitHead("acme", "boom", async () => new Response("x", { status: 500 }), 1000);
  assert.equal(failed.kind, "error");
  const noHead = await fetchGitHead("acme", "empty", async () => new Response("001e# service=git-upload-pack\n0000", { status: 200 }), 1000);
  assert.equal(noHead.kind, "error");
  const thrown = await fetchGitHead("acme", "net", async () => { throw new Error("socket closed"); }, 1000);
  assert.equal(thrown.kind, "error");
});

test("fetchNpm reads dist-tags.latest and its publish time", async () => {
  const ok = await fetchNpm("@acme/dsh-alpha", async () => new Response(packument("@acme/dsh-alpha", "1.2.3", "2026-10-11T08:00:00.000Z"), { status: 200 }), 1000);
  assert.equal(ok.kind, "ok");
  if (ok.kind === "ok") {
    assert.equal(ok.info.name, "@acme/dsh-alpha");
    assert.equal(ok.info.latestVersion, "1.2.3");
    assert.equal(ok.info.publishedAt, Math.floor(Date.parse("2026-10-11T08:00:00.000Z") / 1000));
    assert.equal(ok.info.enginesDsh, ">=0.4.0-0");
  }
  const missing = await fetchNpm("gone", async () => new Response("", { status: 404 }), 1000);
  assert.equal(missing.kind, "missing");
  const broken = await fetchNpm("bad", async () => new Response("not json", { status: 200 }), 1000);
  assert.equal(broken.kind, "error");
});

test("fetchRawPackage validates root package.json fields", async () => {
  const pkg = JSON.stringify({ name: "dsh-alpha", version: "1.2.3", engines: { dsh: ">=0.4.0" } });
  const ok = await fetchRawPackage("acme", "dsh-alpha", async () => new Response(pkg, { status: 200 }), 1000);
  assert.equal(ok.kind, "ok");
  if (ok.kind === "ok") {
    assert.equal(ok.pkg.name, "dsh-alpha");
    assert.equal(ok.pkg.version, "1.2.3");
    assert.equal(ok.pkg.enginesDsh, ">=0.4.0");
  }
  const missing = await fetchRawPackage("acme", "gone", async () => new Response("404: Not Found", { status: 404 }), 1000);
  assert.equal(missing.kind, "missing");
  const invalid = await fetchRawPackage("acme", "bad", async () => new Response("<html>", { status: 200 }), 1000);
  assert.equal(invalid.kind, "missing");
});

test("fetchCandidate resolves a new entry via raw package.json + git refs + npm", async () => {
  const fetchImpl = mockFetch({
    "https://raw.githubusercontent.com/acme/dsh-alpha/HEAD/package.json": () => new Response(JSON.stringify({ name: "@acme/dsh-alpha", version: "1.2.3", engines: { dsh: ">=0.4.0-0" } }), { status: 200 }),
    "https://github.com/acme/dsh-alpha.git/info/refs": () => new Response(pkt, { status: 200 }),
    "https://registry.npmjs.org/%40acme%2Fdsh-alpha": () => new Response(packument("@acme/dsh-alpha", "1.2.3", "2026-10-11T08:00:00.000Z"), { status: 200 }),
  });
  const candidate = await fetchCandidate({ slug: "alpha", owner: "acme", name: "dsh-alpha" }, null, fetchImpl, 1000);
  assert.equal(candidate.ok, true);
  assert.equal(candidate.repoUrl, "https://github.com/acme/dsh-alpha");
  assert.equal(candidate.head, HEAD);
  assert.equal(candidate.pkg?.name, "@acme/dsh-alpha");
  assert.equal(candidate.npmByPkg?.latestVersion, "1.2.3");
});

test("fetchCandidate for an existing real record only asks npm by its existing name first", async () => {
  const fetchImpl = mockFetch({
    "https://registry.npmjs.org/%40acme%2Fdsh-alpha": () => new Response(packument("@acme/dsh-alpha", "1.3.0", "2026-11-01T00:00:00.000Z"), { status: 200 }),
  });
  const candidate = await fetchCandidate({ slug: "alpha", owner: "acme", name: "dsh-alpha" }, "@acme/dsh-alpha", fetchImpl, 1000);
  assert.equal(candidate.ok, true);
  assert.equal(candidate.npmByExisting?.latestVersion, "1.3.0");
  assert.equal(candidate.head, null);
  assert.equal(candidate.pkg, null);
});

test("fetchCandidate falls back to repo metadata when an existing name is not on npm", async () => {
  const fetchImpl = mockFetch({
    "https://registry.npmjs.org/gone": () => new Response("", { status: 404 }),
    "https://raw.githubusercontent.com/acme/gone/HEAD/package.json": () => new Response(JSON.stringify({ name: "dsh-gone", version: "0.2.0" }), { status: 200 }),
    "https://github.com/acme/gone.git/info/refs": () => new Response(pkt, { status: 200 }),
  });
  const candidate = await fetchCandidate({ slug: "gone", owner: "acme", name: "gone" }, "dsh-gone", fetchImpl, 1000);
  assert.equal(candidate.ok, true);
  assert.equal(candidate.npmByExisting, null);
  assert.equal(candidate.pkg?.name, "dsh-gone");
  assert.equal(candidate.head, HEAD);
});

test("fetchCandidate marks network failures as not ok (record must be kept)", async () => {
  const fetchImpl: FetchLike = async () => { throw new Error("TLS closed"); };
  const candidate = await fetchCandidate({ slug: "x", owner: "acme", name: "x" }, null, fetchImpl, 1000);
  assert.equal(candidate.ok, false);
  assert.match(candidate.error ?? "", /TLS closed/);
});

test("syntheticName sanitizes slugs and avoids collisions", () => {
  assert.equal(syntheticName("dsh-Go"), "@dsh-site/dsh-go");
  assert.equal(syntheticName("My Weird Slug!!"), "@dsh-site/my-weird-slug--");
  const taken = new Set(["@dsh-site/x", "@dsh-site/x-2"]);
  assert.equal(syntheticName("x", taken), "@dsh-site/x-3");
});

function baseCandidate(over: Partial<EnrichmentCandidate> = {}): EnrichmentCandidate {
  return { slug: "alpha", repoUrl: "https://github.com/acme/dsh-alpha", ok: true, warnings: [], head: HEAD, headMissing: false, pkg: null, pkgMissing: true, npmByPkg: null, npmByExisting: null, ...over };
}

test("mergeCandidate upgrades a missing entry to a real npm record", () => {
  const candidate = baseCandidate({ pkg: { name: "@acme/dsh-alpha", version: "1.2.3", enginesDsh: ">=0.4.0" }, pkgMissing: false, npmByPkg: { name: "@acme/dsh-alpha", latestVersion: "1.2.3", publishedAt: 1791446400, enginesDsh: ">=0.4.0" } });
  const out = mergeCandidate(candidate, null, false, new Set());
  assert.equal(out.synthetic, false);
  assert.equal(out.changed, true);
  assert.equal(out.record?.name, "@acme/dsh-alpha");
  assert.equal(out.record?.npmPublishedAt, 1791446400);
  assert.deepEqual(out.record?.versions[0].source, { type: "npm" });
  assert.equal(out.record?.versions[0].version, "1.2.3");
  assert.equal(out.record?.versions[0].publishTimestamp, 1791446400);
});

test("mergeCandidate builds a real git record from package.json when npm has no such package", () => {
  const candidate = baseCandidate({ pkg: { name: "dsh-alpha", version: "1.0.0" }, pkgMissing: false });
  const out = mergeCandidate(candidate, null, false, new Set());
  assert.equal(out.synthetic, false);
  assert.equal(out.record?.name, "dsh-alpha");
  assert.equal(out.record?.versions[0].version, "1.0.0");
  assert.deepEqual(out.record?.versions[0].source, { type: "git", url: "https://github.com/acme/dsh-alpha", commit: HEAD });
});

test("mergeCandidate keeps a synthetic name when the repo has no usable package.json", () => {
  const candidate = baseCandidate({ pkg: null, pkgMissing: true });
  const out = mergeCandidate(candidate, null, false, new Set());
  assert.equal(out.synthetic, true);
  assert.equal(out.record?.name, "@dsh-site/alpha");
  assert.equal(out.record?.versions[0].version, "0.0.0");
  assert.equal(out.record?.versions[0].source.type, "git");
  if (out.record?.versions[0].source.type === "git") assert.equal(out.record.versions[0].source.commit, HEAD);
});

test("mergeCandidate avoids package-name collisions by falling back to a synthetic name", () => {
  const taken = new Set(["@acme/dsh-alpha"]);
  const candidate = baseCandidate({ pkg: { name: "@acme/dsh-alpha", version: "1.2.3" }, pkgMissing: false, npmByPkg: { name: "@acme/dsh-alpha", latestVersion: "1.2.3", publishedAt: 1791446400 } });
  const out = mergeCandidate(candidate, null, false, taken);
  assert.equal(out.synthetic, true);
  assert.equal(out.record?.name, "@dsh-site/alpha");
  assert.equal(out.record?.versions[0].version, "1.2.3");
});

const realNpmExisting: EnrichmentRecord = {
  name: "@acme/dsh-alpha",
  npmPublishedAt: 100,
  repository: { url: "https://github.com/acme/dsh-alpha" },
  versions: [{ version: "1.0.0", publishTimestamp: 100, source: { type: "npm" } }],
};

test("mergeCandidate adds a newer npm version to an existing real record without downgrading it", () => {
  const candidate = baseCandidate({ npmByExisting: { name: "@acme/dsh-alpha", latestVersion: "1.1.0", publishedAt: 200 } });
  const out = mergeCandidate(candidate, realNpmExisting, false, new Set());
  assert.equal(out.synthetic, false);
  assert.equal(out.changed, true);
  assert.equal(out.record?.name, "@acme/dsh-alpha");
  assert.equal(out.record?.npmPublishedAt, 200);
  assert.deepEqual(out.record?.versions.map((v) => v.version).sort(), ["1.0.0", "1.1.0"]);
  // original object is untouched
  assert.equal(realNpmExisting.versions.length, 1);
  assert.equal(realNpmExisting.npmPublishedAt, 100);
});

test("mergeCandidate never downgrades a real record when the candidate is synthetic", () => {
  const out = mergeCandidate(baseCandidate(), realNpmExisting, false, new Set());
  assert.equal(out.synthetic, false);
  assert.equal(out.changed, false);
  assert.deepEqual(out.record, realNpmExisting);
});

test("mergeCandidate keeps existing record unchanged on network failure", () => {
  const failed = baseCandidate({ ok: false, error: "TLS closed" });
  const out = mergeCandidate(failed, realNpmExisting, false, new Set());
  assert.equal(out.changed, false);
  assert.deepEqual(out.record, realNpmExisting);
});

test("mergeCandidate updates a real git record only when package.json name matches", () => {
  const existing: EnrichmentRecord = {
    name: "dsh-alpha",
    repository: { url: "https://github.com/acme/dsh-alpha" },
    versions: [{ version: "1.0.0", publishTimestamp: 100, source: { type: "git", url: "https://github.com/acme/dsh-alpha", commit: "a".repeat(40) } }],
  };
  const matching = baseCandidate({ pkg: { name: "dsh-alpha", version: "1.1.0" }, pkgMissing: false });
  const out = mergeCandidate(matching, existing, false, new Set());
  assert.equal(out.changed, true);
  assert.equal(out.record?.versions.length, 2);
  const v11 = out.record?.versions.find((v) => v.version === "1.1.0");
  assert.deepEqual(v11?.source, { type: "git", url: "https://github.com/acme/dsh-alpha", commit: HEAD });
  const different = baseCandidate({ pkg: { name: "monorepo-root", version: "9.9.9" }, pkgMissing: false });
  const kept = mergeCandidate(different, existing, false, new Set());
  assert.equal(kept.changed, false);
  assert.deepEqual(kept.record, existing);
});

test("seed index is a valid format-1 index and derives 693 records", () => {
  const parsed = parseMarketIndex(seedIndex, "https://dshplugins.yegetables.dpdns.org/index.json");
  assert.equal(parsed.plugins.length, 693);
  const records = seedRecordsFromIndex(seedIndex);
  assert.equal(records.length, 693);
  assert.equal(records.filter((r) => r.synthetic).length, 83);
  assert.equal(records.filter((r) => typeof r.record.npmPublishedAt === "number").length, 442);
  const first = records.find((r) => r.slug === "modlens");
  assert.equal(first?.record.name, "@liustack/modlens");
  assert.equal(first?.record.versions.length, 2);
  assert.equal(extractSlugFromHomepage("https://deepseek-harness-plugin.com/zh-CN/plugins/foo%20bar/"), "foo bar");
  assert.equal(extractSlugFromHomepage("https://example.test/"), null);
});

test("rebuilt index from seed records stays valid and identical in plugin count", () => {
  const records = seedRecordsFromIndex(seedIndex);
  const bySlug: Record<string, EnrichmentRecord> = {};
  for (const entry of records) bySlug[entry.slug] = entry.record;
  // 用种子索引反推最小站点数组，验证 buildIndex 能完整重建 693 条并保持图标/星标/npm 日期
  const site = seedIndex.plugins.map((plugin) => {
    const slug = extractSlugFromHomepage(plugin.homepage ?? "") ?? "";
    const added = new Date(plugin.versions[0]?.publishTimestamp ? plugin.versions[0].publishTimestamp * 1000 : 0).toISOString().slice(0, 10);
    return { slug, name: plugin.title ?? plugin.name, owner: plugin.author ?? "", stars: plugin.metadata.sortKeys.github_stars_asc, category: plugin.metadata.category, kind: "plugin", featured: plugin.metadata.labels?.includes("featured") ? 1 : 0, addedAt: added, desc: "" };
  });
  const { index, stats } = buildIndex(site, { generatedAt: "test", sources: [], bySlug });
  assert.equal(index.plugins.length, 693);
  assert.equal(stats.skippedNoEnrichment, 0);
  assert.equal(index.plugins.filter((p) => p.icon).length, 693);
  assert.equal(new Set(index.plugins.map((p) => p.name)).size, 693);
  assert.equal(parseMarketIndex(index, "https://dshplugins.yegetables.dpdns.org/index.json").plugins.length, 693);
});
