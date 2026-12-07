/**
 * v0.10.7（N6 / P7）：上下文积压提醒文案的口径测试。
 *
 * 旧文案建议「先 xc_team checkpoint 落盘」——但 checkpoint 只含未读索引（≤5 条、
 * 正文首行截 80 字符），照做清不掉邮箱积压。新口径：先 xc_read 消费未读（或
 * handoff 换新会话），再 checkpoint 落盘摘要，并明说 checkpoint 不搬走信箱全文。
 * 「不自动压缩 / XC_CONTEXT_NUDGE=0 可关」尾句保持不变（恒绿守护）。
 */
import { describe, expect, it } from "vitest";
import { renderContextNudgeLine } from "./checkpoint.js";

describe("v0.10.7 N6：renderContextNudgeLine 建议「先消费、再 checkpoint」", () => {
  it("先 xc_read({scope:\"inbox\"}) 后 xc_team checkpoint，且明说 checkpoint 不搬走信箱全文", () => {
    const line = renderContextNudgeLine({ bytes: 5 * 1024 * 1024, messages: 777 });
    const readIdx = line.indexOf('xc_read({scope:"inbox"})');
    const checkpointIdx = line.indexOf('xc_team({action:"checkpoint"})');
    expect(readIdx).toBeGreaterThanOrEqual(0);
    expect(checkpointIdx).toBeGreaterThanOrEqual(0);
    expect(readIdx).toBeLessThan(checkpointIdx);
    expect(line).toContain("不搬走信箱全文");
    expect(line).toContain("xc_read({scope:\"handoff\"})");
  });

  it("【恒绿】不自动压缩声明、可关 env、阈值事实与计数逐项保留", () => {
    const line = renderContextNudgeLine({ bytes: 5 * 1024 * 1024, messages: 777 });
    expect(line).toContain("不自动压缩");
    expect(line).toContain("XC_CONTEXT_NUDGE=0");
    expect(line).toContain("777 条");
    expect(line).toContain(`${5 * 1024 * 1024} 字节`);
    expect(line).toContain("xc_overview({view:\"status\"})");
  });
});
