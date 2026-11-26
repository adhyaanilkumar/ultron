// T17 round 2 verification (tester). Probes the round-2 changes: write claims in `ultron run`/`resume`, the
// owner-fixed test command (`exec ... under:, files:`), and the FakeDriver `when` step. Tests marked REAL GAP assert
// the spec's behaviour and are expected to fail until it is fixed.
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadProject } from "../../../src/cli/project.js";
import { execRequest } from "../../../src/runtime/program-exec.js";
import { makeProject, type Project, REPO, runIdOf, show, writeDoc } from "../T16/helpers.js";
import {
  escalationFiles,
  FIXTURES,
  frontmatter,
  isInside,
  makeSdlcProject,
  RUN_TIMEOUT,
  readFixtures,
  SDLC_VIS,
  sdlcRun,
  stepTarget,
  toyRepo,
  ultron,
  writeFixtures,
} from "./helpers.js";

const T = RUN_TIMEOUT + 30_000;
const WIN = process.platform === "win32";

let p: Project | undefined;
afterEach(() => {
  try {
    p?.cleanup();
  } catch {
    // Windows EBUSY under full-suite load; a leaked temp dir is harmless.
  }
  p = undefined;
});

function kindsOf(root: string, stdout: string): string[] {
  const id = runIdOf(stdout);
  return id === undefined ? [] : escalationFiles(root, id).map((f) => String(frontmatter(f).kind));
}

describe("T17 r2: exec `under:`/`files:` keeps agent-named files inside <repo>/tests", () => {
  function repo(): string {
    p = makeProject();
    const r = join(p.root, "repo");
    mkdirSync(join(r, "tests", "acceptance"), { recursive: true });
    mkdirSync(join(r, "src"), { recursive: true });
    writeFileSync(join(r, "tests", "acceptance", "a.test.js"), "\n", "utf8");
    return r;
  }
  const req = (cwd: string, files: unknown, under: unknown = "tests") =>
    execRequest({ cmd: "node --test", cwd, under, files }, cwd);

  it("a plain file inside tests/ is appended as one argv entry; the command stays the program's", () => {
    const r = repo();
    const x = req(r, ["tests/acceptance/a.test.js"]);
    expect(x.argv).toEqual(["node", "--test", "tests/acceptance/a.test.js"]);
  });

  it("refuses `..`, absolute paths, the folder itself, options, spaces, non-text and a bad `under`", () => {
    const r = repo();
    for (const f of [
      "../x.js",
      "tests/../src/x.js",
      "tests/acceptance/../../src/x.js",
      join(r, "tests", "acceptance", "a.test.js"),
      "/etc/passwd",
      "C:/Windows/win.ini",
      "tests",
      "tests/",
      "-e",
      "--test-only",
      "tests/a b.js",
      "",
      "src/x.js",
    ]) {
      expect(() => req(r, [f]), f).toThrow(/exec:/);
    }
    expect(() => req(r, [1])).toThrow(/exec:/);
    expect(() => req(r, "tests/acceptance/a.test.js")).toThrow(/exec:/);
    for (const u of ["", "..", "../repo2", join(r, "tests")]) expect(() => req(r, ["tests/a.js"], u)).toThrow(/exec:/);
    // `files` without `under` (the key left out, not defaulted).
    expect(() => execRequest({ cmd: "node --test", cwd: r, files: ["tests/a.js"] }, r)).toThrow(/exec:/);
  });

  it.runIf(WIN)("case variants of tests/ are the same folder (allowed); of a sibling are refused", () => {
    const r = repo();
    expect(req(r, ["TESTS/acceptance/a.test.js"]).argv.at(-1)).toBe("TESTS/acceptance/a.test.js");
    expect(() => req(r, ["SRC/x.js"])).toThrow(/exec:/);
  });

  it("a junction inside tests/ that points outside is refused (the path is realpath-checked)", () => {
    const r = repo();
    symlinkSync(join(r, "src"), join(r, "tests", "link"), "junction");
    writeFileSync(join(r, "src", "evil.test.js"), "\n", "utf8");
    expect(() => req(r, ["tests/link/evil.test.js"])).toThrow(/exec:/);
  });

  it("an empty list runs the plain command; a glob inside tests/ stays inside tests/", () => {
    const r = repo();
    expect(req(r, []).argv).toEqual(["node", "--test"]);
    expect(req(r, ["tests/**/*.test.js"]).argv.at(-1)).toBe("tests/**/*.test.js");
    expect(() => req(r, ["tests/../**/*.js"])).toThrow(/exec:/);
  });

  it("in sdlc.vis the exec command and `under` are literals: no agent output reaches them", async () => {
    p = makeSdlcProject();
    const l = await loadProject(p.root, join(p.root, ...SDLC_VIS.split("/")));
    const execs: { args: { name: string; value: { kind: string; value?: unknown } }[] }[] = [];
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") {
        if ((v as { kind?: unknown }).kind === "exec") execs.push(v as (typeof execs)[number]);
        Object.values(v).forEach(walk);
      }
    };
    walk(l.built?.program);
    expect(execs.length).toBeGreaterThan(0);
    for (const e of execs) {
      for (const name of ["cmd", "under"]) {
        const a = e.args.find((x) => x.name === name);
        expect(a?.value.kind, `${name} is a literal`).toBe("lit");
      }
    }
  });
});

