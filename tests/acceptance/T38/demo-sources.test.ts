// T38 criteria 1 and 4 (static half): the demo's files, classes, fixtures and package entry.
// Written by the independent tester before any T38 code exists; developers never edit tests/acceptance/T38/.
// The contract is in the header of helpers.ts. Titles carry the round-1 attack kind:
// [missing] [repeated] [wrong type] [nested] [indirection] [consumer].
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeWorkspace, type WorkspaceRule } from "../../../src/guard/policy.js";
import {
  built,
  classOf,
  codeKeys,
  DEMO_REL,
  demoSrc,
  filesUnder,
  fixturesOf,
  gitTracked,
  isFileStep,
  isInside,
  makeCopy,
  PROGRAM,
  REPO,
  requestOf,
  requireDemo,
  SETS,
  show,
  srcRoot,
  stepTarget,
  ultron,
  withoutCode,
  writtenBy,
} from "./helpers.js";

const T = 60_000;
const read = (rel: string) => readFileSync(requireDemo(rel), "utf8");
const MODEL = /^(haiku|sonnet|claude-(haiku|sonnet)-[a-z0-9-]+)$/;

describe("T38 helpers self-check (the tester's own tools, on hand-built data)", () => {
  it("stepTarget resolves a fixture path from .agents/<Class>/<id>/", () => {
    const root = join("C:", "x");
    const s = { tool: "Write", input: { file_path: "../../../project/src/a.js", content: "" } };
    expect(stepTarget(root, "Developer", s)).toBe(join(root, "project", "src", "a.js"));
    expect(isInside(join(root, "project", "src", "a.js"), join(root, "project"))).toBe(true);
    expect(isInside(join(root, "projectx", "a.js"), join(root, "project"))).toBe(false);
  });
  it("writtenBy / codeKeys / withoutCode see only project files of the class", () => {
    const root = join("C:", "x");
    const fx = {
      "Developer.build": [
        [
          { tool: "Write", input: { file_path: "../../../project/src/a.js", content: "A" } },
          { tool: "Write", input: { file_path: "private/notes.md", content: "n" } },
          { structured: { ok: true } },
        ],
      ],
      "Tester.writeTests": [[{ tool: "Write", input: { file_path: "../../../project/test/a.test.js", content: "T" } }]],
    };
    expect([...writtenBy(fx, "Developer", root).keys()]).toEqual(["src/a.js"]);
    expect([...writtenBy(fx, "Tester", root).keys()]).toEqual(["test/a.test.js"]);
    expect(codeKeys(fx, root)).toEqual(["Developer.build"]);
    const w = withoutCode(fx, root);
    expect(w.removed).toBe(1);
    expect(w.fx["Developer.build"]?.[0]?.length).toBe(2);
  });
});

