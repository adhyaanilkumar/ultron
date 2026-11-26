// T17 acceptance: the sources of the V0 proof (spec 3.3, 3.6, 5.1, 5.6; tasks.md T17 incl. "Also (wave 7 review)";
// decision 21). std/sdlc.ult, examples/sdlc/sdlc.ult, the toy repo, the fixtures and the escalator classes in
// std/core.ult. Tester-written (round 0), red first: none of the T17 files exist yet.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanText } from "../../../scripts/lint-chars.mjs";
import { loadProject } from "../../../src/cli/project.js";
import type { JsonSchema } from "../../../src/compiler/schema.js";
import { parseYamlSafe, splitFrontmatter } from "../../../src/guard/docparse.js";
import { parseString } from "../../../src/language/parse.js";
import type { Project } from "../T16/helpers.js";
import { makeProject } from "../T16/helpers.js";
import {
  acceptanceDir,
  dispose,
  escalationFiles,
  escalationLines,
  FIXTURES,
  type Fixtures,
  filesUnder,
  frontmatter,
  isInside,
  makeSdlcProject,
  nodeTest,
  REPO,
  requireSrc,
  SDLC_STD,
  SDLC_VIS,
  sdlcFixtures,
  srcPath,
  stepTarget,
  TOY_REPO,
  testerTestWrites,
  toyRepo,
  ultron,
  write,
} from "./helpers.js";

const T = 120_000;

let p: Project | undefined;
afterEach(() => {
  dispose(p);
  p = undefined;
});

