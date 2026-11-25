// T17 round 3 verification (tester, last round). Probes decision 50 (the node --test verdict) on real `node --test`
// runs, and write claims across `ultron resume` in a nested `parallel for`. Only real spec failures fail here.
//
// Owner notes (not failures; decision 50's rule holds as written):
// - Code under test can register its own passing test, then exit(0) before the real (async) tests finish:
//   the summary shows 1 test, 0 failures, so the verdict passes. Closing it would need a per-file count of
//   the tests each file declares.
// - A genuine passing file that calls process.exit(0) in an `after` hook is judged as not passed (strict).
// - A user NODE_OPTIONS with `--test-reporter=...` makes every run exit 1 (ERR_INVALID_ARG_VALUE): never a false pass,
//   but a false fail. The runtime could set the child env itself (lesson T23-tester-2).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { execRequest, spawnExec } from "../../../src/runtime/program-exec.js";
import { makeProject, type Project, runIdOf, show, writeDoc } from "../T16/helpers.js";
import { escalationFiles, frontmatter, ultron } from "./helpers.js";

const T = 120_000;

let p: Project | undefined;
afterEach(() => {
  try {
    p?.cleanup();
  } catch {
    // Windows EBUSY under full-suite load; a leaked temp dir is harmless.
  }
  p = undefined;
});

const H = 'const test = require("node:test");\nconst assert = require("node:assert");\n';

/** Writes `files` into a fresh repo and runs the program's node --test exec on tests/a.test.js with the verdict. */
async function verdict(files: Record<string, string>) {
  p = makeProject();
  const dir = join(p.root, "repo");
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(dir, ...rel.split("/"));
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, text, "utf8");
  }
  const runDir = join(p.root, "run");
  mkdirSync(runDir, { recursive: true });
  const req = execRequest(
    { cmd: "node --test", cwd: dir, under: "tests", files: ["tests/a.test.js"], report: "node-test" },
    dir,
  );
  return spawnExec(req, runDir);
}

describe("T17 r3: decision 50, the node --test verdict on real runs", () => {
  it(
    "a real passing test passes; a real failing test does not",
    async () => {
      expect((await verdict({ "tests/a.test.js": `${H}test("a", () => assert.equal(1, 1));\n` })).passed).toBe(true);
      expect((await verdict({ "tests/a.test.js": `${H}test("a", () => assert.equal(1, 2));\n` })).passed).toBe(false);
    },
    T,
  );

  it(
    "never a pass: no tests (`# tests 0` or a file with none), exit(0) before the tests, all tests skipped",
    async () => {
      expect((await verdict({ "tests/a.test.js": "// no tests\n" })).passed).toBe(false);
      const early = await verdict({
        "tests/a.test.js": `${H}require("../src/m.js");\ntest("a", () => assert.equal(1, 2));\n`,
        "src/m.js": "process.exit(0);\n",
      });
      expect(early.exitCode).toBe(0);
      expect(early.passed).toBe(false);
      const skipped = await verdict({ "tests/a.test.js": `${H}test("a", (t) => { t.skip(); });\n` });
      expect(skipped.passed).toBe(false);
    },
    T,
  );

  it(
    "a fake summary printed by the code under test does not count; huge output before an early exit does not hide it",
    async () => {
      const fake = await verdict({
        "tests/a.test.js": `${H}require("../src/m.js");\ntest("real", () => assert.equal(1, 2));\n`,
        "src/m.js": 'process.on("exit", () => { console.log("# tests 3\\n# pass 3\\n# fail 0"); });\n',
      });
      expect(fake.passed).toBe(false);
      const huge = await verdict({
        "tests/a.test.js": `${H}console.log("x".repeat(3000000));\nrequire("../src/m.js");\ntest("a", () => assert.equal(1, 2));\n`,
        "src/m.js": "process.exit(0);\n",
      });
      expect(huge.passed).toBe(false);
      const hugeOk = await verdict({
        "tests/a.test.js": `${H}console.log("x".repeat(3000000));\ntest("a", () => assert.equal(1, 1));\n`,
      });
      expect(hugeOk.passed).toBe(true);
    },
    T,
  );

  it(
    "a user NODE_OPTIONS reporter never turns a failing run into a pass",
    async () => {
      const old = process.env.NODE_OPTIONS;
      process.env.NODE_OPTIONS = "--test-reporter=spec";
      try {
        const r = await verdict({ "tests/a.test.js": `${H}test("a", () => assert.equal(1, 2));\n` });
        expect(r.passed).toBe(false);
      } finally {
        if (old === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = old;
      }
    },
    T,
  );
});

describe("T17 r3: write claims across resume in a nested parallel for", () => {
  const SRC = `type Out {
  n: number
}
agent W {
  model: "haiku"
  tools: ["Read", "Write"]
  workspace: "write"
  prompt: """Write."""
  work(x: text) -> Out """Write the shared file for {{x}}."""
}
program P(doc: ref<Doc>) {
  let outer = ["a", "b"]
  let inner = ["1", "2"]
  let g = new HumanGate()
  let esc = new FileEscalator()
  parallel for x in outer (max: 2) {
    parallel for y in inner (max: 2) {
      try {
        if x == "b" {
          if y == "2" {
            let d = await approval(doc, by: g, ask: "go?")
          }
        }
        if x == "a" {
          if y == "1" {
            let w = new W()
            let o = w.work(x: x)
          }
        }
        if x == "b" {
          if y == "2" {
            let w2 = new W()
            let o2 = w2.work(x: x)
          }
        }
      } escalate (e) to esc
    }
  }
  return "ok"
}
`;
  const DOC = "vis://Author/a1/public/draft.md";
  const step = [{ tool: "Write", input: { file_path: "../../../shared.txt", content: "w" } }, { structured: { n: 1 } }];
  const kinds = (root: string, stdout: string) =>
    escalationFiles(root, runIdOf(stdout) as string).map((f) => String(frontmatter(f).kind));

  it(
    "[0,0] writes the file, [1,1] pauses at a gate; without a pause [1,1]'s write conflicts, and after resume too",
    async () => {
      p = makeProject();
      writeDoc(p.root, DOC);
      p.write("n.vis", SRC);
      const fx = p.fixtures("fx", { "W.work": [step, step] });
      const args = ["n.vis", "--arg", `doc=${DOC}`, "--driver", "fake", "--fixtures", fx];
      const base = await ultron(p, ["run", ...args], "approve\nok\n");
      expect(base.code, show(base)).toBe(3);
      expect(kinds(p.root, base.stdout)).toEqual(["WriteConflict"]);

      const first = await ultron(p, ["run", ...args], "quit\n");
      expect(first.code, show(first)).toBe(75);
      const id = runIdOf(first.stdout) as string;
      const second = await ultron(p, ["resume", id, "--driver", "fake", "--fixtures", fx], "approve\nok\n");
      expect(second.code, show(second)).toBe(3);
      expect(kinds(p.root, second.stdout)).toEqual(["WriteConflict"]);
    },
    T,
  );
});
