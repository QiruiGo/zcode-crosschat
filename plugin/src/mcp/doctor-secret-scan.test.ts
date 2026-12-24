import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { readdir } from "node:fs/promises";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DOCTOR_ACTION_SHAPE } from "./server.js";
import { registerDoctorTool, runSecretScan, secretScanToolResult } from "./doctor-tool.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
});

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
afterEach(async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(readdir).mockReset().mockImplementation(actual.readdir);
});

function snapshot(dir: string, base = dir): Map<string, string> {
  const result = new Map<string, string>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    const rel = relative(base, abs).split("\\").join("/");
    if (entry.isDirectory()) {
      result.set(`${rel}/`, "DIR");
      for (const [key, value] of snapshot(abs, base)) result.set(key, value);
    } else if (entry.isSymbolicLink()) {
      result.set(rel, "LINK");
    } else {
      result.set(rel, createHash("sha256").update(readFileSync(abs)).digest("hex"));
    }
  }
  return result;
}

function allFiles(dir: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) result.push(...allFiles(abs));
    else if (entry.isFile()) result.push(abs);
  }
  return result;
}

describe("xc_doctor secret-scan", () => {
  it("reports relative file, line, rule and masked preview without leaking the credential", async () => {
    const stateRoot = tempDir("xc-secret-state-");
    const peerRoot = tempDir("xc-secret-peer-");
    const secret = "sk-" + "A1b2".repeat(8);
    const mailbox = join(stateRoot, "team", "default", "inbox", "alice.jsonl");
    mkdirSync(join(stateRoot, "team", "default", "inbox"), { recursive: true });
    writeFileSync(mailbox, `{"from":"bob","content":"prefix ${secret} suffix"}\n`);
    mkdirSync(peerRoot, { recursive: true });
    writeFileSync(join(peerRoot, "note.txt"), "nothing sensitive\n");
    const before = new Map([...snapshot(stateRoot), ...snapshot(peerRoot)]);

    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.ok).toBe(true);
    expect(report.scannedFiles).toBe(2);
    expect(report.skippedFiles).toBe(0);
    expect(report.hitCount).toBe(1);
    expect(report.byRule["openai-secret-key"]).toBe(1);
    expect(report.hits).toEqual([{
      root: "state", file: "team/default/inbox/alice.jsonl", line: 1, column: expect.any(Number), ruleId: "openai-secret-key",
      maskedPreview: expect.stringContaining("[redacted:"),
    }]);
    expect(report.hits[0]!.maskedPreview).toContain("prefix");
    expect(report.hits[0]!.maskedPreview).not.toContain("suffix");
    expect(report.hits[0]!.maskedPreview).toMatch(/\.\.\.$/);
    const returned = JSON.stringify(report);
    expect(returned).not.toContain(secret);
    for (const file of allFiles(stateRoot)) {
      if (file !== mailbox) expect(readFileSync(file, "utf8")).not.toContain(secret);
    }
    for (const file of allFiles(peerRoot)) expect(readFileSync(file, "utf8")).not.toContain(secret);
    expect(readFileSync(mailbox, "utf8")).toContain(secret);
    expect(new Map([...snapshot(stateRoot), ...snapshot(peerRoot)])).toEqual(before);
    expect(JSON.stringify(secretScanToolResult(report))).not.toContain(secret);
  });

  it.each([
    ["password-semicolon", "password=abcdefgh;ijklmnop"],
    ["api-key-comma", "api_key=abcdefgh,ijklmnop"],
    ["token-ampersand", "token=abcdefgh&ijklmnop"],
    ["bearer-colon", "Authorization: Bearer abcdefgh:ijklmnop"],
    ["sk-plus-slash", "sk-" + "A".repeat(16) + "+/BBBB"],
    ["password-comma", "password=abcdefgh,ijklmnop"],
    ["token-semicolon", "token=abcdefgh;ijklmnop"],
  ])("P1 preview truncation: %s", async (_name, text) => {
    const stateRoot = tempDir("xc-secret-preview-");
    const peerRoot = tempDir("xc-secret-preview-peer-");
    writeFileSync(join(stateRoot, "probe.txt"), text);
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    const returned = JSON.stringify(secretScanToolResult(report));
    expect(returned).not.toContain("ijklmnop");
    expect(returned).not.toContain("BBBB");
    expect(report.hits).toHaveLength(1);
    expect(report.hits[0]!.maskedPreview).toMatch(/\.\.\.$/);
  });

  it("P1 only the first same-line hit gets a preview and later hits keep distinct columns", async () => {
    const stateRoot = tempDir("xc-secret-first-preview-");
    const peerRoot = tempDir("xc-secret-first-preview-peer-");
    const first = "sk-" + "A".repeat(16);
    const second = "ghp_" + "B".repeat(30);
    writeFileSync(join(stateRoot, "two.txt"), `${first} ${second}`);
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.hitCount).toBe(2);
    expect(report.hits[0]!.maskedPreview).toContain("[redacted:");
    expect(report.hits[1]!.maskedPreview).toBeUndefined();
    expect(report.hits[1]!.column).toBeGreaterThan(report.hits[0]!.column);
  });

  it("P1 previews redact earlier matches inside the retained prefix", async () => {
    const stateRoot = tempDir("xc-secret-prefix-");
    const peerRoot = tempDir("xc-secret-prefix-peer-");
    const first = "sk-" + "A".repeat(16);
    const second = "ghp_" + "B".repeat(30);
    writeFileSync(join(stateRoot, "prefix.txt"), `${first} ${"x".repeat(4)} ${second}`);
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.hits[0]!.maskedPreview).not.toContain(first);
    expect(report.hits[0]!.maskedPreview).toContain("[redacted:");
  });

  it("P5 overlapping bearer JWT is counted once", async () => {
    const stateRoot = tempDir("xc-secret-overlap-");
    const peerRoot = tempDir("xc-secret-overlap-peer-");
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJhIn0', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.');
    writeFileSync(join(stateRoot, "jwt.txt"), `Authorization: Bearer ${jwt}`);
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.hitCount).toBe(1);
    expect(report.byRule).toEqual({ "bearer-token": 1 });
    expect(report.hits[0]!.maskedPreview).not.toContain("[redacted]");
  });

  it("returns zero hits for empty roots and counts binary and oversized files as skipped", async () => {
    const stateRoot = tempDir("xc-secret-empty-");
    const peerRoot = tempDir("xc-secret-skip-");
    writeFileSync(join(stateRoot, "binary.dat"), Buffer.from([0, 1, 2, 3]));
    writeFileSync(join(peerRoot, "large.txt"), "a".repeat(2 * 1024 * 1024 + 1));
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.hitCount).toBe(0);
    expect(report.scannedFiles).toBe(0);
    expect(report.skippedFiles).toBe(2);
    expect(report.skipped.map((entry) => entry.reason).sort()).toEqual(["binary", "too-large"]);
    expect(report.skipped.every((entry) => entry.root === "state" || entry.root === "peer")).toBe(true);
    expect(report.roots).toEqual({ state: "scanned", peer: "scanned" });
  });

  it("discloses unreadable paths instead of treating them as clean", async () => {
    const stateRoot = tempDir("xc-secret-unreadable-");
    const peerRoot = tempDir("xc-secret-peer-missing-");
    symlinkSync(join(peerRoot, "absent"), join(stateRoot, "broken-link"), "junction");
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.ok).toBe(false);
    expect(report.skippedFiles).toBe(1);
    expect(report.skipped).toEqual([{ root: "state", file: "broken-link", reason: "symbolic-link" }]);

    const notDirectory = join(tempDir("xc-secret-file-root-"), "root.txt");
    writeFileSync(notDirectory, "plain");
    const badRoot = await runSecretScan(notDirectory, { XC_MESSAGING_DIR: peerRoot });
    expect(badRoot.ok).toBe(false);
    expect(badRoot.skipped).toEqual([{ root: "state", file: ".", reason: "unreadable" }]);
  });

  it("exposes the action through the real MCP schema and both content blocks", async () => {
    const stateRoot = tempDir("xc-secret-mcp-");
    const peerRoot = tempDir("xc-secret-mcp-peer-");
    const secret = "gh" + "p_" + "A1b2".repeat(9);
    writeFileSync(join(peerRoot, "message.txt"), `credential ${secret}`);
    const server = new McpServer({ name: "secret-scan-test", version: "0.0.0" });
    registerDoctorTool(server, {
      version: "0.0.0", env: { XC_MESSAGING_DIR: peerRoot }, cwd: stateRoot,
      stateRoot, actionShape: DOCTOR_ACTION_SHAPE,
    });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "secret-scan-client", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const { tools } = await client.listTools();
      const doctor = tools.find((tool) => tool.name === "xc_doctor")!;
      expect(doctor.description).toContain("secret-scan");
      const schema = doctor.inputSchema as unknown as { properties: { action: { enum: string[] } } };
      expect(schema.properties.action.enum).toContain("secret-scan");
      const result = await client.callTool({ name: "xc_doctor", arguments: { action: "secret-scan" } }) as unknown as {
        isError?: boolean; content: Array<{ type: string; text: string }>;
      };
      expect(result.isError).toBeFalsy();
      expect(result.content).toHaveLength(2);
      expect(result.content[0]!.text).toContain("secret-scan");
      expect(JSON.parse(result.content[1]!.text).hitCount).toBe(1);
      expect(JSON.stringify(result)).not.toContain(secret);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("redacts neighboring credentials from every preview", async () => {
    const stateRoot = tempDir("xc-secret-neighbors-");
    const peerRoot = tempDir("xc-secret-neighbors-peer-");
    const first = "sk-" + "A1b2".repeat(6);
    const second = "ghp_" + "Z9y8".repeat(9);
    writeFileSync(join(stateRoot, "neighbors.txt"), `${first} ${second}`);
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.hitCount).toBe(2);
    expect(report.hits.every((hit) => hit.root === "state")).toBe(true);
    for (const hit of report.hits) {
      if (hit.maskedPreview !== undefined) {
        expect(hit.maskedPreview).not.toContain(first);
        expect(hit.maskedPreview).not.toContain(second);
      }
    }
  });

  it("does not follow symbolic links outside either scan root", async () => {
    const stateRoot = tempDir("xc-secret-link-state-");
    const peerRoot = tempDir("xc-secret-link-peer-");
    const outside = tempDir("xc-secret-outside-");
    const secret = "AKIA" + "A1B2".repeat(4);
    writeFileSync(join(outside, "private.txt"), secret);
    symlinkSync(outside, join(stateRoot, "escape"), "junction");
    expect(existsSync(join(stateRoot, "escape"))).toBe(true);
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.hitCount).toBe(0);
    expect(report.skipped).toEqual([{ root: "state", file: "escape", reason: "symbolic-link" }]);
  });

  it("P2 missing roots are disclosed and only a missing state root fails ok", async () => {
    const base = tempDir("xc-secret-missing-");
    const stateRoot = join(base, "state-missing");
    const peerRoot = join(base, "peer-missing");
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.ok).toBe(false);
    expect(report.scannedFiles).toBe(0);
    expect(report.roots).toEqual({ state: "missing", peer: "missing" });
    expect(report.skipped).toEqual([
      { root: "state", file: ".", reason: "missing" },
      { root: "peer", file: ".", reason: "missing" },
    ]);
    mkdirSync(stateRoot);
    const peerMissing = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(peerMissing.ok).toBe(true);
    expect(peerMissing.roots).toEqual({ state: "scanned", peer: "missing" });
    expect(peerMissing.skipped).toEqual([{ root: "peer", file: ".", reason: "missing" }]);
  });

  it("P3 relative roots are never resolved against the workspace", async () => {
    const stateRoot = tempDir("xc-secret-relative-state-");
    const peerRoot = tempDir("xc-secret-relative-peer-");
    writeFileSync(join(stateRoot, "state.txt"), "safe");
    writeFileSync(join(peerRoot, "peer.txt"), "safe");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(tmpdir());
    let report;
    try {
      report = await runSecretScan(relative(tmpdir(), stateRoot), {
        XC_MESSAGING_DIR: relative(tmpdir(), peerRoot),
      });
    } finally {
      cwd.mockRestore();
    }
    expect(report.scannedFiles).toBe(0);
    expect(report.ok).toBe(false);
    expect(report.roots).toEqual({ state: "relative-root", peer: "relative-root" });
    expect(report.skipped).toEqual([
      { root: "state", file: ".", reason: "relative-root" },
      { root: "peer", file: ".", reason: "relative-root" },
    ]);
  });

  it("P3 excluded directory names are skipped", async () => {
    const stateRoot = tempDir("xc-secret-excluded-");
    const peerRoot = tempDir("xc-secret-excluded-peer-");
    for (const name of ["node_modules", ".git", "dist"]) {
      mkdirSync(join(stateRoot, name));
      writeFileSync(join(stateRoot, name, "hidden.txt"), "text");
    }
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.scannedFiles).toBe(0);
    expect(report.skipped.map((entry) => entry.reason)).toEqual(["excluded-directory", "excluded-directory", "excluded-directory"]);
  });

  it("P3 stops at the 5000-file limit and discloses the stopping point", async () => {
    const stateRoot = tempDir("xc-secret-budget-");
    const peerRoot = tempDir("xc-secret-budget-peer-");
    for (let index = 0; index < 5001; index += 1) writeFileSync(join(stateRoot, `f${index}.txt`), "x");
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.scannedFiles).toBe(5000);
    expect(report.ok).toBe(false);
    expect(report.stoppedAt).toEqual({ root: "state", file: expect.any(String), limit: "files" });
  });

  it("P6 a child directory readdir EACCES is counted and disclosed", async () => {
    const stateRoot = tempDir("xc-secret-eacces-");
    const peerRoot = tempDir("xc-secret-eacces-peer-");
    const denied = join(stateRoot, "denied");
    mkdirSync(denied);
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(readdir).mockImplementation((async (...args: Parameters<typeof readdir>) => {
      if (String(args[0]) === denied) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return actual.readdir(...args);
    }) as typeof readdir);
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.ok).toBe(false);
    expect(report.skippedFiles).toBe(1);
    expect(report.skipped).toEqual([{ root: "state", file: "denied", reason: "unreadable" }]);
  });

  it("P7 equal relative paths retain their state and peer root identity", async () => {
    const stateRoot = tempDir("xc-secret-roots-state-");
    const peerRoot = tempDir("xc-secret-roots-peer-");
    writeFileSync(join(stateRoot, "same.txt"), "sk-" + "A".repeat(16));
    writeFileSync(join(peerRoot, "same.txt"), "ghp_" + "B".repeat(30));
    symlinkSync(join(peerRoot, "absent"), join(stateRoot, "broken"), "junction");
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.hits.map((hit) => hit.root)).toEqual(["state", "peer"]);
    expect(report.hits.map((hit) => hit.file)).toEqual(["same.txt", "same.txt"]);
    expect(report.skipped[0]!.root).toBe("state");
  });
});