describe("T17 r2: the FakeDriver `when` step is fake-only", () => {
  it("SdkDriver never reads fixtures or `when`", () => {
    const sdk = readFileSync(join(REPO, "src", "session", "sdk-driver.ts"), "utf8");
    expect(sdk).not.toMatch(/\bwhen\b|fixture|FakeStep/);
  });
});

describe("T17 r2: write claims in `ultron run` and `ultron resume` (spec 4.1)", () => {
  it(
    "two fixture tasks writing one repo file: the second is a WriteConflict (exit 3)",
    async () => {
      p = makeSdlcProject();
      const proj = p;
      const fx = readFixtures(join(proj.root, ...FIXTURES.pass.split("/")));
      // Every Developer.build step that writes slugify.js now runs for every task (drop its `when`).
      let n = 0;
      for (const call of fx["Developer.build"] ?? []) {
        for (const s of call) {
          const abs = stepTarget(proj.root, "Developer", s);
          if (abs && isInside(abs, toyRepo(proj.root)) && abs.endsWith("slugify.js") && !abs.endsWith("unslugify.js")) {
            delete (s as { when?: string }).when;
            n++;
          }
        }
      }
      expect(n).toBeGreaterThan(0);
      const r = await sdlcRun(proj, { fixtures: writeFixtures(proj.root, "t17-fixtures/shared", fx) });
      expect(r.code, show(r)).toBe(3);
      expect(kindsOf(proj.root, r.stdout)).toContain("WriteConflict");
    },
    T,
  );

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
  let xs = ["a", "b"]
  let g = new HumanGate()
  let esc = new FileEscalator()
  parallel for x in xs (max: 2) {
    try {
      if x == "b" {
        let d = await approval(doc, by: g, ask: "go?")
      }
      let w = new W()
      let o = w.work(x: x)
    } escalate (e) to esc
  }
  return "ok"
}
`;
  const DOC = "vis://Author/a1/public/draft.md";
  const step = [{ tool: "Write", input: { file_path: "../../../shared.txt", content: "w" } }, { structured: { n: 1 } }];

  it(
    "baseline: without a pause, iteration b's write of a's file is a WriteConflict (exit 3)",
    async () => {
      p = makeProject();
      writeDoc(p.root, DOC);
      p.write("c.ult", SRC);
      const fx = p.fixtures("fx", { "W.work": [step, step] });
      const r = await ultron(
        p,
        ["run", "c.ult", "--arg", `doc=${DOC}`, "--driver", "fake", "--fixtures", fx],
        "approve\nok\n",
      );
      expect(r.code, show(r)).toBe(3);
      expect(kindsOf(p.root, r.stdout)).toEqual(["WriteConflict"]);
    },
    T,
  );

  it(
    "REAL GAP: paused at b's gate, then resumed: the replayed iteration a still holds its claim (exit 3, WriteConflict)",
    async () => {
      p = makeProject();
      writeDoc(p.root, DOC);
      p.write("c.ult", SRC);
      const fx = p.fixtures("fx", { "W.work": [step, step] });
      const first = await ultron(
        p,
        ["run", "c.ult", "--arg", `doc=${DOC}`, "--driver", "fake", "--fixtures", fx],
        "quit\n",
      );
      expect(first.code, show(first)).toBe(75);
      const id = runIdOf(first.stdout) as string;
      const second = await ultron(p, ["resume", id, "--driver", "fake", "--fixtures", fx], "approve\nok\n");
      expect(kindsOf(p.root, second.stdout), show(second)).toEqual(["WriteConflict"]);
      expect(second.code).toBe(3);
    },
    T,
  );
});

// Round 3: this was an `it.todo` (owner decision) in round 2. Decision 50 (node --test verdict) settled it, so it
// is now a real test.
describe("T17 r2/r3: a Developer can't pass by exiting early (decision 50)", () => {
  it(
    "Developer.build writes `process.exit(0)` as the code: node --test exits 0 but runs no test, so exit 3",
    async () => {
      p = makeSdlcProject();
      const proj = p;
      const fx = readFixtures(join(proj.root, ...FIXTURES.pass.split("/")));
      let n = 0;
      for (const call of fx["Developer.build"] ?? []) {
        for (const s of call) {
          const abs = stepTarget(proj.root, "Developer", s);
          if (abs && "tool" in s && s.tool === "Write" && isInside(abs, join(toyRepo(proj.root), "src"))) {
            s.input.content = "process.exit(0);\n";
            n++;
          }
        }
      }
      expect(n).toBeGreaterThan(0);
      const r = await sdlcRun(proj, { fixtures: writeFixtures(proj.root, "t17-fixtures/exit0", fx) });
      expect(r.code, show(r)).toBe(3);
      const kinds = kindsOf(proj.root, r.stdout);
      expect(kinds.length).toBeGreaterThan(0);
      for (const k of kinds) expect(k).toBe("CommandFailed");
    },
    T,
  );
});
