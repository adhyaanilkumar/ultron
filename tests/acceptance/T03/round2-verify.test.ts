// T03 acceptance, tester round-2 verification: inputs the first two passes did not try.
// Written by the independent tester after round 2. Developers never edit this file.
// API and conventions: see check.test.ts and round1-verify.test.ts.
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

const tmpRoot = mkdtempSync(join(tmpdir(), "T03 verify2 "));
let n = 0;
async function checkFiles(files: Record<string, string>, main = "main.vis"): Promise<Diag[]> {
  const dir = join(tmpRoot, `case ${n++}`);
  for (const [name, src] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), src);
  }
  return (await checker()).checkFile(join(dir, main), { stdDir });
}

describe("T03 verify 2: cycles and diamonds", () => {
  it("a cycle through a three-file import loop is inheritance-cycle", async () => {
    const ds = await checkFiles({
      "main.vis": `import "x.vis"\nagent A extends C {\n  model: "sonnet"\n}\n`,
      "x.vis": `import "y.vis"\nagent B extends A {\n}\n`,
      "y.vis": `import "main.vis"\nagent C extends B {\n}\n`,
    });
    expect(
      errors(ds).some((d) => d.code === "inheritance-cycle"),
      show(ds),
    ).toBe(true);
  });

  it("a diamond of interfaces (D extends L, R; both extend Base) is not a cycle", async () => {
    const ds = await checkFiles({
      "main.vis": `interface Base {\n  a() -> text\n}\ninterface L extends Base {\n  l() -> text\n}
interface R extends Base {\n  r() -> text\n}\ninterface D extends L, R {\n  d() -> text\n}
agent X implements D, L, R, Base {
  model: "sonnet"
  a() -> text """a"""
  l() -> text """l"""
  r() -> text """r"""
  d() -> text """d"""
}
`,
    });
    expect(ds, show(ds)).toEqual([]);
  });
});

describe("T03 verify 2: bind", () => {
  it("bind to a class that implements the interface through a 3-level ancestor chain is clean", async () => {
    const ds = await checkFiles({
      "main.vis": `interface Base {\n  a() -> text\n}\ninterface I extends Base {\n  b() -> text\n}
agent G implements I {
  model: "sonnet"
  a() -> text """a"""
  b() -> text """b"""
}
agent P extends G {\n}\nagent C extends P {\n}
program Q() {
  bind Base to C
  let x = new Base()
}
`,
    });
    expect(ds, show(ds)).toEqual([]);
  });

  it("new I() where `bind I to C` names an abstract class is an error", async () => {
    const ds = await checkFiles({
      "main.vis": `interface I {\n  a() -> text\n}
abstract agent C implements I {
  model: "sonnet"
  abstract a() -> text
}
program Q() {
  bind I to C
  let x = new I()
}
`,
    });
    const codes = errors(ds).map((d) => d.code);
    expect(codes.length, show(ds)).toBeGreaterThan(0);
    expect(
      codes.every((c) => c === "abstract-new" || c === "bind-not-implemented"),
      show(ds),
    ).toBe(true);
  });
});

describe("T03 verify 2: tools must be a flat list of names (else Bash could slip past the check)", () => {
  it.each([
    ["a bare string", `"Bash"`],
    ["a nested list", `[["Bash"]]`],
  ])("tools as %s is an error", async (_name, value) => {
    const ds = await checkFiles({ "main.vis": `agent A {\n  model: "sonnet"\n  tools: ${value}\n}\n` });
    expect(errors(ds).length, show(ds)).toBeGreaterThan(0);
  });

  it("an empty tools list is clean, and a child of an empty-tools parent cannot add tools", async () => {
    const ok = await checkFiles({
      "main.vis": `agent A {\n  model: "sonnet"\n  tools: []\n}\nagent B extends A {\n  tools: []\n}\n`,
    });
    expect(ok, show(ok)).toEqual([]);
    const bad = await checkFiles({
      "main.vis": `agent A {\n  model: "sonnet"\n  tools: []\n}\nagent B extends A {\n  tools: ["Read"]\n}\n`,
    });
    expect(errors(bad).map((d) => d.code)).toEqual(["tools-widened"]);
  });
});