describe("T38 mini-build.ult", () => {
  it("[missing] exists, about 40 lines, entry point `main(request: text)` in the new form, no program line", () => {
    const src = read(PROGRAM);
    const lines = src.split(/\r?\n/).filter((l) => l.trim() !== "");
    expect(lines.length, `${lines.length} non-blank lines`).toBeLessThanOrEqual(60);
    expect(lines.length).toBeGreaterThanOrEqual(20);
    expect(src).toMatch(/^main\s*\(\s*request\s*:\s*text\s*\)\s*\{/m);
    expect(src).not.toMatch(/^\s*program\s+\w+\s*\(/m);
  });

  it("[indirection] imports nothing: the folder is self-contained, so a copy runs anywhere", () => {
    expect(read(PROGRAM)).not.toMatch(/^\s*import\s+"/m);
  });

  it("[consumer] uses a gate, exec of node --test and try (rounds: 3); never JiraEscalator", () => {
    const src = read(PROGRAM);
    expect(src).toMatch(/await\s+approval\s*\(/);
    expect(src).toMatch(/exec\s*\([^)]*node --test/s);
    expect(src).toMatch(/try\s*\(\s*rounds\s*:\s*3\s*\)/);
    expect(src).not.toMatch(/JiraEscalator/);
  });

  it(
    "[consumer] `ultron check mini-build.ult` prints ok from a copy (cwd = the copy)",
    async () => {
      const c = makeCopy();
      try {
        const r = await ultron(c, ["check", PROGRAM]);
        expect(r.code, show(r)).toBe(0);
        expect(r.stdout, show(r)).toMatch(/^ok: .*mini-build\.ult\s*$/m);
        expect(r.stderr.trim(), show(r)).toBe("");
      } finally {
        c.cleanup();
      }
    },
    T,
  );

  it("[missing] declares instantiable Planner, Tester and Developer", async () => {
    const b = await built();
    for (const n of ["Planner", "Tester", "Developer"]) {
      expect(b.classes[n], n).toBeDefined();
      expect(b.classes[n]?.instantiable, n).toBe(true);
    }
    expect(b.program?.name).toBe("main");
    expect(b.program?.params.map((p) => p.name)).toEqual(["request"]);
  });

  it("[wrong type] every class of the demo: model haiku or sonnet, set explicitly", async () => {
    const b = await built();
    const own = Object.values(b.classes).filter((c) => c.package !== "std");
    expect(own.length).toBeGreaterThanOrEqual(3);
    for (const c of own) {
      if (!c.instantiable) continue;
      expect(c.model, `${c.name} model`).toMatch(MODEL);
    }
  });

  it("[indirection] no class has Bash (or any shell tool); the runtime runs node --test, not an agent", async () => {
    const b = await built();
    for (const c of Object.values(b.classes).filter((x) => x.package !== "std")) {
      for (const t of c.tools) expect(t, `${c.name} tools`).not.toMatch(/^(Bash|BashOutput|KillShell|PowerShell)/i);
    }
  });

  it("[nested] every workspace glob (read and write) lies inside project/", async () => {
    const b = await built();
    for (const c of Object.values(b.classes).filter((x) => x.package !== "std")) {
      const w = normalizeWorkspace((c.workspace ?? "none") as WorkspaceRule);
      for (const g of [...w.read, ...w.write]) {
        expect(g, `${c.name} workspace glob`).toMatch(/^project\/./);
        expect(g, `${c.name} workspace glob`).not.toContain("..");
      }
    }
  });
});

describe("T38 the prepared project", () => {
  it("[missing] package.json type=module, no dependencies; README; src/ and test/ present; no tests or code yet", () => {
    const pkg = JSON.parse(read("project/package.json")) as Record<string, unknown>;
    expect(pkg.type).toBe("module");
    expect(pkg.dependencies ?? {}).toEqual({});
    expect(pkg.devDependencies ?? {}).toEqual({});
    requireDemo("project/README.md");
    const files = filesUnder(join(demoSrc(), "project")).map((f) => f.slice(join(demoSrc(), "project").length + 1));
    const norm = files.map((f) => f.split("\\").join("/"));
    expect(
      norm.some((f) => f.startsWith("src/")),
      norm.join(", "),
    ).toBe(true);
    expect(
      norm.some((f) => f.startsWith("test/")),
      norm.join(", "),
    ).toBe(true);
    expect(norm.filter((f) => /\.test\.[cm]?js$/.test(f))).toEqual([]);
    expect(norm.filter((f) => f.split("/").includes("node_modules"))).toEqual([]);
  });

  it("[repeated] no file the pass set writes exists in the committed project (the run really writes them)", () => {
    const fx = fixturesOf("pass");
    for (const cls of ["Tester", "Developer"]) {
      for (const rel of writtenBy(fx, cls, demoSrc()).keys()) {
        expect(
          filesUnder(join(demoSrc(), "project")).some((f) => f.split("\\").join("/").endsWith(`/${rel}`)),
          rel,
        ).toBe(false);
      }
    }
  });
});

describe("T38 fixture sets", () => {
  for (const set of SETS) {
    it(`[missing] ${set}: request.txt is one line; keys are <Class>.<method>; every key has >= 3 call lists`, () => {
      const req = readFileSync(join(demoSrc(), "fixtures", set, "request.txt"), "utf8").replace(/\r?\n$/, "");
      expect(req.trim()).not.toBe("");
      expect(req).not.toMatch(/[\r\n]/);
      const fx = fixturesOf(set);
      for (const k of ["Planner", "Tester", "Developer"]) {
        expect(
          Object.keys(fx).some((x) => classOf(x) === k),
          `${set} has a ${k} key`,
        ).toBe(true);
      }
      for (const [k, calls] of Object.entries(fx)) expect(calls.length, `${set}/${k}`).toBeGreaterThanOrEqual(3);
    });

    it(`[indirection] ${set}: relative paths only, no Bash; tests only by Tester in test/, code only by Developer in src/`, () => {
      const fx = fixturesOf(set);
      const root = demoSrc();
      const proj = join(root, "project");
      for (const [k, calls] of Object.entries(fx)) {
        const cls = classOf(k);
        for (const call of calls) {
          for (const s of call) {
            if (!("tool" in s)) continue;
            expect(s.tool, `${set}/${k}`).not.toMatch(/^Bash/);
            if (!isFileStep(s)) continue;
            const fp = String(s.input.file_path ?? s.input.notebook_path);
            expect(fp, `${set}/${k}`).not.toMatch(/^([A-Za-z]:|[\\/])/);
            const abs = stepTarget(root, cls, s) as string;
            if (!isInside(abs, proj)) continue;
            if (cls === "Tester") expect(isInside(abs, join(proj, "test")), `${set}/${k} ${fp}`).toBe(true);
            else if (cls === "Developer") expect(isInside(abs, join(proj, "src")), `${set}/${k} ${fp}`).toBe(true);
            else throw new Error(`${set}/${k}: ${cls} writes into project/: ${fp}`);
          }
        }
      }
      const tests = [...writtenBy(fx, "Tester", root).keys()];
      expect(tests.length, `${set}: the Tester writes tests`).toBeGreaterThanOrEqual(1);
      for (const t of tests) expect(t).toMatch(/^test\/.+\.test\.js$/);
      expect(codeKeys(fx, root).length, `${set}: a Developer method writes code`).toBeGreaterThanOrEqual(1);
      expect(withoutCode(fx, root).removed).toBeGreaterThan(0);
    });
  }

  it("[repeated] edge-case is another request type: other request, other code files, >= 2 test cases", () => {
    const root = demoSrc();
    expect(requestOf("edge-case")).not.toBe(requestOf("pass"));
    const passCode = [...writtenBy(fixturesOf("pass"), "Developer", root).keys()];
    const edgeCode = [...writtenBy(fixturesOf("edge-case"), "Developer", root).keys()];
    expect(edgeCode.filter((f) => passCode.includes(f))).toEqual([]);
    const tests = [...writtenBy(fixturesOf("edge-case"), "Tester", root).values()].flat().join("\n");
    expect((tests.match(/\btest\s*\(/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("[consumer] the pass set answers the task's example request (slugify)", () => {
    expect(requestOf("pass")).toMatch(/slugify/);
  });
});

describe("T38 the package ships the demo", () => {
  it("[consumer] package.json files lists every tracked file under examples/demo/ (npm run pack:files)", () => {
    if (srcRoot() !== REPO) return; // the stub tree is not a git checkout
    const tracked = gitTracked(DEMO_REL);
    expect(tracked).toContain(`${DEMO_REL}/${PROGRAM}`);
    expect(tracked).toContain(`${DEMO_REL}/DEMO.md`);
    expect(tracked).toContain(`${DEMO_REL}/project/package.json`);
    expect(tracked.some((f) => f.startsWith(`${DEMO_REL}/project/src/`))).toBe(true);
    expect(tracked.some((f) => f.startsWith(`${DEMO_REL}/project/test/`))).toBe(true);
    for (const s of SETS) expect(tracked).toContain(`${DEMO_REL}/fixtures/${s}/request.txt`);
    const files = (JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { files: string[] }).files;
    const listed = new Set(files.map((f) => f.replace(/^\.\//, "")));
    expect(tracked.filter((f) => !listed.has(f))).toEqual([]);
  });

  it("[consumer] `node scripts/pack-files.mjs check` still passes with the demo in the list", async () => {
    if (srcRoot() !== REPO) return; // the stub tree is not a git checkout
    const { spawnSync } = await import("node:child_process");
    const r = spawnSync(process.execPath, [join(REPO, "scripts", "pack-files.mjs"), "check"], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(gitTracked(DEMO_REL).length).toBeGreaterThan(0);
  }, 150_000);
});
