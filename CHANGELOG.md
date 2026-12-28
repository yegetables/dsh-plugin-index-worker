# Changelog

## [1.0.0] - 2026-12-29

### Added

- 访问触发的动态 DSH format 1 插件索引（Worker + Workers KV）
- TTL 12h、stale-while-revalidate、失败指数退避、缓存永不为空（内置 v8 种子）
- 自动跟随站点 `plugin-data.json`，自动从 GitHub / npm 补齐安装元数据与 npm 发布日期
- `/status`、`/health` 只读状态端点，ETag / `If-None-Match` 304，HEAD 支持
- Deploy to Cloudflare 一键部署按钮、`cf deploy` 手动部署、通用无个人配置模板
- 26 个单元测试、TypeScript 类型检查、GitHub Actions CI、Issue/PR 模板与社区文档
- MIT + No Capture License (MITNC-1.1)

### Notes

- KV 为最终一致存储；跨 colo 极端并发下防重为尽力而为，严格全局单飞需改用 Durable Object 等强一致协调层。
