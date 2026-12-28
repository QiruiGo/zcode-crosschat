import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendMailbox, createMessage, readMailbox } from "../core/mailbox.js";
import { engineLogFile } from "../core/paths.js";
import { findInflightWakeNonce } from "../core/registry.js";
import { newTeamState, writeTeam } from "../core/teamstate.js";
import type { SpawnResumeOptions, SpawnResumeResult } from "./resume-cli.js";
import {
  attemptWake,
  findProviderFailureEvidence,
  findWakeCompletionAfterFailure,
  findWakeFailureEvidence,
  type WakeRequest,
} from "./wake.js";

let root: string;
const timers: NodeJS.Timeout[] = [];
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "xc-wake-multiline-")); });
afterEach(() => {
  vi.restoreAllMocks();
  for (const timer of timers.splice(0)) clearTimeout(timer);
  rmSync(root, { recursive: true, force: true });
});

function events(): Array<Record<string, unknown>> {
  const file = engineLogFile(root);
  return existsSync(file)
    ? readFileSync(file, "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line))
    : [];
}

async function waitFor(predicate: () => boolean): Promise<boolean> {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

const prettySessionFailure = '{\n  "error": "Session not found: sid-b"\n}\n';
const compactSessionFailure = '{"error":"Session not found: sid-b"}';
const successObject = '{\n  "response": "done",\n  "usage": {"total_tokens": 1},\n  "error": null\n}\n';
const windowsPath = "C" + ":/tmp/x";

describe("multiline failure evidence", () => {
  it("uses the compact single-line form as generic failure evidence", () => {
    expect(findWakeFailureEvidence(prettySessionFailure)).toBe(compactSessionFailure);
    expect(findWakeFailureEvidence(compactSessionFailure)).toBe(compactSessionFailure);
  });

  it("masks and truncates compact multiline failure evidence", () => {
    const credential = "sk-" + "abcdefghijklmnop";
    const text = `{\n  "error": "Session not found: sid-b ${credential} ${windowsPath} user=private-user ${"x".repeat(300)}"\n}\n`;
    const evidence = findWakeFailureEvidence(text)!;
    expect(evidence).toHaveLength(200);
    expect(evidence).toContain("Session not found: sid-b");
    expect(evidence).not.toContain(credential);
    expect(evidence).not.toContain(windowsPath);
    expect(evidence).not.toContain("private-user");
    expect(evidence).toContain("[path]");
  });

  it.each([
    ["quota exhausted", "provider-quota"],
    ["AuthenticationError: invalid api key", "provider-auth"],
    ["RateLimitError: Too many requests", "provider-rate-limit"],
    ["APICallError: 502 Bad Gateway", "provider-http-502"],
  ])("classifies the top-level error of a multiline failure like its single-line form: %s", (error, reason) => {
    expect(findProviderFailureEvidence(`{\n  "error": ${JSON.stringify(error)}\n}\n`)?.reason).toBe(reason);
    expect(findProviderFailureEvidence(`{"error":${JSON.stringify(error)}}\n`)?.reason).toBe(reason);
  });

  it.each([
    ['{"success":false,"message":"quota exhausted"}', "provider-quota"],
    ['{"isError":true,"message":"APICallError: 502 Bad Gateway"}', "provider-http-502"],
    ['{"error":{"message":"quota exhausted"}}', "provider-quota"],
  ])("classifies the compact failure object rather than only its error string: %s", (compact, reason) => {
    const multiline = JSON.stringify(JSON.parse(compact), null, 2) + "\n";
    expect(findProviderFailureEvidence(multiline)?.reason).toBe(reason);
    expect(findProviderFailureEvidence(compact)?.reason).toBe(reason);
  });

  it.each([
    `unauthorized access to "${windowsPath}"`,
    `APICallError: unauthorized access to "${windowsPath}"`,
    "status401",
    "statusCode401",
  ])("does not classify decoded filesystem paths or status identifiers as auth: %s", (error) => {
    const compact = `{"error":${JSON.stringify(error)}}`;
    const multiline = JSON.stringify(JSON.parse(compact), null, 2) + "\n";
    expect(findProviderFailureEvidence(compact)?.reason).toBeUndefined();
    expect(findProviderFailureEvidence(multiline)?.reason).toBeUndefined();
  });

  it.each([
    '{"error":"status: 401"}',
    '{"error":"AuthenticationError: invalid api key"}',
    '{"error":"HTTP 401 Unauthorized"}',
  ])("keeps genuine authentication evidence classified: %s", (compact) => {
    const multiline = JSON.stringify(JSON.parse(compact), null, 2) + "\n";
    expect(findProviderFailureEvidence(compact)?.reason).toBe("provider-auth");
    expect(findProviderFailureEvidence(multiline)?.reason).toBe("provider-auth");
  });

  it.each([
    '{"response":"partial","success":false,"error":"HTTP 401"}',
    '{"response":"partial","error":"APICallError: HTTP 503 Service Unavailable"}',
  ])("parses the whole failure before applying a response-shaped success boundary: %s", (compact) => {
    const multiline = JSON.stringify(JSON.parse(compact), null, 2) + "\n";
    expect(findWakeFailureEvidence(multiline)).toBe(compact);
    expect(findWakeFailureEvidence(multiline)?.length).toBe(findWakeFailureEvidence(compact)?.length);
  });

  it("classifies compact and multiline provider failures identically", () => {
    for (const [error, reason] of [
      ["APICallError: HTTP 401 Unauthorized", "provider-auth"],
      ["HTTP 503 Service Unavailable", "provider-http-502"],
      ["HTTP 429 Too Many Requests", "provider-rate-limit"],
    ] as const) {
      const compact = JSON.stringify({ response: "partial", success: false, error });
      const multiline = JSON.stringify(JSON.parse(compact), null, 2) + "\n";
      expect(findWakeFailureEvidence(multiline)).toBe(compact);
      expect(findProviderFailureEvidence(multiline)?.reason).toBe(findProviderFailureEvidence(compact)?.reason);
      expect(findProviderFailureEvidence(multiline)?.reason).toBe(reason);
    }
  });

  it.each([
    '{"response":"partial",\n"success":false,"error":"HTTP 401"}',
    '{"response":"partial",\n"success":false,\n"error":"HTTP 401"',
  ])("does not let an unclosed response-shaped failure line become a success boundary: %s", (text) => {
    expect(findWakeFailureEvidence(text)).toBeDefined();
    expect(findProviderFailureEvidence(text)?.reason).toBe("provider-auth");
  });

  it("keeps numeric path segments from overriding a contextual HTTP 429", () => {
    for (const path of ["/fixture/503.txt", "/fixture/502.txt"]) {
      const compact = JSON.stringify({ error: `HTTP 429 Too Many Requests at ${path}` });
      const multiline = JSON.stringify(JSON.parse(compact), null, 2);
      expect(findProviderFailureEvidence(compact)?.reason).toBe("provider-rate-limit");
      expect(findProviderFailureEvidence(multiline)?.reason).toBe("provider-rate-limit");
    }
    expect(findProviderFailureEvidence('{"error":"HTTP 429 Too Many Requests at /fixture/file.txt"}')?.reason)
      .toBe("provider-rate-limit");
    expect(findProviderFailureEvidence('{"error":"HTTP 503 Service Unavailable at /fixture/file.txt"}')?.reason)
      .toBe("provider-http-502");
    expect(findProviderFailureEvidence('{"error":"HTTP 503 Service Unavailable","status":429}')?.reason)
      .toBe("provider-rate-limit");
    expect(findProviderFailureEvidence('{"error":"HTTP 503 Service Unavailable"}\n'
      + '{"error":"HTTP 429 Too Many Requests","status":429}')?.reason)
      .toBe("provider-http-502");
  });

  it("uses object-level failure semantics for compact and multiline neutral objects", () => {
    const compact = JSON.stringify({ meta: { success: false } });
    const multiline = JSON.stringify({ meta: { success: false } }, null, 2);
    expect(findWakeFailureEvidence(compact)).toBeUndefined();
    expect(findWakeFailureEvidence(multiline)).toBeUndefined();
  });

  it("does not treat multiline success or neutral objects as generic failures", () => {
    expect(findWakeFailureEvidence(successObject)).toBeUndefined();
    expect(findWakeFailureEvidence('{\n  "message": "quota exhausted"\n}\n')).toBeUndefined();
    expect(findWakeFailureEvidence('{\n  "response": "done",\n  "error": null\n}\n')).toBeUndefined();
  });

  it("keeps oversized nested JSON candidates outside the extraction budget", () => {
    const malformedPrefix = "{\n".repeat(250) + "}\n".repeat(250);
    const inner = ['{', '  "error": "boom",', ...Array.from({ length: 200 }, (_, index) => `  "pad${index}": ${index},`), '}'].join("\n");
    const wrapper = `{\n  "inner":\n${inner}\n}\n`;
    expect(findWakeFailureEvidence(malformedPrefix + wrapper)).toBeUndefined();
  });

  it("recognizes only standalone exception classes that start with an uppercase letter", () => {
    for (const line of ["RateLimitError: Too many requests", "TypeError: x is undefined", "EvalError: x"]) {
      expect(findWakeFailureEvidence(line)).toBe(line);
    }
    expect(findProviderFailureEvidence("RateLimitError: Too many requests\n")?.reason).toBe("provider-rate-limit");
    for (const line of [
      "Errorless: ordinary text", "RateLimitErrorish: ordinary text",
      "onError: none", "hasError=false", "lastError: null", "userError: ignored",
      "noError: true", "warningError: benign", "_Error: x", "$Error: x",
      "2026-01-01T00:00:00Z onError: none", "[2026-01-01T00:00:00Z] hasError=false",
    ]) {
      expect(findWakeFailureEvidence(line)).toBeUndefined();
    }
  });

  it.each([
    ['Error: boom\n{"projection":{"status":"idle"}}\n', 2],
    ['Error: boom\n{"response":null,"usage":null}\n', 2],
    ['Error: boom\n{"ts":1,"projection":{"status":"idle"}}\n', 2],
    ['Error: boom\n  at x\n{"ts":1,"projection":{"status":"idle"}}\n', 3],
  ])("does not count boundary or completion lines in the failure block tail", (text, completedLines) => {
    expect(findWakeCompletionAfterFailure(text)).toBe(completedLines);
  });

  it("stops scanning immediately after the first failure evidence", () => {
    const parse = vi.spyOn(JSON, "parse");
    const text = "Error: boom\n" + '{"sentinel":1}\n'.repeat(50);
    expect(findWakeFailureEvidence(text)).toBe("Error: boom");
    expect(parse.mock.calls.length).toBeLessThanOrEqual(8);
    expect(parse.mock.calls.some(([value]) => String(value).includes("sentinel"))).toBe(false);
  });

  it.each([
    ['Error: boom\n{"projection":{"status":"idle"}}\ntrailing line\n', 2],
    ['Error: boom\n  {"projection":{"status":"idle"}}\n  trailing line\n', 2],
  ])("treats a completion-shaped continuation as a hard failure-block boundary", (text, completedLines) => {
    expect(findWakeCompletionAfterFailure(text)).toBe(completedLines);
  });

  it("does not treat a completion-shaped nested continuation as turn completion", () => {
    const text = '{\n  "error": "boom",\n  "details": [\n    {"response":null,"usage":null}\n  ]\n}\n';
    expect(findWakeCompletionAfterFailure(text)).toBeUndefined();
  });

  it("searches after the whole multiline failure, not a completion-shaped nested continuation", () => {
    const text = '{\n  "error": "boom",\n  "details": [\n    {"response":null,"usage":null}\n  ]\n}\n'
      + '{"response":"done","usage":{"total_tokens":1}}\n';
    expect(findWakeCompletionAfterFailure(text)).toBe(7);
  });

  it("uses the end of a multiline failure when looking for later completion", () => {
    expect(findWakeCompletionAfterFailure(prettySessionFailure + '{"response":"done","usage":{"total_tokens":1}}\n'))
      .toBe(4);
  });
});

describe("attemptWake multiline failure recovery", () => {
  it("projects child diagnostics out of receipts, audit and lead notifications", async () => {
    const now = Date.now();
    const team = newTeamState({ teamId: "default", founderKey: "lead", now });
    team.members.push(
      { key: "lead", sessionId: "", role: "worker", joinedAt: now, lastSeen: now },
      { key: "b", sessionId: "sid-b", role: "worker", joinedAt: now, lastSeen: now },
    );
    await writeTeam(root, team);
    const message = createMessage("a", "b", "body");
    await appendMailbox(root, "default", "b", message);
    const registry = await import("../core/registry.js");
    const realCreate = (await vi.importActual<typeof registry>("../core/registry.js")).createWakeNonce;
    let ticketToken = "";
    vi.spyOn(registry, "createWakeNonce").mockImplementation(async (...args) => {
      const created = await realCreate(...args);
      ticketToken = created.token;
      return created;
    });
    const secret = "sk-" + "A1b2".repeat(8);
    const faultPath = "C" + ":/private path/file";
    const request: WakeRequest = {
      stateRoot: root, teamId: "default", toAgentKey: "b", toSessionId: "sid-b", workspace: root,
      reason: "message", receiptIds: [message.id], ticket: "body",
      env: { XC_WAKE_ENABLED: "true", XC_MEM_WAKE_GATE: "off", XC_WAKE_RECEIPT_RECHECK_MS: "0", XC_WAKE_RECEIPT_RECHECK_ROUNDS: "0" },
      cfg: { zcodeExe: "Z.exe", zcodeCjs: "z.cjs" }, watchWindowMs: 50, watchPollMs: 10, lifecycleWindowMs: 50,
      spawn: (opts: SpawnResumeOptions): SpawnResumeResult => {
        mkdirSync(dirname(opts.logFile), { recursive: true });
        appendFileSync(opts.logFile, `Error: failed opening ${ticketToken} ${faultPath}\nuser=private-user secret=${secret}\n`);
        return { pid: 4242, logFile: opts.logFile };
      },
    };
    const result = await attemptWake(request);
    expect(result.failureEvidence).toBe("wake-child-failed");
    const { nonce: _internalToken, ...publicResult } = result;
    const outputs = [JSON.stringify(publicResult), JSON.stringify(events()), JSON.stringify(await readMailbox(root, "default", "lead"))];
    for (const output of outputs) {
      for (const value of [ticketToken, faultPath, "private-user", secret, "failed opening"]) expect(output).not.toContain(value);
    }
  });

  it("does not report receipt failure after a completion boundary and trailing line", async () => {
    const now = Date.now();
    const team = newTeamState({ teamId: "default", founderKey: "lead", now });
    team.members.push(
      { key: "lead", sessionId: "", role: "worker", joinedAt: now, lastSeen: now },
      { key: "b", sessionId: "sid-b", role: "worker", joinedAt: now, lastSeen: now },
    );
    await writeTeam(root, team);
    const message = createMessage("a", "b", "completed body");
    await appendMailbox(root, "default", "b", message);
    const request: WakeRequest = {
      stateRoot: root, teamId: "default", toAgentKey: "b", toSessionId: "sid-b", workspace: root,
      reason: "message", receiptIds: [message.id], ticket: "completed body",
      env: { XC_WAKE_ENABLED: "true", XC_MEM_WAKE_GATE: "off", XC_WAKE_RECEIPT_RECHECK_MS: "0", XC_WAKE_RECEIPT_RECHECK_ROUNDS: "1" },
      cfg: { zcodeExe: "Z.exe", zcodeCjs: "z.cjs" }, watchWindowMs: 50, watchPollMs: 10, lifecycleWindowMs: 50,
      spawn: (opts: SpawnResumeOptions): SpawnResumeResult => {
        mkdirSync(dirname(opts.logFile), { recursive: true });
        appendFileSync(opts.logFile, 'Error: first\n{"projection":{"status":"idle"}}\ntrailing\n');
        return { pid: 4242, logFile: opts.logFile };
      },
    };
    const result = await attemptWake(request);
    expect(result.wakeFailureSeen).not.toBe(true);
    expect(result.failureEvidence).toBeUndefined();
  });

  it.each([
    ["single-line", compactSessionFailure + "\n"],
    ["multiline", prettySessionFailure],
  ])("records failure, releases the nonce, and retries once for a %s session failure", async (_shape, text) => {
    const now = Date.now();
    const team = newTeamState({ teamId: "default", founderKey: "lead", now });
    team.members.push(
      { key: "lead", sessionId: "", role: "worker", joinedAt: now, lastSeen: now },
      { key: "b", sessionId: "sid-b", role: "worker", joinedAt: now, lastSeen: now },
    );
    await writeTeam(root, team);
    const message = createMessage("a", "b", "retry body");
    await appendMailbox(root, "default", "b", message);
    const captured: SpawnResumeOptions[] = [];
    const request: WakeRequest = {
      stateRoot: root, teamId: "default", toAgentKey: "b", toSessionId: "sid-b", workspace: root,
      reason: "message", receiptIds: [message.id], ticket: "retry body",
      env: { XC_WAKE_ENABLED: "true", XC_MEM_WAKE_GATE: "off", XC_WAKE_RECEIPT_RECHECK_MS: "0", XC_WAKE_RECEIPT_RECHECK_ROUNDS: "0" },
      cfg: { zcodeExe: "Z.exe", zcodeCjs: "z.cjs" }, watchWindowMs: 1500, watchPollMs: 10, lifecycleWindowMs: 100,
      pidAliveProbe: () => false,
      spawn: (opts: SpawnResumeOptions): SpawnResumeResult => {
        captured.push(opts);
        mkdirSync(dirname(opts.logFile), { recursive: true });
        appendFileSync(opts.logFile, text);
        return { pid: 4242, logFile: opts.logFile };
      },
    };
    await attemptWake(request);
    expect(await waitFor(() => events().some((event) => event["event"] === "wake-retry-failed")), JSON.stringify(events())).toBe(true);
    expect(captured).toHaveLength(2);
    expect(events().filter((event) => event["event"] === "wake-failed")).toHaveLength(1);
    expect(events().find((event) => event["event"] === "wake-failed")).toMatchObject({
      where: "wake-child", error: "session-not-found",
    });
    expect(events().filter((event) => event["event"] === "wake-retry")).toHaveLength(1);
    expect(events().filter((event) => event["event"] === "wake-retry-failed")).toHaveLength(1);
    expect((await readMailbox(root, "default", "b"))[0]!.deliveryClaimedAt).toBeUndefined();
    expect(await findInflightWakeNonce(root, "b", { teamId: "default" })).toBeUndefined();
  });
});
