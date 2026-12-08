import type { spawn } from "node:child_process";

/** 等待子进程退出，或最多等待 2 秒；供测试清理在删除临时目录前调用。 */
export async function waitChildExit(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 2_000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}
