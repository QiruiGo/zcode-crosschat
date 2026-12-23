import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { comparePluginVersions, inspectDoctorHooks, registerDoctorTool, buildDoctorReport, renderDoctorText, sampleDoctorCapacity, type CapacitySamplerFn } from "./doctor-tool.js";
import { PLUGIN_VERSION } from "../core/version.js";
import { engineLogFile, sessionsDir } from "../core/paths.js";
import { writeSession, refreshSessionLastSeen } from "../core/registry.js";
import { refreshSessionRegistration } from "../hooks/shared.js";

const roots: string[] = [];
const NOW = 1_700_000_000_000;
const VERSION = "0.10.12";
const sampler: CapacitySamplerFn = async (_env, _cache, now) => ({
  sampledAt: now, totalBytes: 32, freeBytes: 24, watermark: 0.75,
  steadyTreeBytes: null, headlessTurnCount: 0, headlessTurnMaxRssBytes: null, degraded: null,
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "xc-doctor-hooks-"));
  roots.push(dir);
  mkdirSync(sessionsDir(dir), { recursive: true });
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function seed(stateRoot: string, sessionId: string, pluginVersion?: string, liveness?: "dead"): Promise<void> {
  await writeSession(stateRoot, {
    sessionId, cwd: "/workspace", startedAt: NOW - 1000, lastSeen: NOW - 1000,
    ...(pluginVersion === undefined ? {} : { pluginVersion }),
    ...(liveness === undefined ? {} : { liveness }),
  });
}

function snapshot(dir: string, base = dir): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const rel = relative(base, path).replaceAll("\\", "/");
    if (entry.isDirectory()) {
      out.set(`${rel}/`, "DIR");
      for (const [key, value] of snapshot(path, base)) out.set(key, value);
    } else out.set(rel, createHash("sha256").update(readFileSync(path)).digest("hex"));
  }
  return out;
}

