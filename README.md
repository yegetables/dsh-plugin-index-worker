<div align="center">
  <h1><b>dsh-plugin-index-worker</b></h1>
  <h5><i>DSH Plugin Index · 访问触发的动态插件索引</i></h5>
  <p><b>把 <a href="https://deepseek-harness-plugin.com/">deepseek-harness-plugin.com</a> 的社区插件目录转换为 DSH「发现」页可用的 format 1 索引，运行在你自己的 Cloudflare Worker 上。</b><br/>也可以直接使用作者维护的公共索引，或一键部署自己的实例。</p>

  <br>

<p style="display: flex; align-items: center; gap: 10px; justify-content: center;">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/yegetables/dsh-plugin-index-worker">
    <img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare Workers" style="height: 32px;"/>
  </a>
</p>

  <p>
    <a href="https://github.com/yegetables/dsh-plugin-index-worker/actions/workflows/ci.yml"><img src="https://github.com/yegetables/dsh-plugin-index-worker/actions/workflows/ci.yml/badge.svg" alt="CI"/></a>
    <a href="https://github.com/yegetables/dsh-plugin-index-worker/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.1-red.svg" alt="License: MITNC-1.1"/></a>
  </p>
</div>

## 🌐 公共索引（开箱即用）

不想自己部署？可以直接使用作者维护的公开索引：在 DSH → **插件 → 发现 → 添加索引源** 中填入：

```text
https://dshplugins.yegetables.dpdns.org/index.json
```

- 状态页：`https://dshplugins.yegetables.dpdns.org/status`（查看构建时间、插件数、缓存新鲜度与刷新状态）
- 该实例使用 Cloudflare Workers + Workers KV，收录 693 个站点条目（35 个精选），访问时自动检查 12h 缓存过期并后台刷新。
- 它由作者账号维护，可用性取决于作者的实例；如果希望长期稳定或自定义数据，请按下方方式部署一份自己的。

## 🚀 Quick Start

### One-Click Deployment

- 点击上方 **Deploy to Cloudflare** 按钮，按页面提示完成：Cloudflare 会把仓库克隆到你的 GitHub、创建 Worker，并**自动创建并绑定 KV namespace**（`INDEX_KV`）。
- 不需要 KV ID、数据库、密钥或任何环境变量，也不需要手动配置 Cron。
- 部署完成后，索引地址为：
  `https://<你的 Worker 名>.<你的 workers.dev 子域>.workers.dev/index.json`（根路径 `/` 等价）。
- 打开 DSH → **插件 → 发现 → 添加索引源**，粘贴这个地址即可。
- 可选：在 Cloudflare 面板为该 Worker 绑定自定义域名（Workers Custom Domain），路径不变。

### Manual Deployment

```sh
npm install
npm run deploy   # cf deploy；首次部署会自动创建并绑定 KV namespace
npm run dev      # cf dev（本地开发）
```

### Fork 后部署

如果你想自己维护一份 fork：

1. 点击本仓库右上角 **Fork**；
2. 任选一种方式部署：
   - **一键按钮**：把你 fork 中 README 顶部的按钮链接/`docs/DEPLOYMENT.md` 的 URL 换成你的 fork 地址后点击；
   - **Cloudflare Dashboard**：Workers & Pages → 连接 Git 仓库 → 选择你的 fork；构建命令 `npx cf build`，部署命令 `npx cf deploy --prebuilt`；
   - **本地**：`git clone <你的 fork>` → `npm install` → `npm run deploy`（`cf deploy`）；
3. 默认无需改任何配置即可部署；KV namespace（`INDEX_KV`）会自动创建并绑定。想改 Worker 名可修改 `cloudflare.config.ts` 的 `worker.name`，或直接在部署页面填写。

详细部署方式、自定义域名与排查见 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)。

## ✨ Features

- **访问触发，无访问不刷新**：TTL 12 小时；没有 Cron、Alarm 或定时任务。
- **stale-while-revalidate**：缓存过期时立即返回旧缓存，同一请求通过 `ctx.waitUntil()` 在后台刷新，不阻塞响应。
- **缓存永不为空**：首次访问以内置 v8 种子（693 条）初始化；刷新结果为空或数量骤降超过 50% 时拒绝覆盖。
- **并发防重**：同 isolate 并发由 `inflight` 合并；跨 isolate 用 KV 租约 `claimToken` 复核（**尽力而为**：KV 最终一致、无原子 CAS，跨 colo 极端并发下可能重复刷新，见下文说明）。
- **失败退避**：刷新失败保留旧缓存并按指数退避（60s 起、上限 6h、50%–100% 抖动）；退避窗口内只返回旧缓存，窗口过后的首次访问重试。
- **全自动数据**：自动跟随站点条目增删与展示字段，并自动从 GitHub / npm 补齐安装元数据与真实 npm 发布日期，无需手工维护数据。
- **与原站对齐**：分类顺序与中文名、精选标签、星标数、图标与四种排序映射均按站点原版。

## 🧭 How it works

- Worker `fetch`（`src/index.ts`）通过 `INDEX_KV` 绑定读写 Workers KV：
  - `meta.json`：索引元数据（`builtAt`、`etag`、插件数、统计）+ 刷新租约 / 失败退避状态 + 补全统计；
  - `index.json`：生成的 format 1 索引原文（约 500 KB）；
  - `records.json`：每个站点 slug 的安装元数据、合成标记与复检调度。
