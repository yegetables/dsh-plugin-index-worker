# Contributing

感谢愿意改进 `dsh-plugin-index-worker`！

## 开发环境

- Node.js ≥ 22.19（与 `cf` 要求一致）
- 本地安装依赖（不要装到全局）：`npm install`
- 本地运行：`npm run dev`（`cf dev`，本地模拟 KV）

## 提交前检查

```sh
npm run typecheck
npm test
```

- 测试共 26 个，全部通过才可提交 PR；CI 会在 GitHub Actions 中执行同样的检查。
- 涉及缓存策略（TTL/租约/退避）的改动请同步更新 `test/policy.test.ts`。
- 涉及展示/补全规则的改动请同步更新 `test/build.test.ts` 或 `test/enrich.test.ts`。
- 涉及部署方式、环境变量或 KV 键布局的改动请同步更新 `README.md` 与 `docs/DEPLOYMENT.md`。

## 代码约定

- 纯函数逻辑优先放在 `src/policy.ts`、`src/enrich.ts`、`src/build.ts`，便于单测；网络与 KV 存取集中在 `src/index.ts`。
- 注释与文档使用简体中文；代码标识符用英文。
- 不要提交个人域名、Cloudflare 账号 ID、KV namespace ID、路由或任何密钥（`cloudflare.config.ts` 必须是通用模板配置）。
- 提交信息建议采用 Conventional Commits（如 `fix: ...`、`feat: ...`、`docs: ...`）。

## Pull Request

- 每个 PR 聚焦一个改动；在描述里说明动机、影响与验证方式。
- 使用仓库的 PR 模板填写检查清单；如涉及界面/行为变化，可附截图或示例响应。

## 数据与上游

- 上游数据来自第三方社区目录 deepseek-harness-plugin.com，本项目只做格式转换与元数据自动补齐；不要为某个具体插件提交手工数据修正表。
- 任何可能影响安装来源准确性的规则改动，请在 PR 中说明取舍。
