// T24: the helpers are proved against hand-made fixtures before any red result is trusted (lessons T18-dev-1).
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  assertionLines,
  diffSnapshots,
  isClean,
  listFiles,
  makeSandbox,
  REPO,
  runVitest,
  type Sandbox,
  SHARED_OUTPUTS,
  snapshot,
  startReaders,
  statusOf,
} from "./helpers.js";

const temps: string[] = [];
const sandboxes: Sandbox[] = [];
afterAll(() => {
  for (const s of sandboxes) s.cleanup();
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ultron-t24-fx-"));
  temps.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("T24 helpers: snapshot and diff on a hand-made tree", () => {
  it("an untouched tree diffs clean; node_modules and .git are skipped", () => {
    const dir = fixture({ "a.txt": "a", "src/gen/x.ts": "x", "node_modules/p/i.js": "n", ".git/HEAD": "h" });
    expect(listFiles(dir)).toEqual(["a.txt", "src/gen/x.ts"]);
    const d = diffSnapshots(snapshot(dir), snapshot(dir));
    expect(isClean(d)).toBe(true);
  });

  it("reports added, removed, changed and touched-only files, and ignores writes under node_modules", () => {
    const dir = fixture({ "keep.txt": "k", "edit.txt": "e1", "touch.txt": "t", "gone.txt": "g" });
    const before = snapshot(dir);
    writeFileSync(join(dir, "edit.txt"), "e2");
    const t = new Date(Date.now() + 60_000);
    utimesSync(join(dir, "touch.txt"), t, t);
    unlinkSync(join(dir, "gone.txt"));
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "new.js"), "n");
    mkdirSync(join(dir, "node_modules", ".vite"), { recursive: true });
    writeFileSync(join(dir, "node_modules", ".vite", "results.json"), "{}");
    const d = diffSnapshots(before, snapshot(dir));
    expect(d).toEqual({ added: ["dist/new.js"], removed: ["gone.txt"], changed: ["edit.txt"], touched: ["touch.txt"] });
    expect(isClean(d)).toBe(false);
  });

  it("rewriting a file with identical bytes still counts (touched)", () => {
    const dir = fixture({ "g.ts": "same" });
    const before = snapshot(dir);
    const t = new Date(Date.now() + 120_000);
    writeFileSync(join(dir, "g.ts"), "same");
    utimesSync(join(dir, "g.ts"), t, t);
    expect(diffSnapshots(before, snapshot(dir)).touched).toEqual(["g.ts"]);
  });
});

describe("T24 helpers: readers of the shared outputs", () => {
  const files = Object.fromEntries(SHARED_OUTPUTS.map((f) => [f, `// ${f}`]));

  it("see nothing when nobody writes", async () => {
    const dir = fixture(files);
    const r = startReaders(dir, 2);
    await sleep(80);
    const res = r.stop();
    expect(res.reads).toBeGreaterThan(0);
    expect(res.events).toEqual([]);
  });

  it("see a delete-and-recreate and a same-bytes rewrite", async () => {
    const dir = fixture(files);
    const r = startReaders(dir, 2);
    await sleep(20);
    const ast = join(dir, "src/language/generated/ast.ts");
    unlinkSync(ast);
    await sleep(40);
    writeFileSync(ast, "// regenerated");
    const idx = join(dir, "dist/index.js");
    const t = new Date(Date.now() + 60_000);
    writeFileSync(idx, "// dist/index.js");
    utimesSync(idx, t, t);
    await sleep(40);
    const { events } = r.stop();
    expect(events.some((e) => e.startsWith("src/language/generated/ast.ts: ENOENT"))).toBe(true);
    expect(events.some((e) => e.startsWith("dist/index.js: rewritten"))).toBe(true);
  });
});

describe("T24 helpers: assertion lines", () => {
  it("collects it() titles and trimmed expect lines", () => {
    const src = [
      'it("one", () => {',
      "    expect(a).toBe(1);",
      '  it("two", () => {});',
      "  const x = 1; // no expect here",
    ].join("\n");
    expect(assertionLines(src)).toEqual({ titles: ["one", "two"], expects: ["expect(a).toBe(1);"] });
  });
});

describe("T24 helpers: sandbox copy and child Vitest", () => {
  it("copies the whole working tree byte for byte, links node_modules, and cleans up without touching the real one", () => {
    const sb = makeSandbox();
    const a = snapshot(REPO);
    const b = snapshot(sb.dir);
    expect([...b.keys()]).toEqual([...a.keys()]);
    for (const [k, e] of a) expect(b.get(k)?.sha256, k).toBe(e.sha256);
    if (process.platform === "win32") expect(lstatSync(join(sb.dir, "node_modules")).isSymbolicLink()).toBe(true);
    // T39, POSIX: node_modules is a real folder whose every entry is a link to the real one (helpers.ts).
    else
      for (const e of readdirSync(join(REPO, "node_modules")))
        expect(lstatSync(join(sb.dir, "node_modules", e)).isSymbolicLink(), e).toBe(true);
    const st = spawnSync("git", ["status", "--porcelain"], { cwd: sb.dir, encoding: "utf8" });
    expect(st.status).toBe(0);
    expect(st.stdout.trim()).toBe("");
    sb.cleanup();
    expect(existsSync(sb.dir)).toBe(false);
    expect(existsSync(join(REPO, "node_modules", "vitest", "package.json"))).toBe(true);
  }, 120_000); // copies the whole tree; slow under full-suite load (round 1: over 5 s)

  it("a child Vitest run of the smoke test passes and itself writes nothing into the copy", async () => {
    const sb = makeSandbox();
    sandboxes.push(sb);
    const before = snapshot(sb.dir);
    const run = await runVitest(sb.dir, ["tests/unit/smoke.test.ts"]);
    expect(run.exitCode, run.output.slice(-3000)).toBe(0);
    const titles = (run.results.get("tests/unit/smoke.test.ts") ?? []).map((r) => r.status);
    expect(titles.length).toBeGreaterThan(0);
    expect(titles.every((s) => s === "passed")).toBe(true);
    expect(statusOf(run, "tests/unit/smoke.test.ts", "no such title")).toBe("missing");
    expect(isClean(diffSnapshots(before, snapshot(sb.dir)))).toBe(true);
  }, 120_000);
});
