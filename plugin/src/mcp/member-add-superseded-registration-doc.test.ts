/** v0.10.3: document rejection of late registration from superseded supply turns. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function readRepo(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(`../../../${relativePath}`, import.meta.url)), "utf8");
}

describe("v0.10.3 superseded welcome registration wording", () => {
  it("CHANGELOG, PROTOCOL §5.5 and LIMITATIONS 32 all state the late-registration rejection", () => {
    for (const file of ["CHANGELOG.md", "docs/PROTOCOL.md", "docs/LIMITATIONS.md"]) {
      expect(readRepo(file), file).toContain("被取代的供给回合晚到的注册会被拒绝");
    }
  });
});
