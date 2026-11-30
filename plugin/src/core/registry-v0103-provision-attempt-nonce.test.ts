/** v0.10.3: welcome nonce round-trips the member-add attempt identity. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWakeNonce, readWakeNonce } from "./registry";
import { wakeFile } from "./paths";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "xc-v0103-nonce-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("v0.10.3 wake nonce provisioning attempt", () => {
  it("round-trips provisionAttemptId without changing it", async () => {
    const { token } = await createWakeNonce(root, {
      teamId: "default", agentKey: "m", sid: "sess_m", issuedToSid: "sess_m", name: "m",
      provisionAttemptId: "attempt-1",
    });
    expect((await readWakeNonce(root, token))?.provisionAttemptId).toBe("attempt-1");
  });

  it("legacy tickets without the field keep it undefined", async () => {
    const { token, nonce } = await createWakeNonce(root, {
      teamId: "default", agentKey: "m", sid: "sess_m", issuedToSid: "sess_m", name: "m",
    });
    expect(nonce.provisionAttemptId).toBeUndefined();
    expect((await readWakeNonce(root, token))?.provisionAttemptId).toBeUndefined();
  });

  it("drops a non-string provisionAttemptId while preserving the rest of the ticket", async () => {
    const { token, nonce } = await createWakeNonce(root, {
      teamId: "default", agentKey: "m", sid: "sess_m", issuedToSid: "sess_m", name: "m",
    });
    await writeFile(wakeFile(root, token), JSON.stringify({ ...nonce, provisionAttemptId: 123 }), "utf8");
    expect(await readWakeNonce(root, token)).toEqual(nonce);
  });
});
