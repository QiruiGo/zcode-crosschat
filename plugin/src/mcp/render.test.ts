/** M3/W4 render 单测：人可读一行摘要、任务板与 v0.2 全景（不触盘的纯函数部分）。 */
import { describe, expect, it } from "vitest";
import {
  renderClaim,
  renderDispatch,
  renderInbox,
  renderMessage,
  renderPanorama,
  renderRegister,
  renderReport,
  renderStatusTable,
  shortId,
  type PanoramaExtras,
  type StatusSnapshot,
} from "./render.js";

function snapshot(): StatusSnapshot {
  return {
    teamId: "default",
    generatedAt: 1762660000000,
    phase: "open",
    founderKey: "a",
    members: [
      { key: "a", sessionId: "sess-a", role: "peer", lastSeen: 1762659999000 },
      { key: "b", sessionId: "sess-b", role: "worker", lastSeen: 1762659998000 },
    ],
    tasks: [
      {
        id: "t1",
        title: "计算 17*23 并写盘",
        status: "completed",
        assignee: "b",
        attempt: 1,
        attemptId: "9f2c1a3b4d5e6f70",
        dependsOn: [],
        createdBy: "a",
        result: "391",
        error: null,
        evidenceCount: 1,
        updatedAt: 1762660001000,
      },
      {
        id: "t2",
        title: "另一件事\n带换行的长标题会折叠为空格并被截断处理",
        status: "in_progress",
        assignee: "a",
        attempt: 2,
        attemptId: null,
        dependsOn: ["t1"],
        createdBy: "a",
        result: null,
        error: null,
        evidenceCount: 0,
        updatedAt: 1762660002000,
      },
    ],
    unread: { a: 1, b: 0 },
  };
}

describe("render: 一行摘要", () => {
  it("shortId 取前 8 位", () => {
    expect(shortId("1234567890abcdef")).toBe("12345678");
    expect(shortId("short")).toBe("short");
  });

  it("register 行含名字/团队/花名册与告警", () => {
    const line = renderRegister("a", "sess-abcdef12", "default", snapshot().members, ["old lastSeen"]);
    expect(line).toContain("a (sess-abc");
    expect(line).toContain('team "default"');
    expect(line).toContain("a, b");
    expect(line).toContain("warnings: old lastSeen");
  });

  it("dispatch/report/message/inbox/claim 行格式与 dsh render 思路一致", () => {
    expect(renderDispatch("t1", "b", "mailbox")).toBe("Task t1 dispatched to b via mailbox.");
    expect(renderReport("t1", "completed", "a", "wake")).toBe(
      "Task t1 completed; receipt sent to a; wake back via wake.",
    );
    expect(renderReport("t2", "in_progress", null, "mailbox")).toContain("no receipt (non-terminal)");
    // v0.9.5（A4/V094-06）：duplicate 是去重命中不是投递——旧文案 "delivered via
    // duplicate" 失实；mailbox/wake 两态走 renderDeliveryOutcome 分流（A4 定向测试
    // 逐字断言见 render-v095-a4）。
    expect(renderMessage("1a2b3c4d5e6f", "a", "b", "duplicate")).toBe(
      "Message 1a2b3c4d a → b 未重发（已存在同文未读件，duplicate；pull 兜底可读）.",
    );
    expect(renderInbox(2, 1, 0)).toBe("Inbox: 2 message(s) consumed, 1 stale discarded, 0 unread remain.");
    // v0.10.7（N6/P4）：本次新丢弃为 0 时 stale 段缺席（计数口径见 core/mailbox.ts）。
    expect(renderInbox(2, 0, 0)).toBe("Inbox: 2 message(s) consumed, 0 unread remain.");
    expect(renderClaim("t1", 1, "9f2c1a3b4d5e6f70")).toBe("Task t1 claimed (attempt 1, attemptId 9f2c1a3b).");
  });
});

