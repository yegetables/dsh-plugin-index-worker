import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// 通用模板配置：不包含个人域名、路由或账号资源 ID。
// Deploy to Cloudflare / cf deploy 会自动创建并绑定 KV namespace（INDEX_KV）。
export default defineConfig({
  worker: {
    name: "dsh-plugin-index-worker",
    compatibilityDate: "2026-12-28",
    entrypoint,
    env: {
      SOURCE_URL: bindings.text("https://deepseek-harness-plugin.com/zh-CN/plugin-data.json"),
      SITE_BASE_URL: bindings.text("https://deepseek-harness-plugin.com/zh-CN/plugins/"),
      INDEX_KV: bindings.kv(),
    },
    observability: { enabled: true, traces: { enabled: true } },
  },
});
