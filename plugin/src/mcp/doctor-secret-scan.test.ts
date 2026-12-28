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
import { registerDoctorTool, renderSecretScanText, runSecretScan, secretScanToolResult } from "./doctor-tool.js";
import { maskPathSecrets, projectErrorText, scanTextSecretValues } from "../core/sanitize.js";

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
  it("does not flag projected failure diagnostics as secret-bearing content", async () => {
    const stateRoot = tempDir("xc-secret-projected-");
    const peerRoot = tempDir("xc-secret-projected-peer-");
    const secret = "sk-" + "A1b2".repeat(8);
    const projected = projectErrorText(new Error(`EIO ${stateRoot} user=private-user token=${secret}`), "file");
    writeFileSync(join(stateRoot, "audit.jsonl"), projected + "\n");
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.ok).toBe(true);
    expect(report.hitCount).toBe(0);
    expect(JSON.stringify(secretScanToolResult(report))).not.toContain(secret);
    expect(JSON.stringify(secretScanToolResult(report))).not.toContain(stateRoot);
  });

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

  it("masks credential-shaped hit, skip and stop paths while preserving locations", async () => {
    const stateRoot = tempDir("xc-secret-path-");
    const peerRoot = tempDir("xc-secret-path-peer-");
    const secret = "sk-" + "A1b2".repeat(8);
    const hitName = `${secret}.txt`;
    const skippedName = `sk-${"B".repeat(20)}.txt`;
    const stoppedName = `sk-${"C".repeat(20)}.txt`;
    writeFileSync(join(stateRoot, hitName), `${secret}\n`);
    writeFileSync(join(stateRoot, skippedName), Buffer.alloc(4));
    writeFileSync(join(stateRoot, stoppedName), "clean\n");
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot }, {
      maxFileBytes: 2 * 1024 * 1024, maxFiles: 2, maxTotalBytes: 64 * 1024 * 1024,
    });
    const returned = JSON.stringify(secretScanToolResult(report));
    const structured = JSON.parse((secretScanToolResult(report).content[1] as { text: string }).text);
    expect(structured.hits[0]).toMatchObject({ file: "[redacted].txt", line: 1, column: 1 });
    expect(structured.skipped[0].file).toBe("[redacted].txt");
    expect(structured.stoppedAt.file).toBe("[redacted].txt");
    for (const value of [secret, skippedName, stoppedName]) expect(returned).not.toContain(value);
    expect(returned).toContain("state/[redacted].txt:1:1");
  });

  it("masks a detected credential embedded after an underscore in a filename", async () => {
    const stateRoot = tempDir("xc-secret-embedded-");
    const peerRoot = tempDir("xc-secret-embedded-peer-");
    const secret = "sk-" + "A1b2".repeat(8);
    writeFileSync(join(stateRoot, `copy_${secret}.txt`), `${secret}\n`);
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.hits[0]!.maskedPreview).toContain("[redacted:");
    expect(report.hits[0]!.maskedPreview).not.toContain(secret);
    const returned = secretScanToolResult(report);
    const textBlocks = returned.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
    const structured = JSON.parse((returned.content[1] as { text: string }).text);
    for (const output of [textBlocks, JSON.stringify(structured.hits[0])]) expect(output).not.toContain(secret);
    expect(structured.hits[0].file).toBe("copy_[redacted].txt");
  });

  it("masks a detected assignment value embedded in a numeric-prefixed filename", async () => {
    const stateRoot = tempDir("xc-secret-assignment-path-");
    const peerRoot = tempDir("xc-secret-assignment-path-peer-");
    const secret = "abc" + "123456789";
    writeFileSync(join(stateRoot, `2026_token=${secret}.txt`), `token=${secret}\n`);
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.hits[0]!.ruleId).toBe("assignment-token");
    const returned = secretScanToolResult(report);
    const blocks = returned.content.map((block) => block.text);
    for (const output of blocks) expect(output).not.toContain(secret);
    expect(JSON.parse(blocks[1]!).hits[0].file).toBe("2026_token=[redacted].txt");
  });

  it("masks the actual bearer value embedded in a filename", async () => {
    const stateRoot = tempDir("xc-secret-bearer-path-");
    const peerRoot = tempDir("xc-secret-bearer-path-peer-");
    const secret = "abc" + "123456789";
    const body = `Authorization: Bearer ${secret}`;
    expect(scanTextSecretValues(body)).toEqual([secret]);
    writeFileSync(join(stateRoot, `copy_${secret}.txt`), body);
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.hits[0]!.ruleId).toBe("bearer-token");
    const blocks = secretScanToolResult(report).content.map((block) => block.text);
    for (const output of blocks) expect(output).not.toContain(secret);
    expect(JSON.parse(blocks[1]!).hits[0].file).toBe("copy_[redacted].txt");
  });

  it("masks a detected value repeated as plain text before the first hit", async () => {
    const stateRoot = tempDir("xc-secret-preview-repeat-");
    const peerRoot = tempDir("xc-secret-preview-repeat-peer-");
    const secret = "abc" + "123456789";
    writeFileSync(join(stateRoot, "probe.txt"), `value ${secret} token=${secret}`);
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.hits[0]!.maskedPreview).not.toContain(secret);
    for (const block of secretScanToolResult(report).content) expect(block.text).not.toContain(secret);
  });

  it.each(["skipped", "stopped"] as const)("masks assignment-shaped %s paths without scanning their contents", async (mode) => {
    const stateRoot = tempDir("xc-secret-unscanned-path-");
    const peerRoot = tempDir("xc-secret-unscanned-path-peer-");
    const secret = "abc" + "123456789";
    writeFileSync(join(stateRoot, `2026_token=${secret}.txt`), "clean contents");
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot }, {
      maxFileBytes: 5, maxFiles: mode === "stopped" ? 0 : 2, maxTotalBytes: 1024,
    });
    expect(report.hitCount).toBe(0);
    const blocks = secretScanToolResult(report).content.map((block) => block.text);
    for (const output of blocks) expect(output).not.toContain(secret);
    const structured = JSON.parse(blocks[1]!);
    expect(mode === "skipped" ? structured.skipped[0].file : structured.stoppedAt.file).not.toContain(secret);
  });

  it("does not treat ordinary hyphenated filenames as credential shapes", () => {
    for (const file of ["ta" + "sk-" + "1234567890123456.txt", "ri" + "sk-" + "assessment-20260101.json", "di" + "sk-" + "usage-report-2026-01.txt"]) {
      expect(maskPathSecrets(file)).toBe(file);
    }
    expect(maskPathSecrets("copy_" + "sk-" + "A1b2".repeat(8) + ".txt")).toBe("copy_[redacted].txt");
  });

  it.each([
    ["password-semicolon", "password=abcdefgh;ijklmnop"],
    ["api-key-comma", "api_key=abcdefgh,ijklmnop"],
    ["token-ampersand", "token=abcdefgh&ijklmnop"],
    ["bearer-colon", "Authorization: Bearer abcdefgh:ijklmnop"],
    ["sk-plus-slash", "sk-" + "A".repeat(16) + "+/BBBB"],
    ["password-comma", "password=abcdefgh,ijklmnop"],
    ["token-semicolon", "token=abcdefgh;ijklmnop"],
  ])("first-hit preview is truncated: %s", async (_name, text) => {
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

  it("only the first same-line hit gets a preview and later hits keep distinct columns", async () => {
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

  it("previews redact earlier matches inside the retained prefix", async () => {
    const stateRoot = tempDir("xc-secret-prefix-");
    const peerRoot = tempDir("xc-secret-prefix-peer-");
    const first = "sk-" + "A".repeat(16);
    const second = "ghp_" + "B".repeat(30);
    writeFileSync(join(stateRoot, "prefix.txt"), `${first} ${"x".repeat(4)} ${second}`);
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.hits[0]!.maskedPreview).not.toContain(first);
    expect(report.hits[0]!.maskedPreview).toContain("[redacted:");
  });

  it("overlapping bearer JWT is counted once", async () => {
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

  it("missing roots are disclosed and only a missing state root fails ok", async () => {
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

  it("relative roots are never resolved against the workspace", async () => {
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

  it("excluded directory names are skipped", async () => {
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

  it.each(["dist", "node_modules", ".git"])("reports %s itself as an unscanned excluded root", async (name) => {
    for (const excluded of ["state", "peer"] as const) {
      const base = tempDir("xc-secret-excluded-root-");
      const stateRoot = join(base, excluded === "state" ? name : "state");
      const peerRoot = join(base, excluded === "peer" ? name : "peer");
      const normalRoot = excluded === "state" ? peerRoot : stateRoot;
      mkdirSync(stateRoot, { recursive: true });
      mkdirSync(peerRoot, { recursive: true });
      const secret = "sk-" + "A".repeat(16);
      writeFileSync(join(base, name, "hidden.txt"), secret);
      writeFileSync(join(normalRoot, "visible.txt"), secret);

      const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
      expect(report.ok).toBe(false);
      expect(report.roots).toEqual({ state: "scanned", peer: "scanned", [excluded]: "not-scanned" });
      expect(report.scannedFiles).toBe(1);
      expect(report.hitCount).toBe(1);
      expect(report.hits[0]!.root).not.toBe(excluded);
      expect(report.skipped).toEqual([{ root: excluded, file: ".", reason: "excluded-directory" }]);
      expect(renderSecretScanText(report)).toContain(`${excluded}=not-scanned`);
    }
  });

  it.each(["dist", "node_modules", ".git"])("keeps a missing peer root named %s missing without failing ok", async (name) => {
    const stateRoot = tempDir("xc-secret-missing-peer-state-");
    const peerRoot = join(tempDir("xc-secret-missing-peer-base-"), name);
    writeFileSync(join(stateRoot, "visible.txt"), "visible");

    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.ok).toBe(true);
    expect(report.roots).toEqual({ state: "scanned", peer: "missing" });
    expect(report.skipped).toEqual([{ root: "peer", file: ".", reason: "missing" }]);
  });

  it.each(["dist", "node_modules", ".git"])("reports a regular file root named %s as unreadable", async (name) => {
    const stateRoot = join(tempDir("xc-secret-file-root-base-"), name);
    const peerRoot = tempDir("xc-secret-file-root-peer-");
    writeFileSync(stateRoot, "not a directory");
    writeFileSync(join(peerRoot, "visible.txt"), "visible");

    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.ok).toBe(false);
    expect(report.roots).toEqual({ state: "unreadable", peer: "scanned" });
    expect(report.skipped).toEqual([{ root: "state", file: ".", reason: "unreadable" }]);
  });

  it.each(["dist", "node_modules", ".git"])("reports a directory junction root named %s as a symbolic link without following it", async (name) => {
    const base = tempDir("xc-secret-junction-root-base-");
    const target = join(base, "target");
    const stateRoot = join(base, name);
    const peerRoot = tempDir("xc-secret-junction-root-peer-");
    const secret = "sk-" + "A".repeat(16);
    mkdirSync(target);
    writeFileSync(join(target, "hidden.txt"), secret);
    writeFileSync(join(peerRoot, "visible.txt"), "visible");
    symlinkSync(target, stateRoot, "junction");

    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.ok).toBe(false);
    expect(report.roots).toEqual({ state: "unreadable", peer: "scanned" });
    expect(report.hitCount).toBe(0);
    expect(report.skipped).toEqual([{ root: "state", file: ".", reason: "symbolic-link" }]);
  });

  it.each(["dist", "node_modules", ".git"])("reports an excluded peer root nested under the state root separately for %s", async (name) => {
    const stateRoot = tempDir("xc-secret-nested-root-");
    const peerRoot = join(stateRoot, name);
    mkdirSync(peerRoot);
    writeFileSync(join(stateRoot, "visible.txt"), "visible");
    writeFileSync(join(peerRoot, "hidden.txt"), "hidden");

    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.ok).toBe(false);
    expect(report.roots).toEqual({ state: "scanned", peer: "not-scanned" });
    expect(report.scannedFiles).toBe(1);
    expect(report.skippedFiles).toBe(2);
    expect(report.skipped).toEqual([
      { root: "state", file: name, reason: "excluded-directory" },
      { root: "peer", file: ".", reason: "excluded-directory" },
    ]);
  });

  it.each(["dist", "node_modules", ".git"])("records a separate skip for each root sharing excluded directory %s", async (name) => {
    const excludedRoot = join(tempDir("xc-secret-shared-root-"), name);
    mkdirSync(excludedRoot);
    writeFileSync(join(excludedRoot, "hidden.txt"), "hidden");

    const report = await runSecretScan(excludedRoot, { XC_MESSAGING_DIR: excludedRoot });
    expect(report.ok).toBe(false);
    expect(report.roots).toEqual({ state: "not-scanned", peer: "not-scanned" });
    expect(report.scannedFiles).toBe(0);
    expect(report.skippedFiles).toBe(2);
    expect(report.skipped).toEqual([
      { root: "state", file: ".", reason: "excluded-directory" },
      { root: "peer", file: ".", reason: "excluded-directory" },
    ]);
  });

  it("removes terminal controls from previews and hit paths in both content blocks", async () => {
    const stateRoot = tempDir("xc-secret-controls-");
    const peerRoot = tempDir("xc-secret-controls-peer-");
    const secret = "sk-" + "A".repeat(16);
    const file = "control\u0085name.txt";
    writeFileSync(join(stateRoot, file), `visible \u001b[2J\u0007\u009b\u2028\u2029 ${secret}`);

    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot });
    expect(report.hitCount).toBe(1);
    const result = secretScanToolResult(report);
    for (const block of result.content) {
      expect(block.text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/u);
      expect(block.text).toContain("visible");
      expect(block.text).not.toContain(secret);
    }
    expect(result.content[0]!.text).toContain("control name.txt");
  });

  it("removes terminal controls from skipped and stopped file paths in both content blocks", async () => {
    const stateRoot = tempDir("xc-secret-output-paths-");
    const peerRoot = tempDir("xc-secret-output-paths-peer-");
    writeFileSync(join(stateRoot, "bad\u0085\u009b.txt"), Buffer.from([0, 1]));
    writeFileSync(join(stateRoot, "u2028\u2028u2029\u2029.dat"), Buffer.from([0, 1]));
    writeFileSync(join(stateRoot, "a0000.txt"), "x");
    writeFileSync(join(stateRoot, "z\u0085\u2028.txt"), "x");
    writeFileSync(join(stateRoot, "zz\u0085\u2028.txt"), "x");

    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot }, {
      maxFiles: 4, maxFileBytes: 2 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024,
    });
    expect(report.stoppedAt?.file).toBe("zz\u0085\u2028.txt");
    const result = secretScanToolResult(report);
    const structured = JSON.parse(result.content[1]!.text);
    expect(structured.skipped).toEqual([
      { root: "state", file: "bad  .txt", reason: "binary" },
      { root: "state", file: "u2028 u2029 .dat", reason: "binary" },
    ]);
    expect(structured.stoppedAt.file).toBe("zz  .txt");
    for (const block of result.content) {
      expect(block.text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/u);
      expect(block.text).toContain("bad  .txt");
      expect(block.text).toContain("u2028 u2029 .dat");
      expect(block.text).toContain("zz  .txt");
    }
  });

  it("scan stops at the injected file limit and discloses the stopping point", async () => {
    const stateRoot = tempDir("xc-secret-budget-");
    const peerRoot = tempDir("xc-secret-budget-peer-");
    for (let index = 0; index < 6; index += 1) writeFileSync(join(stateRoot, `f${String(index).padStart(4, "0")}.txt`), "x");
    const report = await runSecretScan(stateRoot, { XC_MESSAGING_DIR: peerRoot }, {
      maxFiles: 5, maxFileBytes: 2 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024,
    });
    expect(report.scannedFiles).toBe(5);
    expect(report.ok).toBe(false);
    expect(report.stoppedAt).toEqual({ root: "state", file: "f0005.txt", limit: "files" });
  });

  it("a child directory readdir EACCES is counted and disclosed", async () => {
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

  it("equal relative paths retain their state and peer root identity", async () => {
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
