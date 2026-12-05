/**
 * 测试 worker 启动时剥掉宿主注入的工作区与会话变量，避免钩子按 env 优先解析到真实状态根。
 * 需要验证该解析优先级的用例，必须在用例或子进程 env 中显式声明这些变量。
 */
const HOST_ENV_KEYS = [
  "ZCODE_PROJECT_DIR",
  "CLAUDE_PROJECT_DIR",
  "CLAUDE_SESSION_ID",
] as const;

for (const key of HOST_ENV_KEYS) {
  delete process.env[key];
}
