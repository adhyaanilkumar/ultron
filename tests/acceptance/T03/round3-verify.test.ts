// T03 acceptance, tester round-3 verification: a setting written twice.
// Written by the independent tester after round 3. Developers never edit this file.
// API and conventions: see check.test.ts.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const stdDir = join(root, "tests", "fixtures", "check", "std");

type Diag = { code: string; message: string; line: number; column: number; severity: string; file?: string };
type CheckerModule = { checkFile: (file: string, options?: { stdDir?: string }) => Promise<Diag[]> };
const CHECKER = join(root, "src", "checker", "index.ts");
const checker = async () => (await import(/* @vite-ignore */ CHECKER)) as CheckerModule;

const errors = (ds: Diag[]) => ds.filter((d) => d.severity === "error");
const show = (ds: Diag[]) => ds.map((d) => `${d.line}:${d.column} ${d.code} ${d.message}`).join("\n");

const tmpRoot = mkdtempSync(join(tmpdir(), "T03 verify3 "));
let n = 0;
async function checkSource(src: string): Promise<Diag[]> {
  const dir = join(tmpRoot, `case ${n++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "main.vis"), src);
  return (await checker()).checkFile(join(dir, "main.vis"), { stdDir });
}

describe("T03 verify 3: a `tools:` setting written twice", () => {
  it("Bash in a second `tools:` line is bash-forbidden at its string", async () => {
    const ds = await checkSource(`agent A {\n  model: "sonnet"\n  tools: ["Read"]\n  tools: ["Bash"]\n}\n`);
    const hit = errors(ds).find((d) => d.code === "bash-forbidden");
    expect(hit, show(ds)).toBeDefined();
    expect([hit?.line, hit?.column]).toEqual([4, 11]);
  });

  it("a child's second `tools:` line that widens the parent's is tools-widened", async () => {
    const ds = await checkSource(`agent P {
  model: "sonnet"
  tools: ["Read"]
}
agent C extends P {
  tools: ["Read"]
  tools: ["Read", "Write"]
}
`);
    expect(
      errors(ds).some((d) => d.code === "tools-widened"),
      show(ds),
    ).toBe(true);
  });

  it("any setting written twice in one class is an error", async () => {
    const ds = await checkSource(`agent A {\n  model: "sonnet"\n  model: "haiku"\n}\n`);
    expect(errors(ds).length, show(ds)).toBeGreaterThan(0);
  });
});