describe("render: 任务板", () => {
  it("含团队成员与未读数、任务六态/认领人/attempt 代数", () => {
    const text = renderStatusTable(snapshot());
    expect(text).toContain('Team "default" phase=open founder=a tasks=2');
    expect(text).toContain("a:1unread");
    expect(text).toContain("t1");
    expect(text).toContain("completed");
    expect(text).toContain("b");
    expect(text).toContain("1@9f2c1a3b");
    expect(text).toContain("391");
  });

  it("单行折叠多行标题且不出畸形容器", () => {
    const text = renderStatusTable(snapshot());
    const t2Line = text.split("\n").find((l) => l.startsWith("t2"));
    expect(t2Line).toBeDefined();
    expect(t2Line?.includes("\n")).toBe(false);
  });

  it("空任务列表显示 (none)", () => {
    const empty = { ...snapshot(), tasks: [], members: [] };
    const text = renderStatusTable(empty);
    expect(text).toContain("Tasks: (none)");
    expect(text).toContain("Members: (none)");
  });
});

// ---------------------------------------------------------------------------
// W4：v0.2 全景渲染（DESIGN-V0.2 §7.3.1）
// ---------------------------------------------------------------------------

/** v0.2 全景快照：v0.1.0 形状 + leadKey/dag/engine + 成员 state/openTaskId（§7.3.1 v2 JSON）。 */
function panoramaSnapshot(): StatusSnapshot & PanoramaExtras {
  return {
    ...snapshot(),
    leadKey: "a",
    dag: { t2: ["t1"], t3: ["t1", "t2"] },
    engine: { wakeEnabled: true, maxMembers: 8, inboundMode: "accept" },
    members: [
      { key: "a", sessionId: "sess-a", role: "peer", lastSeen: 1762659999000 },
      { key: "m1", sessionId: "sess-m1", role: "worker", lastSeen: 1762659998000, state: "ready", identity: "engine", openTaskId: "t2" },
      { key: "m2", sessionId: "sess-m2", role: "worker", lastSeen: 1762659997000, state: "ready", identity: "engine" },
      { key: "m3", sessionId: "sess-m3", role: "worker", lastSeen: 1762659996000, state: "provisioning", identity: "engine" },
      { key: "m4", sessionId: "sess-m4", role: "worker", lastSeen: 1762659995000, state: "removed", identity: "engine" },
    ],
    tasks: [
      ...snapshot().tasks,
      {
        id: "t3",
        title: "依赖 t1/t2 的汇总任务",
        status: "pending",
        assignee: null,
        attempt: 0,
        attemptId: null,
        dependsOn: ["t1", "t2"],
        createdBy: "a",
        result: null,
        error: null,
        evidenceCount: 0,
        updatedAt: 1762660003000,
      },
    ],
  };
}

describe("render: renderPanorama v2 全景（§7.3.1）", () => {
  it("首行含 lead/founder/tasks/members 计数；engine 行渲染三配置", () => {
    const text = renderPanorama(panoramaSnapshot());
    const first = text.split("\n")[0];
    expect(first).toContain('Team "default"');
    expect(first).toContain("lead=a");
    expect(first).toContain("founder=a");
    expect(first).toContain("tasks=3");
    expect(first).toContain("members=5");
    expect(text).toContain("Engine: wake=on maxMembers=8 inbound=accept");
  });

  it("入站模式存在来源时同步渲染，避免快照与运行时口径看起来矛盾", () => {
    const base = panoramaSnapshot();
    const text = renderPanorama({
      ...base,
      engine: { ...base.engine!, inboundMode: "hold", inboundSource: "env" },
    });
    expect(text).toContain("inbound=hold source=env");
  });

  it("成员状态表：lead ★ 标注 + working/idle/provisioning/removed 派生 + openTaskId/未读", () => {
    const text = renderPanorama(panoramaSnapshot());
    // lead a：无 state/openTaskId 字段 → ready 语义 + 无开放任务 → idle；未读 1。
    expect(text).toContain("★a(idle,1unread)");
    expect(text).toContain("m1(working,t2)");
    expect(text).toContain("m2(idle)");
    expect(text).toContain("m3(provisioning)");
    expect(text).toContain("m4(removed)");
  });

  it("DAG 一行图：来自 dag 派生视图（上游 ─▶ 下游），排序稳定", () => {
    const text = renderPanorama(panoramaSnapshot());
    expect(text).toContain("DAG: t1 ─▶ t2  t1 ─▶ t3  t2 ─▶ t3");
  });

  it("无 dag 字段时从 tasks[].dependsOn 推导 DAG 边", () => {
    const snap = { ...panoramaSnapshot(), dag: undefined };
    const text = renderPanorama(snap);
    expect(text).toContain("DAG: t1 ─▶ t2  t1 ─▶ t3  t2 ─▶ t3");
  });

  it("无边 DAG 显示 (none)；空成员显示 (none)", () => {
    const snap = { ...panoramaSnapshot(), dag: {}, members: [], tasks: [] };
    const text = renderPanorama(snap);
    expect(text).toContain("DAG: (none)");
    expect(text).toContain("Members: (none)");
    expect(text).toContain("Tasks: (none)");
  });

  it("旧数据兼容：成员无 state 字段（v0.1.0 花名）按 ready 语义派生 working/idle（§6.5）", () => {
    const snap = { ...panoramaSnapshot(), members: [{ key: "b", sessionId: "sess-b", role: "worker", lastSeen: 1 }] };
    const text = renderPanorama(snap);
    expect(text).toContain("b(idle)");
  });
});

