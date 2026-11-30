/** v0.10.3 S1: document the nominal 20s budget plus host transport overhead. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function readRepo(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(`../../../${relativePath}`, import.meta.url)), "utf8");
}

describe("v0.10.3 member-add soft-budget wording", () => {
  it("documents approximate 20s return and the measured 9–26ms host overhead", () => {
    for (const file of ["README.md", "CHANGELOG.md", "docs/PROTOCOL.md"]) {
      const text = readRepo(file);
      expect(text, file).toContain("默认约 20 秒返回");
      expect(text, file).toContain("9–26ms");
    }
    const limitations = readRepo("docs/LIMITATIONS.md");
    expect(limitations).toContain("名义缺省 20 秒");
    expect(limitations).toContain("9–26ms");
    expect(readRepo("README.md")).not.toContain("默认 20 秒软预算内返回");
  });
});