describe("doctor hooks and versions", () => {
  it("compares semantic versions numerically and handles prereleases", () => {
    expect(comparePluginVersions("0.10.9", "0.10.10")).toBe(-1);
    expect(comparePluginVersions("0.10.10", "0.10.9")).toBe(1);
    expect(comparePluginVersions("0.10.12", "0.10.12")).toBe(0);
    expect(comparePluginVersions("0.10.12-rc.1", "0.10.12")).toBe(-1);
    expect(comparePluginVersions("0.10.12-rc.2", "0.10.12-rc.10")).toBe(-1);
    expect(comparePluginVersions("0.10.12-rc.10", "0.10.12-rc.2")).toBe(1);
    expect(comparePluginVersions("0.10.12-rc.1", "0.10.12-alpha")).toBe(1);
    expect(comparePluginVersions("broken", "0.10.12")).toBeUndefined();
    expect(comparePluginVersions("0.10.12+.", "0.10.12")).toBeUndefined();
    expect(comparePluginVersions("0.10.12+a..b", "0.10.12")).toBeUndefined();
    expect(comparePluginVersions("9007199254740992.0.0", "0.10.12")).toBeUndefined();
    expect(comparePluginVersions("0.10.12-rc.9007199254740992", "0.10.12")).toBeUndefined();
    expect(comparePluginVersions("0.10.12+9007199254740992", "0.10.12")).toBeUndefined();
    expect(comparePluginVersions("0.10.12+001", "0.10.12")).toBe(0);
    expect(comparePluginVersions("0.10.12+a-b", "0.10.12")).toBe(0);
  });

  it("counts new, old and unknown live registrations; excludes dead and exposes no session ids", async () => {
    const stateRoot = root();
    await seed(stateRoot, "private-session-new", VERSION);
    await seed(stateRoot, "private-session-old", "0.10.9");
    await seed(stateRoot, "private-session-unknown");
    await seed(stateRoot, "private-session-dead", "0.10.9", "dead");
    const hooks = await inspectDoctorHooks(stateRoot, VERSION, NOW);
    expect(hooks.serverVersion).toBe(VERSION);
    expect(hooks.sessionsByPluginVersion).toEqual({ "0.10.12": 1, "0.10.9": 1, unknown: 1 });
    expect(hooks.staleSessions).toBe(1);
    expect(hooks.staleSessionsUnknown).toBe(1);
    expect(hooks.summary).toContain("可能尚未随升级生效");
    const serialized = JSON.stringify(hooks);
    expect(serialized).not.toContain("private-session");
    expect(serialized).not.toContain("/workspace");
  });

  it("counts malformed versions as unknown without exposing their original strings", async () => {
    const stateRoot = root();
    const injected = "private-path/private-token";
    await seed(stateRoot, "private-session-invalid", injected);
    await seed(stateRoot, "private-session-empty", "");
    await seed(stateRoot, "private-session-leading-zero", "0.10.12-rc.01");
    await seed(stateRoot, "private-session-build", "0.10.12+build.7");
    await seed(stateRoot, "private-session-build-empty", "0.10.12+.");
    await seed(stateRoot, "private-session-build-empty-part", "0.10.12+a..b");
    await seed(stateRoot, "private-session-build-illegal", "0.10.12+bad!part");
    const hooks = await inspectDoctorHooks(stateRoot, VERSION, NOW);
    expect(hooks.sessionsByPluginVersion).toEqual({ "0.10.12+build.7": 1, unknown: 6 });
    expect(hooks.staleSessionsUnknown).toBe(6);
    const text = renderDoctorText(buildDoctorReport({ version: VERSION, env: {}, cwd: stateRoot, hooks }));
    expect(JSON.stringify(hooks) + text).not.toContain(injected);
    expect(text).toContain('"unknown":6');
  });

  it("counts unsafe numeric version identifiers as unknown without exposing them", async () => {
    const stateRoot = root();
    const core = "9007199254740992.0.0";
    const pre = "0.10.12-rc.9007199254740992";
    const build = "0.10.12+9007199254740992";
    await seed(stateRoot, "private-session-unsafe-core", core);
    await seed(stateRoot, "private-session-unsafe-pre", pre);
    await seed(stateRoot, "private-session-unsafe-build", build);
    const hooks = await inspectDoctorHooks(stateRoot, VERSION, NOW);
    expect(hooks.sessionsByPluginVersion).toEqual({ unknown: 3 });
    expect(hooks.staleSessionsUnknown).toBe(3);
    expect(JSON.stringify(hooks)).not.toContain(core);
    expect(JSON.stringify(hooks)).not.toContain(pre);
    expect(JSON.stringify(hooks)).not.toContain(build);
  });

  it("counts prototype-like version keys without corrupting totals or summary", async () => {
    const stateRoot = root();
    await seed(stateRoot, "private-session-proto", "__proto__");
    await seed(stateRoot, "private-session-constructor", "constructor");
    await seed(stateRoot, "private-session-new", VERSION);
    const hooks = await inspectDoctorHooks(stateRoot, VERSION, NOW);
    expect(hooks.sessionsByPluginVersion).toEqual({ "0.10.12": 1, unknown: 2 });
    expect(hooks.staleSessionsUnknown).toBe(2);
    expect(hooks.summary).toContain("登记会话 3 个");
    expect(hooks.summary).not.toContain("constructor");
    expect(hooks.summary).not.toContain("__proto__");
    expect(JSON.stringify(hooks)).not.toContain("constructor");
  });

  it("counts overlong version strings as unknown", async () => {
    const stateRoot = root();
    await seed(stateRoot, "private-session-long", "0.10.12-" + "a".repeat(40));
    const hooks = await inspectDoctorHooks(stateRoot, VERSION, NOW);
    expect(hooks.sessionsByPluginVersion).toEqual({ unknown: 1 });
    expect(hooks.staleSessionsUnknown).toBe(1);
  });

  it("reads a bounded log tail and discloses omitted older events", async () => {
    const stateRoot = root();
    mkdirSync(join(stateRoot, "logs"), { recursive: true });
    writeFileSync(engineLogFile(stateRoot), "x".repeat(256 * 1024) + "\n"
      + JSON.stringify({ ts: NOW - 1000, event: "hook-session-start" }) + "\n");
    const hooks = await inspectDoctorHooks(stateRoot, VERSION, NOW);
    expect(hooks.recentHookActivity.count).toBe(1);
    expect(hooks.recentHookActivity.olderEventsOmitted).toBe(true);
  });

  it("prompt-submit registration refresh preserves the existing plugin version", async () => {
    const stateRoot = root();
    await seed(stateRoot, "private-session-preserved", "0.10.9");
    await refreshSessionRegistration(stateRoot, "private-session-preserved", "/workspace");
    const refreshed = await refreshSessionLastSeen(stateRoot, "private-session-preserved", { now: NOW });
    expect(refreshed.pluginVersion).toBe("0.10.9");
    const hooks = await inspectDoctorHooks(stateRoot, VERSION, NOW);
    expect(hooks.sessionsByPluginVersion).toEqual({ "0.10.9": 1 });
  });

  it("unreadable sessions directory yields null version counts", async () => {
    const stateRoot = root();
    rmSync(sessionsDir(stateRoot), { recursive: true });
    writeFileSync(sessionsDir(stateRoot), "not a directory");
    const hooks = await inspectDoctorHooks(stateRoot, VERSION, NOW);
    expect(hooks.sessionsByPluginVersion).toBeNull();
    expect(hooks.staleSessions).toBeNull();
    expect(hooks.staleSessionsUnknown).toBeNull();
  });

  it("discloses unreadable registration files without counting them as live", async () => {
    const stateRoot = root();
    await seed(stateRoot, "private-session-new", VERSION);
    writeFileSync(join(sessionsDir(stateRoot), "private-session-broken.json"), "{broken");
    const hooks = await inspectDoctorHooks(stateRoot, VERSION, NOW);
    expect(hooks.sessionsByPluginVersion).toEqual({ "0.10.12": 1 });
    expect(hooks.skippedUnreadable).toBe(1);
    expect(hooks.summary).toContain("另有 1 个登记文件不可读");
  });

  it("keeps existing doctor fields and their text unchanged when hooks are present", async () => {
    const stateRoot = root();
    const capacity = await sampleDoctorCapacity({ env: {}, stateRoot, now: NOW, capacitySampler: sampler });
    const base = buildDoctorReport({ version: VERSION, env: {}, cwd: stateRoot, capacity });
    const withHooks = await inspectDoctorHooks(stateRoot, VERSION, NOW);
    const report = buildDoctorReport({ version: VERSION, env: {}, cwd: stateRoot, capacity, hooks: withHooks });
    const { hooks: _hooks, ...existing } = report;
    expect(existing).toEqual(base);
    expect(renderDoctorText(report).split("hooks:\n")[0]!.trimEnd()).toBe(renderDoctorText(base).trimEnd());
  });

  it("counts both hook events in the last 60 minutes and skips corrupt lines with disclosure", async () => {
    const stateRoot = root();
    mkdirSync(join(stateRoot, "logs"), { recursive: true });
    writeFileSync(engineLogFile(stateRoot), [
      JSON.stringify({ ts: NOW - 3_600_001, event: "hook-session-start" }),
      "{broken",
      JSON.stringify({ ts: NOW - 1000, event: "hook-session-start" }),
      JSON.stringify({ ts: NOW - 500, event: "hook-stop-probe" }),
      JSON.stringify({ ts: NOW + 1, event: "hook-stop-probe" }),
      JSON.stringify({ ts: NOW - 1, event: "turn-unclosed" }),
    ].join("\n"));
    const hooks = await inspectDoctorHooks(stateRoot, VERSION, NOW);
    expect(hooks.recentHookActivity).toEqual({ count: 2, windowMinutes: 60, skippedEvents: 1 });
  });

  it("missing engine log yields null activity and a note without throwing", async () => {
    const hooks = await inspectDoctorHooks(root(), VERSION, NOW);
    expect(hooks.recentHookActivity.count).toBeNull();
    expect(hooks.recentHookActivity.note).toContain("unavailable");
  });

  it("MCP default call includes hooks and leaves every state-root file byte unchanged", async () => {
    const stateRoot = root();
    await seed(stateRoot, "private-session-new", VERSION);
    await seed(stateRoot, "private-session-old", "0.10.9");
    const server = new McpServer({ name: "doctor-hooks-test", version: "0.0.0" });
    registerDoctorTool(server, { version: VERSION, env: {}, cwd: stateRoot, stateRoot, capacitySampler: sampler });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "doctor-hooks-client", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const before = snapshot(stateRoot);
      const result = await client.callTool({ name: "xc_doctor", arguments: {} }) as unknown as {
        isError?: boolean; content: Array<{ type: string; text: string }>;
      };
      expect(result.isError).toBeFalsy();
      const hooksText = result.content[0]!.text.split("hooks:\n")[1]!;
      expect(hooksText).toContain("serverVersion: 0.10.12");
      expect(hooksText).toContain("staleSessions: 1");
      expect(hooksText).not.toContain("private-session");
      const payload = JSON.parse(result.content[1]!.text) as { hooks: { staleSessions: number } };
      expect(payload.hooks.staleSessions).toBe(1);
      expect(snapshot(stateRoot)).toEqual(before);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("plugin version source matches package metadata", () => {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
    expect(PLUGIN_VERSION).toBe(pkg.version);
  });
});
