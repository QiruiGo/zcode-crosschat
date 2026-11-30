/** v0.10.3 B: dead-pid residuals, 60min evidence freshness and lock rechecks. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { markSessionIdle, readSession, readSessionWitness, writeSession, writeSessionWitness } from "../core/registry";
import { STALE_RUNNING_SWEEP_MS, staleRunningSweepCandidate } from "../core/liveness";
import { sweepMembersOnce, sweepStaleRunningResiduals } from "./watchdog";
import { acquireFileLock } from "../core/lock";
import { registryLockNames, teamBackupFile, teamFile } from "../core/paths";
import { lastTeamRecoveryNotice, newTeamState, readTeam, writeTeam } from "../core/teamstate";

let root: string;
const GHOST_PID = 0x7fffffe0;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "xc-v0103-sweep-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

async function seed(ageMs: number, pid?: number): Promise<number> {
  const ts = Date.now() - ageMs;
  await writeSession(root, { sessionId: "s", cwd: "D:\\ws", startedAt: ts, lastSeen: ts,
    ...(pid === undefined ? {} : { pid }), liveness: "running", livenessTs: ts, lastEventTs: ts });
  return ts;
}
function events(): Array<Record<string, unknown>> {
  const file = join(root, "logs", "engine.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

describe("v0.10.3 stale sweep evidence", () => {
  it("dead pid outside roster is swept and audited as pidState=dead", async () => {
    await seed(STALE_RUNNING_SWEEP_MS + 1, GHOST_PID);
    expect(await sweepStaleRunningResiduals(root, Date.now())).toEqual(["s"]);
    const row = events().find((e) => e["event"] === "session-idle")!;
    expect(row["reason"]).toBe("stale-sweep");
    expect(row["pidState"]).toBe("dead");
  });

  it("missing pid is audited as pidState=missing", async () => {
    await seed(STALE_RUNNING_SWEEP_MS + 1);
    await sweepStaleRunningResiduals(root, Date.now());
    expect(events().find((e) => e["event"] === "session-idle")?.["pidState"]).toBe("missing");
  });

  it("pure predicate: witness and lastEventTs use inclusive 60min boundaries; future values are not fresh", async () => {
    const now = 10 * STALE_RUNNING_SWEEP_MS;
    const stale = now - STALE_RUNNING_SWEEP_MS - 1;
    const base = { sessionId: "s", cwd: "D:\\ws", startedAt: stale, lastSeen: stale, liveness: "running" as const, livenessTs: stale };
    expect(staleRunningSweepCandidate({ ...base, lastEventTs: now - STALE_RUNNING_SWEEP_MS }, now)).toBe(false);
    expect(staleRunningSweepCandidate({ ...base, lastEventTs: now - STALE_RUNNING_SWEEP_MS - 1 }, now)).toBe(true);
    expect(staleRunningSweepCandidate(base, now, { witness: { sessionId: "s", kind: "heartbeat", ts: now - STALE_RUNNING_SWEEP_MS } })).toBe(false);
    expect(staleRunningSweepCandidate(base, now, { witness: { sessionId: "s", kind: "idle", ts: now - STALE_RUNNING_SWEEP_MS - 1 } })).toBe(true);
    expect(staleRunningSweepCandidate({ ...base, lastEventTs: now + 1 }, now, { witness: { sessionId: "s", kind: "running", ts: now + 1 } })).toBe(true);
  });

  it("fresh witness or lastEventTs prevents integrated sweep", async () => {
    await seed(STALE_RUNNING_SWEEP_MS + 1);
    await writeSessionWitness(root, "s", "heartbeat", Date.now());
    expect(await sweepStaleRunningResiduals(root, Date.now())).toEqual([]);
    await writeSessionWitness(root, "s", "idle", Date.now() - STALE_RUNNING_SWEEP_MS - 1);
    const record = (await readSession(root, "s"))!;
    await writeSession(root, { ...record, lastEventTs: Date.now() });
    expect(await sweepStaleRunningResiduals(root, Date.now())).toEqual([]);
    expect((await readSession(root, "s"))?.liveness).toBe("running");
  });

  it("unreadable witness skips the candidate conservatively", async () => {
    await seed(STALE_RUNNING_SWEEP_MS + 1);
    mkdirSync(join(root, "registry", "witness", "s.json"), { recursive: true });
    expect(await sweepStaleRunningResiduals(root, Date.now())).toEqual([]);
    expect((await readSession(root, "s"))?.liveness).toBe("running");
  });

  it("async lock guard re-reads fresh witness and refuses all writes", async () => {
    await seed(STALE_RUNNING_SWEEP_MS + 1);
    const transition = await markSessionIdle(root, "s", { reason: "stale-sweep", pidState: "missing",
      guard: async (candidate, at) => staleRunningSweepCandidate(candidate, at, { witness: await readSessionWitness(root, "s") }) });
    // No witness initially: the candidate is valid, so this call succeeds.
    expect(transition).toEqual({ from: "running", to: "idle" });
    await writeSession(root, { sessionId: "s", cwd: "D:\\ws", startedAt: 1, lastSeen: 1, liveness: "running", livenessTs: Date.now() - STALE_RUNNING_SWEEP_MS - 1, lastEventTs: 1 });
    await writeSessionWitness(root, "s", "heartbeat", Date.now());
    const before = events().length;
    expect(await markSessionIdle(root, "s", { reason: "stale-sweep", pidState: "missing",
      guard: async (candidate, at) => staleRunningSweepCandidate(candidate, at, { witness: await readSessionWitness(root, "s") }) })).toBeNull();
    expect(events()).toHaveLength(before);
    expect((await readSession(root, "s"))?.liveness).toBe("running");
  });

  it("60min+1ms self-report is stale, exactly 60min is fresh", async () => {
    const now = Date.now();
    const ts = now - STALE_RUNNING_SWEEP_MS;
    const record = { sessionId: "s", cwd: "D:\\ws", startedAt: ts, lastSeen: ts, liveness: "running" as const, livenessTs: ts, lastEventTs: ts - 1 };
    expect(staleRunningSweepCandidate(record, now)).toBe(false);
    expect(staleRunningSweepCandidate({ ...record, livenessTs: ts - 1 }, now)).toBe(true);
  });

  it("corrupt witness is no fresh evidence and does not block a stale candidate", async () => {
    await seed(STALE_RUNNING_SWEEP_MS + 1);
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(root, "registry", "witness"), { recursive: true });
    writeFileSync(join(root, "registry", "witness", "s.json"), "{broken", "utf8");
    expect(await sweepStaleRunningResiduals(root, Date.now())).toEqual(["s"]);
  });

  it("live pid / pid reuse remains exempt", async () => {
    await seed(STALE_RUNNING_SWEEP_MS + 1, process.pid);
    expect(await sweepStaleRunningResiduals(root, Date.now())).toEqual([]);
  });

  it("F6 backup-recovered roster is fail-closed instead of sweeping with a stale snapshot", async () => {
    await seed(STALE_RUNNING_SWEEP_MS + 1);
    const staleTeam = newTeamState({ teamId: "default", founderKey: "a", now: 1,
      founder: { key: "a", sessionId: "sess_a", role: "worker", joinedAt: 1, lastSeen: 1 } });
    await writeTeam(root, staleTeam);
    writeFileSync(teamBackupFile(root, "default"), JSON.stringify(staleTeam), "utf8");
    writeFileSync(teamFile(root, "default"), "{broken", "utf8");
    expect(await sweepStaleRunningResiduals(root, Date.now())).toEqual([]);
    expect((await readSession(root, "s"))?.liveness).toBe("running");
    expect(events().some((e) => e["event"] === "watchdog-sweep-failed" && String(e["error"]).includes("备份恢复"))).toBe(true);
  });

  it("F8 recomputes pidState from the lock-time candidate", async () => {
    await seed(STALE_RUNNING_SWEEP_MS + 1);
    const held = await acquireFileLock(root, registryLockNames(root).file, { waitMs: 1_000 });
    const sweeping = sweepStaleRunningResiduals(root, Date.now());
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const current = (await readSession(root, "s"))!;
      await writeSession(root, { ...current, pid: GHOST_PID });
    } finally {
      await held.release();
    }
    expect(await sweeping).toEqual(["s"]);
    expect(events().find((e) => e["event"] === "session-idle")?.["pidState"]).toBe("dead");
  });

  it("F12 refreshes now inside the registry lock so queued fresh witness is not future-dated", async () => {
    await seed(STALE_RUNNING_SWEEP_MS + 1);
    const held = await acquireFileLock(root, registryLockNames(root).file, { waitMs: 1_000 });
    const sweeping = sweepStaleRunningResiduals(root, Date.now());
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await writeSessionWitness(root, "s", "heartbeat", Date.now());
    } finally {
      await held.release();
    }
    expect(await sweeping).toEqual([]);
    expect((await readSession(root, "s"))?.liveness).toBe("running");
    expect(events().some((e) => e["event"] === "session-idle")).toBe(false);
  });

  it("healthy primary read clears a stale recovery notice and sweeping resumes", async () => {
    await seed(STALE_RUNNING_SWEEP_MS + 1);
    const team = newTeamState({ teamId: "default", founderKey: "a", now: 1,
      founder: { key: "a", sessionId: "sess_a", role: "worker", joinedAt: 1, lastSeen: 1 } });
    await writeTeam(root, team);
    writeFileSync(teamFile(root, "default"), "{broken", "utf8");
    await readTeam(root, "default");
    expect(lastTeamRecoveryNotice(root, "default")).toBeDefined();
    expect(await sweepStaleRunningResiduals(root, Date.now())).toEqual([]);

    writeFileSync(teamFile(root, "default"), JSON.stringify(team), "utf8");
    await readTeam(root, "default");
    expect(lastTeamRecoveryNotice(root, "default")).toBeUndefined();
    expect(await sweepStaleRunningResiduals(root, Date.now())).toEqual(["s"]);
  });

  it("backup fallback keeps the recovery notice and remains fail-closed", async () => {
    await seed(STALE_RUNNING_SWEEP_MS + 1);
    const team = newTeamState({ teamId: "default", founderKey: "a", now: 1,
      founder: { key: "a", sessionId: "sess_a", role: "worker", joinedAt: 1, lastSeen: 1 } });
    await writeTeam(root, team);
    writeFileSync(teamFile(root, "default"), "{broken", "utf8");
    await readTeam(root, "default");
    expect(lastTeamRecoveryNotice(root, "default")).toBeDefined();
    await readTeam(root, "default");
    expect(lastTeamRecoveryNotice(root, "default")).toBeDefined();
    expect(await sweepStaleRunningResiduals(root, Date.now())).toEqual([]);
  });
});