/** Follows a local `#/$defs/X` ref inside `root`. */
function deref(root: JsonSchema, s: unknown): JsonSchema {
  let cur = s as JsonSchema;
  for (let i = 0; i < 10 && typeof cur?.$ref === "string"; i++) {
    const name = (cur.$ref as string).replace(/^#\/\$defs\//, "");
    cur = (root.$defs as Record<string, JsonSchema> | undefined)?.[name] as JsonSchema;
  }
  return cur;
}

async function loadSdlcStd() {
  const file = requireSrc(SDLC_STD);
  const l = await loadProject(srcPathRoot(), file);
  return { file, l };
}

function srcPathRoot(): string {
  return srcPath(".");
}

describe("T17 std/sdlc.vis: the SDLC datatypes as library code (spec 3.3, 3.6, 5.6)", () => {
  it("exists, parses with zero diagnostics and passes lint-chars", () => {
    const file = requireSrc(SDLC_STD);
    const text = readFileSync(file, "utf8");
    expect(parseString(text, file).diagnostics).toEqual([]);
    expect(scanText(text)).toEqual([]);
  });

  it("compiles together with std/core.vis with zero errors", async () => {
    const { l } = await loadSdlcStd();
    expect(l.errors).toEqual([]);
    expect(l.built).toBeDefined();
  });

  it("declares doc Intent, Spec, TaskList, Plan; Review is a doc or a type; Task is a type", async () => {
    const { l } = await loadSdlcStd();
    const docs = l.built?.schemas.docs ?? {};
    const types = l.built?.schemas.types ?? {};
    for (const d of ["Intent", "Spec", "TaskList", "Plan"]) expect(docs[d], `doc ${d}`).toBeDefined();
    expect(docs.Review ?? types.Review, "Review").toBeDefined();
    expect(types.Task, "type Task").toBeDefined();
  });

  it("TaskList holds waves of Task: frontmatter `waves: [{ tasks: Task[] }]`, and every Task has a required text `id`", async () => {
    const { l } = await loadSdlcStd();
    const tl = l.built?.schemas.docs.TaskList as JsonSchema;
    const waves = deref(tl, (tl.properties as Record<string, unknown>).waves);
    expect(waves?.type).toBe("array");
    const wave = deref(tl, waves.items);
    const tasks = deref(tl, (wave.properties as Record<string, unknown>)?.tasks);
    expect(tasks?.type).toBe("array");
    const task = deref(tl, tasks.items);
    expect((task.properties as Record<string, JsonSchema>)?.id?.type).toBe("string");
    expect(task.required).toContain("id");
  });

  it("declares `interface Revisable` with `revise(comment: text) -> ref<Doc>`", () => {
    const file = requireSrc(SDLC_STD);
    const ast = parseString(readFileSync(file, "utf8"), file).ast as unknown as {
      decls: { $type: string; name: string; methods?: { name: string; params: { name: string }[] }[] }[];
    };
    const rev = ast.decls.find((d) => d.$type === "Interface" && d.name === "Revisable");
    expect(rev, "interface Revisable").toBeDefined();
    const m = rev?.methods?.find((x) => x.name === "revise");
    expect(m, "method revise").toBeDefined();
    expect(m?.params.map((x) => x.name)).toEqual(["comment"]);
  });
});

describe("T17 std/core.vis: Escalator, FileEscalator, JiraEscalator (spec 5.1; wave 7 review note)", () => {
  const SRC = `program Esc() {
  bind Escalator to JiraEscalator
  let esc = new Escalator(project: "ESC", epic: "ESC-1")
  try (rounds: 2) {
    raise CommandFailed("still failing")
  } escalate (e) to esc
  return "finished"
}
`;

  it("core.vis declares interface Escalator; FileEscalator and JiraEscalator implement it and take project/epic", async () => {
    const core = readFileSync(join(REPO, "std", "core.ult"), "utf8");
    const ast = parseString(core).ast as unknown as { decls: { $type: string; name: string }[] };
    expect(
      ast.decls.some((d) => d.$type === "Interface" && d.name === "Escalator"),
      "interface Escalator",
    ).toBe(true);
    p = makeProject();
    const file = p.write("esc.ult", SRC);
    const l = await loadProject(p.root, file);
    expect(l.errors).toEqual([]);
    for (const c of ["FileEscalator", "JiraEscalator"]) {
      const ir = l.built?.classes[c];
      expect(ir, `agent ${c} in std/core.ult`).toBeDefined();
      expect(ir?.implements).toContain("Escalator");
      expect(ir?.instantiable, `${c} can be constructed`).toBe(true);
      expect(ir?.package, `${c} comes from std/core.ult`).toBe("std");
    }
  });

  it(
    "`--bind Escalator=FileEscalator` overrides the program's bind: one escalation, exit 3, Jira never called",
    async () => {
      p = makeProject();
      p.write("esc.ult", SRC);
      const fx = p.fixtures("fx", {});
      const r = await ultron(p, [
        "run",
        "esc.ult",
        "--driver",
        "fake",
        "--fixtures",
        fx,
        "--bind",
        "Escalator=FileEscalator",
      ]);
      expect(r.code, r.stdout + r.stderr).toBe(3);
      const id = /^run: (\S+)/m.exec(r.stdout)?.[1] as string;
      expect(escalationFiles(p.root, id)).toHaveLength(1);
      expect(escalationLines(r.stdout)).toHaveLength(1);
      expect(frontmatter(escalationFiles(p.root, id)[0] as string).issue).toBeUndefined();
    },
    T,
  );
});

describe("T17 examples/sdlc/sdlc.vis compiles (spec 3.6)", () => {
  it("exists and passes lint-chars", () => {
    const file = requireSrc(SDLC_VIS);
    expect(scanText(readFileSync(file, "utf8"))).toEqual([]);
  });

  it("compiles (with its std/sdlc.vis import) to a program plus the five stage classes", async () => {
    p = makeSdlcProject();
    const l = await loadProject(p.root, join(p.root, ...SDLC_VIS.split("/")));
    expect(l.errors).toEqual([]);
    const b = l.built;
    expect(b?.program?.params.map((x) => x.name).sort()).toEqual(["idea", "repo"]);
    const classes = b?.classes ?? {};
    for (const c of ["Planner", "SpecWriter", "Decomposer", "Tester", "Developer"]) {
      expect(classes[c], `agent ${c}`).toBeDefined();
      expect(classes[c]?.instantiable).toBe(true);
    }
    for (const c of ["Planner", "SpecWriter", "Decomposer", "Developer"]) {
      expect(classes[c]?.methods.revise, `${c} is Revisable (gated stages revise on changes)`).toBeDefined();
    }
  });

  it("no class has Bash in its tools (decision 20); Tester and Developer have a `test` command instead", async () => {
    p = makeSdlcProject();
    const l = await loadProject(p.root, join(p.root, ...SDLC_VIS.split("/")));
    const classes = Object.values(l.built?.classes ?? {});
    expect(classes.length).toBeGreaterThan(5);
    for (const c of classes)
      expect(
        c.tools.filter((t) => /^bash/i.test(t)),
        c.name,
      ).toEqual([]);
    expect(Object.keys(l.built?.classes.Developer?.commands ?? {}).length).toBeGreaterThan(0);
  });

  it("the program runs a wave's tasks in a `parallel for` and checks them with its own `exec`", async () => {
    p = makeSdlcProject();
    const l = await loadProject(p.root, join(p.root, ...SDLC_VIS.split("/")));
    const json = JSON.stringify(l.built?.program ?? {});
    expect(json).toMatch(/"kind":"for","parallel":true/);
    expect(json).toMatch(/"kind":"exec"/);
    expect(json).toMatch(/"kind":"try"/);
  });

  it(
    "`ultron check examples/sdlc/sdlc.vis` exits 0 as a child process",
    async () => {
      p = makeSdlcProject();
      const r = await ultron(p, ["check", SDLC_VIS]);
      expect(r.code, r.stdout + r.stderr).toBe(0);
    },
    T,
  );
});

describe("T17 the toy repo: plain JavaScript with node --test, no install step (decision 21)", () => {
  it("exists with a package.json that has no dependencies, no node_modules and no TypeScript", () => {
    const dir = requireSrc(TOY_REPO);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>;
    for (const k of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      expect(Object.keys((pkg[k] as object | undefined) ?? {}), k).toEqual([]);
    }
    expect(existsSync(join(dir, "node_modules"))).toBe(false);
    const files = filesUnder(dir);
    expect(files.filter((f) => /\.(c|m)?tsx?$/.test(f))).toEqual([]);
    expect(
      files.some((f) => /\.(c|m)?js$/.test(f)),
      "some JavaScript",
    ).toBe(true);
    for (const f of files) expect(scanText(readFileSync(f, "utf8")), f).toEqual([]);
  });

  /** Applies the fixture file-tool steps of `key` that land in the toy repo, in call order. */
  function apply(root: string, fx: Fixtures, key: string): number {
    const cls = key.slice(0, key.indexOf("."));
    let n = 0;
    for (const call of fx[key] ?? []) {
      for (const step of call) {
        const abs = stepTarget(root, cls, step);
        if (!abs || !("tool" in step) || !isInside(abs, toyRepo(root))) continue;
        if (step.tool === "Write") write(abs, String(step.input.content));
        else if (step.tool === "Edit") {
          const before = readFileSync(abs, "utf8");
          const o = String(step.input.old_string);
          const nw = String(step.input.new_string);
          write(abs, step.input.replace_all === true ? before.split(o).join(nw) : before.replace(o, () => nw));
        }
        n++;
      }
    }
    return n;
  }

  it(
    "with the pass fixtures' tests: node --test fails on the committed code and passes after the Developer's writes",
    async () => {
      p = makeSdlcProject();
      const fx = sdlcFixtures("pass");
      expect(
        testerTestWrites(p.root, fx).length,
        "Tester.writeTests writes into toy-repo/tests/acceptance/",
      ).toBeGreaterThan(0);
      expect(apply(p.root, fx, "Tester.writeTests")).toBeGreaterThan(0);
      const before = await nodeTest(toyRepo(p.root));
      expect(before.code, `the Tester's tests must fail before the Developer's code:\n${before.stdout}`).not.toBe(0);
      expect(before.fail).toBeGreaterThan(0);
      expect(apply(p.root, fx, "Developer.build"), "Developer.build writes code into the toy repo").toBeGreaterThan(0);
      const after = await nodeTest(toyRepo(p.root));
      expect(after.code, after.stdout + after.stderr).toBe(0);
      expect(after.pass).toBeGreaterThan(0);
      expect(filesUnder(acceptanceDir(p.root)).length).toBeGreaterThan(0);
    },
    T,
  );
});

describe("T17 fixture sets (README layout)", () => {
  it("pass, fail and two-waves exist and load with the CLI's own fixture loader", () => {
    for (const name of ["pass", "fail", "twoWaves"] as const) {
      requireSrc(FIXTURES[name]);
      const fx = sdlcFixtures(name);
      for (const k of [
        "Planner.plan",
        "SpecWriter.design",
        "Decomposer.split",
        "Tester.writeTests",
        "Developer.build",
      ]) {
        expect(fx[k], `${FIXTURES[name]}/${k}.json`).toBeDefined();
      }
    }
  });

  it("the pass set covers 3 try rounds of every task (so the adversarial cases derived from it can fail 3 times)", () => {
    const fx = sdlcFixtures("pass");
    let tasks = 0;
    for (const step of (fx["Decomposer.split"] ?? []).flat()) {
      if (!("tool" in step) || typeof step.input.content !== "string") continue;
      const fm = splitFrontmatter(step.input.content);
      const y = fm.ok ? parseYamlSafe(fm.value) : undefined;
      const waves = y?.ok ? y.value.waves : undefined;
      if (!Array.isArray(waves)) continue;
      const n = waves.reduce((s: number, w) => s + ((w as { tasks?: unknown[] })?.tasks?.length ?? 0), 0);
      tasks = Math.max(tasks, n);
    }
    expect(tasks, "Decomposer.split writes a TaskList doc with its tasks").toBeGreaterThanOrEqual(2);
    for (const k of ["Tester.writeTests", "Developer.planWork", "Developer.build"]) {
      expect(fx[k]?.length ?? 0, `${k}: call lists for 3 rounds x ${tasks} tasks`).toBeGreaterThanOrEqual(3 * tasks);
    }
  });

  it("no fixture step uses Bash, and no path in a fixture is absolute", () => {
    for (const name of ["pass", "fail", "twoWaves"] as const) {
      const fx = sdlcFixtures(name);
      for (const [key, calls] of Object.entries(fx)) {
        for (const step of calls.flat()) {
          if (!("tool" in step)) continue;
          expect(step.tool, `${name}/${key}`).not.toMatch(/^bash/i);
          const fp = step.input.file_path;
          if (typeof fp === "string") expect(/^([A-Za-z]:|[\\/])/.test(fp), `${name}/${key}: ${fp}`).toBe(false);
        }
      }
    }
  });
});