describe("render: renderStatusTable 双形态（v0.1.0 回归锁定 + v2 升级）", () => {
  it("v0.1.0 形状（无 leadKey/dag/engine）→ 输出与 v0.1.0 一致", () => {
    const text = renderStatusTable(snapshot());
    expect(text).toContain('Team "default" phase=open founder=a tasks=2');
    expect(text).toContain("a:1unread");
    expect(text).toContain("1@9f2c1a3b");
    expect(text).not.toContain("DAG:");
    expect(text).not.toContain("Engine:");
  });

  it("v2 全景形状（leadKey/dag/engine 在）→ 委托 renderPanorama 输出全景", () => {
    const text = renderStatusTable(panoramaSnapshot());
    expect(text).toContain("lead=a");
    expect(text).toContain("DAG: t1 ─▶ t2  t1 ─▶ t3  t2 ─▶ t3");
    expect(text).toContain("Engine: wake=on maxMembers=8 inbound=accept");
  });
});

// ---------------------------------------------------------------------------
// v0.7.2（C9-B1/C9-B2 修复，25-能力反向检验）：板面文本面必须让人「定位」——
// ID 列呈现 `<8hex>-t<N>` 全形（同一波派发的区分后缀不再被切），
// RESULT/ERROR 列不截断（C9 承诺的「看到板面指针即算落盘」的 journal 路径要可见）。
// 行宽由 xc_overview 的注入预算窗口兜底（boardCosts 含人可读行长度），JSON 面本就全量。
// ---------------------------------------------------------------------------

