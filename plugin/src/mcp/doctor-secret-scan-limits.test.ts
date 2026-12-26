import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DOCTOR_ACTION_SHAPE } from "./server.js";
import { DoctorSecretScan, registerDoctorTool, SecretScanLimits } from "./doctor-tool.js";

const dirs: string[] = [];
const limits: SecretScanLimits = { maxFiles: 5, maxFileBytes: 16, maxTotalBytes: 64 };
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function scan(stateRoot: string, peerRoot: string): Promise<DoctorSecretScan> {
  const server = new McpServer({ name: "secret-scan-limits-test", version: "0.0.0" });
  registerDoctorTool(server, {
    version: "0.0.0", env: { XC_MESSAGING_DIR: peerRoot }, cwd: stateRoot,
    stateRoot, actionShape: DOCTOR_ACTION_SHAPE, secretScanLimits: limits,
  });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "secret-scan-limits-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({ name: "xc_doctor", arguments: { action: "secret-scan" } }) as unknown as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    };
    expect(result.isError).toBeFalsy();
    expect(result.content).toHaveLength(2);
    return JSON.parse(result.content[1]!.text) as DoctorSecretScan;
  } finally {
    await client.close();
    await server.close();
  }
}

function roots(): { stateRoot: string; peerRoot: string } {
  const stateRoot = tempDir("xc-scan-limits-state-");
  const peerRoot = tempDir("xc-scan-limits-peer-");
  return { stateRoot, peerRoot };
}

describe("xc_doctor secret-scan limits", () => {
  it("completes successfully when exactly the file budget is used", async () => {
    const { stateRoot, peerRoot } = roots();
    for (let index = 0; index < limits.maxFiles; index += 1) {
      writeFileSync(join(stateRoot, `a${String(index).padStart(4, "0")}.txt`), "x");
    }
    const report = await scan(stateRoot, peerRoot);
    expect(report.ok).toBe(true);
    expect(report.stoppedAt).toBeUndefined();
    expect(report.scannedFiles).toBe(limits.maxFiles);
  });

  it("points at the first unscanned file beyond the file budget", async () => {
    const { stateRoot, peerRoot } = roots();
    for (let index = 0; index <= limits.maxFiles; index += 1) {
      writeFileSync(join(stateRoot, `a${String(index).padStart(4, "0")}.txt`), "x");
    }
    const report = await scan(stateRoot, peerRoot);
    expect(report.ok).toBe(false);
    expect(report.stoppedAt).toEqual({ root: "state", file: "a0005.txt", limit: "files" });
    expect(report.scannedFiles).toBe(limits.maxFiles);
  });

  it("completes successfully when the total byte budget is exactly used", async () => {
    const { stateRoot, peerRoot } = roots();
    const chunk = Buffer.alloc(limits.maxFileBytes, "a");
    for (let index = 0; index < limits.maxTotalBytes / limits.maxFileBytes; index += 1) {
      writeFileSync(join(stateRoot, `p${String(index).padStart(2, "0")}.txt`), chunk);
    }
    const report = await scan(stateRoot, peerRoot);
    expect(report.ok).toBe(true);
    expect(report.stoppedAt).toBeUndefined();
    expect(report.scannedFiles).toBe(limits.maxTotalBytes / limits.maxFileBytes);
  });

  it("points at the next file when one byte exceeds the total byte budget", async () => {
    const { stateRoot, peerRoot } = roots();
    const chunk = Buffer.alloc(limits.maxFileBytes, "a");
    for (let index = 0; index < limits.maxTotalBytes / limits.maxFileBytes; index += 1) {
      writeFileSync(join(stateRoot, `p${String(index).padStart(2, "0")}.txt`), chunk);
    }
    writeFileSync(join(stateRoot, "zz-extra.txt"), "x");
    const report = await scan(stateRoot, peerRoot);
    expect(report.ok).toBe(false);
    expect(report.stoppedAt).toEqual({ root: "state", file: "zz-extra.txt", limit: "bytes" });
    expect(report.scannedFiles).toBe(limits.maxTotalBytes / limits.maxFileBytes);
  });

  it("scans a file exactly at the single-file byte limit", async () => {
    const { stateRoot, peerRoot } = roots();
    writeFileSync(join(stateRoot, "exact.txt"), Buffer.alloc(limits.maxFileBytes, "a"));
    const report = await scan(stateRoot, peerRoot);
    expect(report.ok).toBe(true);
    expect(report.stoppedAt).toBeUndefined();
    expect(report.scannedFiles).toBe(1);
    expect(report.skipped).toEqual([]);
  });

  it("skips a file one byte over the single-file byte limit", async () => {
    const { stateRoot, peerRoot } = roots();
    writeFileSync(join(stateRoot, "over.txt"), Buffer.alloc(limits.maxFileBytes + 1, "a"));
    const report = await scan(stateRoot, peerRoot);
    expect(report.ok).toBe(false);
    expect(report.stoppedAt).toBeUndefined();
    expect(report.scannedFiles).toBe(0);
    expect(report.skipped).toEqual([{ root: "state", file: "over.txt", reason: "too-large" }]);
  });
});
