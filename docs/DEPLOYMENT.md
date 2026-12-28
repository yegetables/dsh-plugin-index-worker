# 部署指南

本项目是一个 `cf` 项目（根目录的 `cloudflare.config.ts` + `package.json` 中的 `cf` 依赖），不包含 Wrangler 配置文件，也不包含任何个人域名、路由或账号资源 ID。

## 方式一：一键部署（Deploy to Cloudflare 按钮）

点击 README 顶部的 **Deploy to Cloudflare** 按钮，或直接打开：

`https://deploy.workers.cloudflare.com/?url=https://github.com/yegetables/dsh-plugin-index-worker`

Cloudflare 会：

1. 将仓库克隆到你的 GitHub 账号；
2. 识别为 `cf` 项目，自动填入构建命令 `npx cf build` 与部署命令 `npx cf deploy --prebuilt`；
3. 创建 Worker；`cloudflare.config.ts` 中的 `INDEX_KV: bindings.kv()` 没有资源 ID，`cf deploy` 会在首次部署时自动创建并绑定 KV namespace；
4. 完成部署。

部署过程中不需要填写环境变量、密钥或 KV ID；`SOURCE_URL` 与 `SITE_BASE_URL` 是写死在模板里的纯文本变量。

部署完成后，默认索引地址为：

`https://<你的 Worker 名>.<你的 workers.dev 子域>.workers.dev/index.json`

（根路径 `/` 等价）。在 DSH 的 **插件 → 发现 → 添加索引源** 中填入该地址即可。

## 方式二：手动部署（cf CLI）

要求：Node.js ≥ 22.19（`cf` 的要求）、本机有 Cloudflare 账号。

```sh
npm install
npm run deploy
```

- 首次 `cf deploy` 会自动为 `bindings.kv()` 创建 KV namespace 并回写配置/复用；
- 若使用已有 namespace，可在 `cloudflare.config.ts` 中改为 `bindings.kv({ id: "<你的 KV namespace ID>" })`；
- 本地开发：`npm run dev`（`cf dev`，本地模拟 KV）。

### 手动用 Workers API 上传（备查）

如果自行打包并用 Workers API 上传，metadata 只需要：

- 两个纯文本绑定：`SOURCE_URL=https://deepseek-harness-plugin.com/zh-CN/plugin-data.json`、`SITE_BASE_URL=https://deepseek-harness-plugin.com/zh-CN/plugins/`；
- 一个 KV 绑定：`{ "type": "kv_namespace", "name": "INDEX_KV", "namespace_id": "<你的 namespace id>" }`；
- 不需要任何 Durable Object 绑定或迁移。

## 自定义域名（可选）

部署后默认使用 `*.workers.dev` 地址即可。若想使用自己的域名，推荐在 Cloudflare 面板为该 Worker 添加 Workers Custom Domain（例如 `dshplugins.example.com`）；随后把 DSH 索引源改为 `https://dshplugins.example.com/index.json`。若使用 DNS CNAME + Worker Route，请确保请求真正经过该 Worker 所在 zone 的代理，具体取决于你的 DNS/CDN 配置。

## 验证部署

```sh
curl -sS https://<你的地址>/status
curl -sS https://<你的地址>/index.json | head -c 300
```

- 首次访问 `/index.json` 返回内置种子（`x-index-seed: true`、`x-index-stale: true`），同时在后台刷新；几秒后再查 `/status`，应看到 `seed: false`、`stale: false`、`pluginCount: 693`、`totalRefreshes: 1`、`consecutiveFailures: 0`、`policy.storage: "workers-kv"`。
- KV 中应出现 `index.json`、`meta.json`、`records.json` 三个键。

## 关于并发与 KV 一致性

Workers KV 是最终一致的，没有原子 CAS。同一 isolate 的并发由模块级 `inflight` 合并；跨 isolate 通过写入 `meta.json` 的租约（`refreshStartedAt` + `claimToken`）后短暂等待再复核来防重：同一 location 下通常只有一个请求胜出，跨 colo 极端同时过期时可能重复刷新。如果你需要严格全局单飞，需要改用 Durable Object 等强一致协调层。