- 单次刷新流程：抓站点 `plugin-data.json` → 小批量自动补全/复检安装元数据（GitHub raw `package.json`、git refs HEAD commit、npm registry）→ 构建 format 1 索引 → 依次写回 `records.json`、`index.json`、`meta.json`（meta 最后写入）。
- 内置种子 `src/seed/v8-index.json` 来自 2026-12-28 的完整索引快照（693 条），只用于冷启动兜底。
- **关于 KV 一致性的说明**：Workers KV 是最终一致的，没有原子 CAS。本实现用「模块级 `inflight` + 写入 KV 租约后短暂等待并复核 `claimToken`」来减少重复刷新：同一 isolate 严格合并，同一 location 下通常只有一个请求胜出；跨 colo 且恰好同时命中过期缓存时无法 100% 互斥。如果你需要严格全局单飞，可把协调层换成 Durable Object（本仓库早期版本采用过该方案）。

## 📡 API

| 路径 | 行为 |
|---|---|
| `GET/HEAD /`、`/index.json` | 返回 DSH format 1 JSON；`Cache-Control: no-cache`；ETag / `If-None-Match` → 304；访问时检查 TTL 并触发后台刷新 |
| `GET/HEAD /health`、`/status` | 只读状态（`Cache-Control: no-store`，不触发刷新）：索引元数据、stale/age、刷新租约/退避/失败次数、上次补全统计、enrichment 统计、策略参数（`storage: workers-kv`） |
| 其他路径 | 404；非 GET/HEAD → 405 |

索引响应头：`etag`、`x-index-built-at`（种子时 `x-index-seed: true`）、`x-index-source-fetched-at`、`x-index-age-seconds`、`x-index-stale`、`x-index-refresh: triggered | in-progress | backoff | idle`。

## 🧩 Display & sorting

- 分类顺序、中文名、「精选」标签（`featured`）与站点一致。
- DSH 内置「默认顺序」：按 stars 降序（= 站点「最受欢迎」）；内置「发布时间」：使用站点 `addedAt`（= 站点「最新收录」）；另声明 `github_stars_asc`（星标低→高）与 `name_asc`（名称 A→Z）两个自定义排序键。内置两项文案固定，无法由索引改名。
- 卡片：`icon` 复用站点 og:image 规则 `https://opengraph.githubassets.com/dsh-<slug>/<owner>/<name>`；`description` 前缀 `★ <stars> · npm 发布 YYYY-MM-DD · 原描述`（无对应数据时省略）。
- **不保证可安装**：无法解析真实包名的条目使用合成名 `@dsh-site/<slug>`、版本 `0.0.0`、Git 源（解析到 HEAD 时用真实 commit，否则 40 个 0）；仓库 404 的条目也照站点展示。

## 🔄 Automatic metadata enrichment

刷新时 `src/enrich.ts` 最多处理 `ENRICH_BATCH=10` 条（并发 3、单次抓取超时 10s）：

- **候选顺序**：合成条目优先，其次最久未复检的到期真实条目；`nextCheckAt` 未到的跳过。
- **合成/缺失条目**：读取 `raw.githubusercontent.com/<owner>/<repo>/HEAD/package.json`；从 `github.com/<owner>/<repo>.git/info/refs?service=git-upload-pack` 开头几 KB 解析 HEAD commit；再用包名查 `registry.npmjs.org/<name>`。npm 存在则用 npm 源（最新版本 + 发布时间）；否则用同名 Git 源；都不行保持合成名。
- **已有真实记录**：先按现有包名查 npm registry，增量追加最新 npm 版本并更新 `npmPublishedAt`；不在 npm 时，仅当仓库 `package.json` 同名且 git HEAD 解析成功才更新/追加 Git 版本。不会降级为合成记录，网络失败保留旧记录。
- **唯一性**：真实包名与其他 slug 冲突时回退为合成名。
- **单条退避**：失败 10 分钟起步翻倍（上限 24h，±25%）；仍为合成名的条目 24h 起步翻倍（上限 7 天）复检；真实记录成功后 7 天复检。

## 🗂️ Project Structure

- `src/index.ts`：Worker fetch、KV 存取、访问触发刷新、并发认领与失败退避。
- `src/build.ts`：站点 + 元数据 → format 1 索引的纯转换逻辑。
- `src/enrich.ts`：GitHub raw / git refs / npm 抓取、解析、合成名与合并规则。
- `src/policy.ts`：TTL、租约、退避与状态转换纯函数。
- `src/seed.ts`、`src/seed/v8-index.json`：冷启动种子及反推的元数据。
- `cloudflare.config.ts`：Worker 与 `INDEX_KV` KV 绑定声明（无个人域名、路由或资源 ID）。
- `test/`：26 个单元测试（构建校验、缓存策略、自动补齐与种子重建）。

## 🧪 Development

```sh
npm install
npm test         # 26 个单元测试
npm run typecheck
npm run dev      # cf dev
npm run build    # cf build
npm run deploy   # cf deploy
```

## 🤝 Contributing

Issues and Pull Requests are welcome to improve this project.

- 贡献指南：[CONTRIBUTING.md](CONTRIBUTING.md)
- 安全策略：[SECURITY.md](SECURITY.md)
- 行为准则：[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- 变更日志：[CHANGELOG.md](CHANGELOG.md)

## 📄 License

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/MITNC/mitnc)

This project is licensed under the **MIT + No Capture License (MITNC-1.1)** — see the [LICENSE](LICENSE) file for details.

> `NC` 指 **No Capture**，不是 Creative Commons 的“非商业使用”。除 LICENSE 中定义的 Excluded Party 外，任何人（含商业用途、fork、转售）均获得 MIT 式的使用、复制、修改、合并、发布、分发、再许可与销售权利。

## ⚠️ Disclaimer

- 上游数据来自独立第三方社区目录 deepseek-harness-plugin.com，与本项目、DeepSeek、幻方均无关联；数据与展示以原站为准。
- 索引仅还原原网站的展示与来源信息，不保证其中条目一定能安装或可用；由此产生的任何问题由使用者自行承担。
