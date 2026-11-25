// T16 developer unit tests: plain output, exit mapping, source loading and fixtures (src/cli/*).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { UsageError } from "../../src/cli/args.js";
import { EXIT, errorLine, exitCodeOf } from "../../src/cli/exit.js";
import { loadFixtures } from "../../src/cli/fixtures.js";
import { plain, plainWriter } from "../../src/cli/output.js";
import { coreLineCount, loadProject, resolveSource } from "../../src/cli/project.js";
import { VisionError } from "../../src/runtime/index.js";
import { GatePaused } from "../../src/std/natives.js";

const ESC = String.fromCodePoint(0x1b);
const CSI1 = String.fromCodePoint(0x9b);
const BEL = String.fromCodePoint(0x07);
const RLO = String.fromCodePoint(0x202e);

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
function tmp(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron cli unit ")));
  dirs.push(d);
  return d;
}

describe("plain output", () => {
  it("drops ESC, C0 (except TAB, LF), DEL, C1 and bidi controls, keeps text and newlines", () => {
    expect(plain(`a${ESC}[31mred${ESC}[0m${BEL}\tb\r\nc${CSI1}d${RLO}e${String.fromCodePoint(0x7f)}`)).toBe(
      "a[31mred[0m\tb\ncde",
    );
    expect(plain("héllo wörld\n")).toBe("héllo wörld\n");
  });

  it("plainWriter cleans every write", () => {
    const out: string[] = [];
    const w = plainWriter({ write: (s: string) => out.push(s) });
    w.write(`x${ESC}y\n`);
    expect(out).toEqual(["xy\n"]);
  });
});

describe("exit codes", () => {
  it("maps kinds and pauses", () => {
    expect(exitCodeOf(new VisionError("UsageLimit", "limit"))).toBe(EXIT.paused);
    expect(exitCodeOf(new GatePaused("vis://A/a/public/x.md", "Ship?", "quit"))).toBe(75);
    const wrapped = new VisionError("Internal", "Internal failure: Gate paused", [], {
      cause: new GatePaused("vis://A/a/public/x.md", undefined, "stdin ended"),
    });
    expect(exitCodeOf(wrapped)).toBe(75);
    const deep = new Error("outer", { cause: new Error("mid", { cause: wrapped }) });
    expect(exitCodeOf(deep)).toBe(75);
    expect(exitCodeOf(new VisionError("ProgramError", "bad"))).toBe(EXIT.runtime);
    expect(exitCodeOf(new VisionError("Rejected", "no"))).toBe(1);
    expect(exitCodeOf(new Error("x"))).toBe(1);
    expect(exitCodeOf("text")).toBe(1);
    expect(exitCodeOf(new UsageError("u"))).toBe(EXIT.usage);
  });

  it("a cyclic cause chain does not hang", () => {
    const a = new Error("a") as Error & { cause?: unknown };
    const b = new Error("b", { cause: a });
    a.cause = b;
    expect(exitCodeOf(a)).toBe(1);
  });

  it("errorLine names the kind once", () => {
    expect(errorLine(new VisionError("CommandFailed", "boom on purpose"))).toBe("CommandFailed: boom on purpose");
    expect(errorLine(new VisionError("Rejected", "Rejected: not ready"))).toBe("Rejected: not ready");
    expect(errorLine(new Error("plain"))).toBe("Error: plain");
  });
});

describe("resolveSource", () => {
  it("resolves relative and absolute paths, refuses a missing file and a directory", () => {
    const root = tmp();
    mkdirSync(join(root, "sub dir"));
    writeFileSync(join(root, "sub dir", "a b.vis"), "program P() { return 1 }\n");
    expect(resolveSource(root, "sub dir/a b.vis")).toBe(join(root, "sub dir", "a b.vis"));
    expect(resolveSource(root, join(root, "sub dir", "a b.vis").split("\\").join("/"))).toBe(
      join(root, "sub dir", "a b.vis"),
    );
    expect(() => resolveSource(root, "nope.vis")).toThrow(/nope\.vis/);
    expect(() => resolveSource(root, "sub dir")).toThrow(/sub dir/);
    expect(() => resolveSource(root, "")).toThrow(UsageError);
    expect(() => resolveSource(root, "a\0b")).toThrow(UsageError);
  });
});

