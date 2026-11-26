// T03 acceptance, tester round-1 verification: inputs the first test pass did not try.
// Written by the independent tester after round 1. Developers never edit this file.
// API and conventions: see check.test.ts. New stable code:
//   inheritance-cycle   `extends` chain (agent or interface) that reaches its own class -> the `extends` target
//                       name of at least one class in the cycle; the check must still terminate.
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

const tmpRoot = mkdtempSync(join(tmpdir(), "T03 verify "));
let n = 0;
async function checkFiles(files: Record<string, string>, main = "main.ult"): Promise<Diag[]> {
  const dir = join(tmpRoot, `case ${n++}`);
  for (const [name, src] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), src);
  }
  return (await checker()).checkFile(join(dir, main), { stdDir });
}

describe("T03 verify: inheritance cycles give a diagnostic, not silence or a hang", () => {
  it("an agent extending itself is inheritance-cycle at the extends target", async () => {
    const ds = await checkFiles({ "main.ult": `agent A extends A {\n  model: "sonnet"\n}\n` });
    const hit = errors(ds).find((d) => d.code === "inheritance-cycle");
    expect(hit, show(ds)).toBeDefined();
    expect([hit?.line, hit?.column]).toEqual([1, 17]);
  });

  it("A extends B extends A is inheritance-cycle", async () => {
    const ds = await checkFiles({
      "main.ult": `agent A extends B {\n  model: "sonnet"\n}\nagent B extends A {\n  model: "sonnet"\n}\n`,
    });
    const hits = errors(ds).filter((d) => d.code === "inheritance-cycle");
    expect(hits.length, show(ds)).toBeGreaterThan(0);
    for (const h of hits) expect(["1:17", "4:17"]).toContain(`${h.line}:${h.column}`);
  });

  it("a cycle across two imported files is inheritance-cycle", async () => {
    const ds = await checkFiles({
      "main.ult": `import "other.ult"\nagent A extends B {\n  model: "sonnet"\n}\n`,
      "other.ult": `import "main.ult"\nagent B extends A {\n  model: "sonnet"\n}\n`,
    });
    expect(
      errors(ds).some((d) => d.code === "inheritance-cycle"),
      show(ds),
    ).toBe(true);
  });

  it("interface I extends J extends I is inheritance-cycle", async () => {
    const ds = await checkFiles({
      "main.ult": `interface I extends J {\n  a() -> text\n}\ninterface J extends I {\n  b() -> text\n}\n`,
    });
    expect(
      errors(ds).some((d) => d.code === "inheritance-cycle"),
      show(ds),
    ).toBe(true);
  });

  it("a 300-class cycle terminates quickly with inheritance-cycle", async () => {
    let src = `agent C0 extends C299 {\n  model: "sonnet"\n}\n`;
    for (let i = 1; i < 300; i++) src += `agent C${i} extends C${i - 1} {\n}\n`;
    const t = Date.now();
    const ds = await checkFiles({ "main.ult": src });
    expect(Date.now() - t).toBeLessThan(5000);
    expect(
      errors(ds).some((d) => d.code === "inheritance-cycle"),
      show(ds.slice(0, 5)),
    ).toBe(true);
  });
});

describe("T03 verify: Bash in any form is forbidden", () => {
  it('a permission-rule form "Bash(npm test)" is bash-forbidden (it would grant Bash to the SDK)', async () => {
    const ds = await checkFiles({
      "main.ult": `agent A {\n  model: "sonnet"\n  tools: ["Read", "Bash(npm test)"]\n}\n`,
    });
    const hit = errors(ds).find((d) => d.code === "bash-forbidden");
    expect(hit, show(ds)).toBeDefined();
    expect([hit?.line, hit?.column]).toEqual([3, 19]);
  });
});

describe("T03 verify: the std stub's Escalator.escalate (soft keyword) checks clean", () => {
  it("a class implementing Escalator with an escalate method, used in try ... escalate, is clean", async () => {
    const ds = await checkFiles({
      "main.ult": `agent Logger implements Escalator {
  model: "haiku"
  escalate(error: Escalation) -> Escalation """Log {{error}}."""
}
program P() {
  let l = new Logger()
  try {
    let a = 1
  } escalate (e) to l
}
`,
    });
    expect(ds, show(ds)).toEqual([]);
  });
});
