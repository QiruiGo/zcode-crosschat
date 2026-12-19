/** v0.10.10-05：isSameTerminalReport 的 23 条判定分支直测。 */
import { describe, expect, it } from "vitest";
import { isSameTerminalReport, type ReportArgs } from "./tools-tasks.js";
import { makeTask, newTeamState } from "../core/teamstate.js";
import type { Task } from "../core/types.js";

function task(status: "completed" | "failed" | "cancelled" = "completed"): Task {
  const team = newTeamState({ teamId: "default", founderKey: "a", now: 0 });
  const value = makeTask(team, { title: "t", prompt: "p", createdBy: "a" });
  value.status = status;
  value.assignee = "b";
  value.attemptId = "att-1";
  value.result = status === "completed" ? "done" : null;
  value.error = status === "failed" ? "why" : null;
  value.evidence = [{ path: "e.txt", sha256: "ab".repeat(32), note: "" }];
  return value;
}

const base: ReportArgs = { taskId: "t1", status: "completed", attemptId: "att-1", result: "done", evidence: [{ path: "e.txt" }] };
const args = (overrides: Partial<ReportArgs> = {}): ReportArgs => ({ ...base, ...overrides });
const hash = "ab".repeat(32);

type Case = {
  name: string;
  clause: string;
  value: () => Task;
  request: () => ReportArgs;
  from?: string;
  expected: boolean;
};

const cases: Case[] = [
  // §2.2-5：completed 且 status 相同、尝试号与属主相同、result/evidence 相同 → 同报。
  { name: "completed 同内容", clause: "completed、状态/尝试号/属主相同且内容一致", value: () => task(), request: () => args(), expected: true },
  // §2.2-5：显式 sha256 去空白转小写后与板面相同；null/空声明视为未声明。
  { name: "sha256 小写", clause: "显式摘要规范化后与板面相同", value: () => task(), request: () => args({ evidence: [{ path: "e.txt", sha256: hash }] }), expected: true },
  { name: "sha256 大写加空白", clause: "显式摘要去首尾空白并转小写", value: () => task(), request: () => args({ evidence: [{ path: "e.txt", sha256: `  ${hash.toUpperCase()} ` }] }), expected: true },
  { name: "sha256 null", clause: "null 声明不参与摘要比较", value: () => task(), request: () => args({ evidence: [{ path: "e.txt", sha256: null }] }), expected: true },
  { name: "sha256 不同", clause: "显式摘要与板面不同则不是同报", value: () => task(), request: () => args({ evidence: [{ path: "e.txt", sha256: "0".repeat(64) }] }), expected: false },
  // §2.2-5：证据说明经 sanitizeEvidenceNote 规范化后逐条比较。
  { name: "证据说明不同", clause: "证据说明规范化后仍不同", value: () => task(), request: () => args({ evidence: [{ path: "e.txt", note: "different" }] }), expected: false },
  { name: "证据条数不同", clause: "证据条数必须相同", value: () => task(), request: () => args({ evidence: [] }), expected: false },
  { name: "证据省略", clause: "省略 evidence 表示沿用板面", value: () => task(), request: () => ({ taskId: "t1", status: "completed", attemptId: "att-1" }), expected: true },
  // §2.2-5：result 省略沿用板面，提供时逐字相等。
  { name: "result 省略", clause: "省略 result 表示沿用板面", value: () => task(), request: () => ({ taskId: "t1", status: "completed", attemptId: "att-1", evidence: [{ path: "e.txt" }] }), expected: true },
  { name: "result 尾空白不同", clause: "result 逐字相等，不做 trim", value: () => task(), request: () => args({ result: "done " }), expected: false },
  // §2.2-5：status 相同、attemptId 非空且相等、回报者是当前属主。
  { name: "status 不同", clause: "本次 status 必须与任务终态相同", value: () => task(), request: () => args({ status: "failed" }), expected: false },
  { name: "attemptId 空串", clause: "attemptId 必须非空", value: () => task(), request: () => args({ attemptId: "" }), expected: false },
  { name: "attemptId 省略", clause: "attemptId 必须非空且等于当前尝试号", value: () => task(), request: () => ({ taskId: "t1", status: "completed" } as ReportArgs), expected: false },
  { name: "非属主", clause: "回报者必须是当前属主", value: () => task(), request: () => args(), from: "c", expected: false },
  { name: "属主为空", clause: "回报者必须是当前属主", value: () => ({ ...task(), assignee: null }), request: () => args(), expected: false },
  { name: "cancelled 不适用", clause: "只接受 completed/failed 终态", value: () => task("cancelled"), request: () => args({ status: "cancelled" } as unknown as Partial<ReportArgs>), expected: false },
  // §2.2-5：证据逐条比较，顺序与路径均相同。
  { name: "两条证据顺序颠倒", clause: "证据顺序必须相同", value: () => { const value = task(); value.evidence = [{ path: "a.txt", sha256: "1".repeat(64), note: "" }, { path: "b.txt", sha256: "2".repeat(64), note: "" }]; return value; }, request: () => args({ evidence: [{ path: "b.txt" }, { path: "a.txt" }] }), expected: false },
  { name: "两条证据同序", clause: "证据同序且路径相同", value: () => { const value = task(); value.evidence = [{ path: "a.txt", sha256: "1".repeat(64), note: "" }, { path: "b.txt", sha256: "2".repeat(64), note: "" }]; return value; }, request: () => args({ evidence: [{ path: "a.txt" }, { path: "b.txt" }] }), expected: true },
  // §2.2-5：failed 同样比较 error；多带与板面不符的 result 不是同报。
  { name: "failed 同内容", clause: "failed 的 error/attempt/属主相同", value: () => task("failed"), request: () => ({ taskId: "t1", status: "failed", attemptId: "att-1", error: "why", evidence: [{ path: "e.txt" }] }), expected: true },
  { name: "failed error 不同", clause: "error 提供时必须逐字相等", value: () => task("failed"), request: () => ({ taskId: "t1", status: "failed", attemptId: "att-1", error: "other", evidence: [{ path: "e.txt" }] }), expected: false },
  { name: "failed error 省略", clause: "省略 error 表示沿用板面", value: () => task("failed"), request: () => ({ taskId: "t1", status: "failed", attemptId: "att-1", evidence: [{ path: "e.txt" }] }), expected: true },
  { name: "failed 多带 result", clause: "result 与板面持久值不同则不是同报", value: () => task("failed"), request: () => ({ taskId: "t1", status: "failed", attemptId: "att-1", result: "extra", evidence: [{ path: "e.txt" }] }), expected: false },
  { name: "failed 空证据数组", clause: "板面空证据与显式空数组相同", value: () => ({ ...task("failed"), evidence: [] }), request: () => ({ taskId: "t1", status: "failed", attemptId: "att-1", error: "why", evidence: [] }), expected: true },
];

describe("v0.10.10-05 同终态重报判定", () => {
  it.each(cases)("$name（$clause）", ({ value, request, from, expected }) => {
    expect(isSameTerminalReport(value(), request(), from ?? "b")).toBe(expected);
  });
});