describe("loadProject", () => {
  it("compiles std/core.vis + the file, with enums, classes and schemas", async () => {
    const root = tmp();
    writeFileSync(join(root, "g.vis"), "program G() {\n  let g = new HumanGate()\n  return 1\n}\n");
    const p = await loadProject(root, join(root, "g.vis"));
    expect(p.errors).toEqual([]);
    expect(p.built?.program?.name).toBe("G");
    expect(Object.keys(p.built?.classes ?? {})).toContain("HumanGate");
    expect(p.built?.enums.Verdict).toEqual(["approve", "changes", "reject", "sendBack"]);
    expect(p.built?.schemas.types.Decision).toBeDefined();
  });

  it("parse errors carry the line of the user's own file", async () => {
    const root = tmp();
    const file = join(root, "bad.vis");
    writeFileSync(file, "program P(x: text) {\n  let y = x;\n  return y\n}\n");
    const p = await loadProject(root, file);
    expect(p.built).toBeUndefined();
    expect(p.errors.length).toBeGreaterThan(0);
    expect(p.errors[0]).toMatch(/bad\.vis:2:\d+: error: /);
    expect(coreLineCount()).toBeGreaterThan(10);
  });

  it("compile errors name their code; the checker gets the user's module and its lines", async () => {
    const root = tmp();
    const two = join(root, "two.vis");
    writeFileSync(two, "program A() {\n  return 1\n}\nprogram B() {\n  return 2\n}\n");
    const p = await loadProject(root, two);
    expect(p.errors.join("\n")).toContain("multiple-programs");
    const ok = join(root, "ok.vis");
    writeFileSync(ok, "program A() {\n  return 1\n}\n");
    let seen = "";
    let decls: string[] = [];
    const q = await loadProject(root, ok, (ast, f) => {
      seen = f;
      decls = ast.decls.map((d) => (d as { name?: string }).name ?? "");
      return [
        { severity: "error", code: "c1", message: "in user", line: 2, column: 3 },
        { severity: "warning", code: "w1", message: "careful" },
      ];
    });
    expect(seen).toBe(ok);
    expect(decls, "the checker sees the user's own module").toEqual(["A"]);
    expect(q.errors).toEqual([`${ok}:2:3: error: in user [c1]`]);
    expect(q.warnings.join("\n")).toContain("careful");
  });
});

describe("loadFixtures", () => {
  it("reads <Class>.<method>.json files as step lists", () => {
    const dir = tmp();
    writeFileSync(join(dir, "A.go.json"), JSON.stringify([[{ structured: 1 }], []]));
    writeFileSync(join(dir, "notes.txt"), "ignored");
    expect(loadFixtures(dir)).toEqual({ "A.go": [[{ structured: 1 }], []] });
  });

  it("refuses a missing dir, bad JSON, a wrong shape and a bad file name", () => {
    const dir = tmp();
    expect(() => loadFixtures(join(dir, "nope"))).toThrow(/nope/);
    writeFileSync(join(dir, "A.go.json"), "[[{ not json");
    expect(() => loadFixtures(dir)).toThrow(/A\.go/);
    writeFileSync(join(dir, "A.go.json"), JSON.stringify({ a: 1 }));
    expect(() => loadFixtures(dir)).toThrow(/A\.go/);
    writeFileSync(join(dir, "A.go.json"), JSON.stringify([[1]]));
    expect(() => loadFixtures(dir)).toThrow(/A\.go/);
    rmSync(join(dir, "A.go.json"));
    writeFileSync(join(dir, "nomethod.json"), "[]");
    expect(() => loadFixtures(dir)).toThrow(UsageError);
  });
});
