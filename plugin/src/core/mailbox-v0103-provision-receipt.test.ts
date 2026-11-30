/** v0.10.3: provisioning receipt is ordinary chat; unknown named frames stay rejected. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendMailbox, createMessage, readMailbox } from "./mailbox";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "xc-v0103-receipt-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("v0.10.3 member-provision-receipt mailbox classification", () => {
  it("receipt is readable and its JSON body remains parseable", async () => {
    const body = JSON.stringify({ type: "member-provision-receipt", teamId: "default", name: "m", state: "ready", at: Date.now(), sessionId: "sess_m" });
    await appendMailbox(root, "default", "ldr", createMessage("engine", "ldr", body));
    const mail = await readMailbox(root, "default", "ldr");
    expect(mail).toHaveLength(1);
    expect(JSON.parse(mail[0]!.content)).toMatchObject({ type: "member-provision-receipt", state: "ready" });
  });

  it("other unknown named JSON frames are still dropped", async () => {
    await appendMailbox(root, "default", "ldr", createMessage("engine", "ldr", JSON.stringify({ type: "unknown-frame", value: 1 })));
    expect(await readMailbox(root, "default", "ldr")).toEqual([]);
  });
});