describe("render: 任务板列宽（C9-B1/C9-B2 修复）", () => {
  /** 同一波派发的三个任务：共享 8hex 时间前缀，区分全靠 `-t<N>` 后缀。 */
  function batchSnapshot(result: string | null): StatusSnapshot {
    const base = snapshot();
    return {
      ...base,
      tasks: [
        {
          id: "755d9697-t1",
          title: "C9 batch task 1",
          status: "in_progress" as const,
          assignee: "b",
          attempt: 1,
          attemptId: "564ad2d5-f7cb-4878-a119-6909b1ff7334",
          dependsOn: [],
          createdBy: "a",
          result,
          error: null,
          evidenceCount: 0,
          updatedAt: 1762660001000,
        },
        {
          id: "755d9697-t2",
          title: "C9 batch task 2",
          status: "pending" as const,
          assignee: null,
          attempt: 0,
          attemptId: null,
          dependsOn: [],
          createdBy: "a",
          result: null,
          error: null,
          evidenceCount: 0,
          updatedAt: 1762660002000,
        },
        {
          id: "755d9697-t3",
          title: "C9 batch task 3",
          status: "pending" as const,
          assignee: null,
          attempt: 0,
          attemptId: null,
          dependsOn: [],
          createdBy: "a",
          result: null,
          error: null,
          evidenceCount: 0,
          updatedAt: 1762660003000,
        },
      ],
    };
  }

  it("C9-B2：同一波派发的三个 taskId 在文本面逐行可辨（全形呈现，不再同为 755d9…）", () => {
    const text = renderStatusTable(batchSnapshot(null));
    for (const id of ["755d9697-t1", "755d9697-t2", "755d9697-t3"]) {
      expect(text).toContain(id);
    }
    const rows = text.split("\n").filter((l) => l.includes("755d9697-t"));
    expect(rows).toHaveLength(3);
    // 三行的 ID 列互不相同（定位 taskId 的前提）
    const idCols = rows.map((r) => r.slice(0, 14).trim());
    expect(new Set(idCols).size).toBe(3);
  });

  it("C9-B2：超宽 id 保尾截断（区分后缀 -t<N> 永远可见，被省的是时间前缀）", () => {
    const text = renderStatusTable({
      ...batchSnapshot(null),
      tasks: [{ ...batchSnapshot(null).tasks[0]!, id: "755d9697abcdef-t123456" }],
    });
    // COL.id=14 → 「…」+ 末尾 13 字符：-t123456 完整可见，被省的是时间前缀
    expect(text).toContain("…bcdef-t123456");
    expect(text).not.toContain("755d9697abcdef-t123456 "); // 全形放不下，确实截断
  });

  it("C9-B1：RESULT 列的 journal 指针在文本面完整可见（不再切成 …；journal…）", () => {
    const journalPath = ".crosschat/tasks/755d9697-t1/journal.md";
    const result = `进展：已算完 1..10 平方；journal 已落盘：${journalPath}（产物 result.txt 指针在其中）`;
    const text = renderStatusTable(batchSnapshot(result));
    expect(text).toContain(journalPath);
    expect(text).not.toContain("journal…"); // 旧的 24 字符列截断形态不得复现
  });

  it("C9-B1：error 列同样不截断，且多行 result 仍折叠为单行（一行一任务形态不变）", () => {
    const text = renderStatusTable({
      ...batchSnapshot(null),
      tasks: [{ ...batchSnapshot(null).tasks[0]!, error: "ERR: 很长的失败原因 ".repeat(20) }],
    });
    expect(text).toContain("ERR: 很长的失败原因 ".repeat(20).trim());
    const multi = renderStatusTable({
      ...batchSnapshot("第一行\n第二行\n第三行"),
    });
    const row = multi.split("\n").find((l) => l.includes("755d9697-t1"))!;
    expect(row.includes("\n")).toBe(false);
    expect(row).toContain("第一行 第二行 第三行");
  });

  it("C9-B1：空 result 的行仍保持列形态（不塌成一行）", () => {
    const text = renderStatusTable(batchSnapshot(null));
    const row = text.split("\n").find((l) => l.includes("755d9697-t2"))!;
    expect(row).toContain("pending");
    expect(row.trimEnd().endsWith("C9 batch task 2")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// v0.5.3（A13 修复）：摘要行 tasks= 恒为任务总数，窗口行数另列 shown=
// （红队 a13：201 单派发后摘要行 tasks=53 —— 显示的是注入窗口行数而非总数，
//   真值只能从 JSON boardTruncated.total 挖；修复后 tasks=201 shown=53。）
// ---------------------------------------------------------------------------

describe("render: 摘要行 tasks=总数 shown=窗口行数（A13 修复）", () => {
  it("boardTotal > tasks.length（窗口化）→ 摘要行 tasks=<total> shown=<窗口行数>", () => {
    const text = renderStatusTable({ ...snapshot(), boardTotal: 201 });
    const first = text.split("\n")[0]!;
    expect(first).toContain("tasks=201");
    expect(first).toContain("shown=2");
    expect(first).not.toContain("tasks=2 "); // 不得再显示窗口行数当任务规模
  });

  it("v2 全景形状同样生效（xc_status 实际路径）", () => {
    const text = renderPanorama({ ...panoramaSnapshot(), boardTotal: 1001, tasks: panoramaSnapshot().tasks.slice(0, 1) });
    const first = text.split("\n")[0]!;
    expect(first).toContain("tasks=1001");
    expect(first).toContain("shown=1");
    expect(first).toContain("members=5");
  });

  it("未窗口化（无 boardTotal）→ 输出与旧形态逐字符一致（回归锁定）", () => {
    const before = renderStatusTable(snapshot());
    const text = renderStatusTable(snapshot());
    expect(text).toBe(before);
    expect(text.split("\n")[0]).toContain("tasks=2");
    expect(text).not.toContain("shown=");
  });

  it("boardTotal === tasks.length → 不出现 shown=（无窗口化语义）", () => {
    const text = renderStatusTable({ ...snapshot(), boardTotal: 2 });
    expect(text.split("\n")[0]).toContain("tasks=2");
    expect(text).not.toContain("shown=");
  });

  it("offset>0 的中段页（窗口行数<总数）→ tasks=总数 shown=本页行数", () => {
    const text = renderStatusTable({ ...snapshot(), boardTotal: 150 });
    expect(text.split("\n")[0]).toContain("tasks=150 shown=2");
  });
});
