// 单进程顺序执行全部测试文件：直接运行 node:test 测试文件，测试在本进程内注册并执行，失败时退出码非 0。
for (const file of ["build.test.ts", "policy.test.ts", "enrich.test.ts"]) {
  await import(new URL("./" + file, import.meta.url));
}
