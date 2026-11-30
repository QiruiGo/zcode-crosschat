/** v0.10.3 F15: PROTOCOL separates liveness exemption from freshness exemption. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const protocol = readFileSync(fileURLToPath(new URL("../../../docs/PROTOCOL.md", import.meta.url)), "utf8");

describe("v0.10.3 PROTOCOL freshness exemption wording", () => {
  it("lastEventTs is a freshness input without changing sweepOwnerGuard's witness-only liveness exemption", () => {
    expect(protocol).toContain("活性豁免与新鲜度豁免也分开");
    expect(protocol).toContain("`lastEventTs` 可作为 stale 清扫与供给翻平的新鲜度豁免输入");
    expect(protocol).toContain("`sweepOwnerGuard` 的证言-only 活性豁免口径");
    expect(protocol).not.toContain("豁免只认证言");
  });
});
