// T17 round 1 verification (tester). Probes the developer's decisions 46-49 and the guards the SDLC program relies
// on. Tests marked REAL GAP assert the spec's behaviour and are expected to fail until it is fixed.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../../src/cli/main.js";
import { loadProject } from "../../../src/cli/project.js";
import { FakeDriver, type SessionRequest } from "../../../src/session/index.js";
import { makeProject, type Project, REPO, runIdOf, show, sink } from "../T16/helpers.js";
import {
  acceptanceDir,
  CHEAT_TEST,
  escalationFiles,
  FIXTURES,
  type Fixtures,
  filesUnder,
  fromInstance,
  frontmatter,
  makeSdlcProject,
  RUN_TIMEOUT,
  readFixtures,
  runArgs,
  sdlcRun,
  testerTestWrites,
  ultron,
  withoutDeveloperCode,
  writeFixtures,
} from "./helpers.js";

const T = RUN_TIMEOUT + 30_000;
const WIN = process.platform === "win32";

let p: Project | undefined;
afterEach(() => {
  try {
    p?.cleanup();
  } catch {
    // Windows EBUSY under full-suite load (a child's handle not yet closed); a leaked temp dir is harmless.
  }
  p = undefined;
});

/** In-process run of sdlc.vis with a FakeDriver on `fx` behind `--driver sdk`, recording every request. */
async function recordRun(proj: Project, fx: Fixtures): Promise<{ code: number; seen: SessionRequest[]; text: string }> {
  const fake = new FakeDriver({ fixtures: fx });
  const seen: SessionRequest[] = [];
  const driver = {
    run(req: SessionRequest) {
      seen.push(req);
      return fake.run(req);
    },
  };
  const out = sink();
  const err = sink();
  const argv = runArgs({ fixtures: "x" }).filter((_, i, a) => a[i] !== "--fixtures" && a[i - 1] !== "--fixtures");
  const sdk = argv.map((x, i) => (argv[i - 1] === "--driver" ? "sdk" : x));
  const stdin = new PassThrough();
  stdin.end();
  const code = await main(
    [...sdk, "--allow-api-key"],
    { stdout: out, stderr: err, stdin, cwd: proj.root, env: {} },
    { sdkDriver: () => driver },
  );
  return { code, seen, text: `${out.text()}\n${err.text()}` };
}

describe("T17 r1: decision 46 (`lastError` is the try's own variable)", () => {
  it(
    "fail run: Developer.build gets an empty lastError in round 1, then the previous round's CommandFailed",
    async () => {
      p = makeSdlcProject();
      const r = await recordRun(p, readFixtures(join(p.root, ...FIXTURES.fail.split("/"))));
      expect(r.code, r.text).toBe(3);
      const builds = r.seen.filter((s) => s.key === "Developer.build").map((s) => s.prompt);
      expect(builds.length).toBeGreaterThanOrEqual(3);
      expect(builds.filter((x) => /Previous failure: CommandFailed/.test(x)).length).toBeGreaterThanOrEqual(2);
      expect(builds.some((x) => /Previous failure:\s*$/m.test(x) || !/Previous failure: \S/.test(x))).toBe(true);
    },
    T,
  );
});

describe("T17 r1: decision 48 (`{{self}}` exists only in the fake driver)", () => {
  it("no other src/ file mentions {{self}}; SdkDriver passes structured output through unchanged", () => {
    const hits = filesUnder(join(REPO, "src"))
      .filter((f) => f.endsWith(".ts") && !f.includes(`${join("src", "language", "generated")}`))
      .filter((f) => readFileSync(f, "utf8").includes("{{self}}"))
      .map((f) =>
        f
          .slice(REPO.length + 1)
          .split("\\")
          .join("/"),
      );
    expect(hits).toEqual(["src/session/fake-driver.ts"]);
    expect(readFileSync(join(REPO, "src", "session", "sdk-driver.ts"), "utf8")).not.toMatch(/self/i);
  });

  it(
    "a `{{self}}` written by an agent into a file stays literal; only the fake's structured result is filled",
    async () => {
      p = makeSdlcProject();
      const fx = readFixtures(join(p.root, ...FIXTURES.pass.split("/")));
      const plan = fx["Planner.plan"]?.[0]?.find((s) => "tool" in s);
      if (!plan || !("tool" in plan)) throw new Error("Planner.plan writes no doc");
      plan.input.content = String(plan.input.content).replace("# ", "# {{self}} ");
      const r = await sdlcRun(p, { fixtures: writeFixtures(p.root, "t17-fixtures/self-literal", fx) });
      expect(r.code, show(r)).toBe(0);
      const intent = filesUnder(join(p.root, ".agents", "Planner")).find((f) => f.endsWith("intent.md")) as string;
      expect(readFileSync(intent, "utf8")).toContain("{{self}}");
    },
    T,
  );
});

describe("T17 r1: decision 49 (imports fall back to the project root)", () => {
  async function load(files: Record<string, string>, main: string) {
    p = makeProject();
    for (const [rel, text] of Object.entries(files)) {
      const abs = join(p.root, ...rel.split("/"));
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, text, "utf8");
    }
    return loadProject(p.root, join(p.root, ...main.split("/")));
  }
  const LIB = "type Lib {\n  x: text\n}\n";
  const APP = (imp: string) => `import ${JSON.stringify(imp)}\nprogram App() {\n  return 1\n}\n`;

  it("the fallback still refuses a path outside the project root (`..` from the file or the root, absolute)", async () => {
    p = makeProject();
    const proj = p;
    // A real file just outside the root: `<base>/outside.vis`, where the root is `<base>/my proj`.
    const outside = join(dirname(proj.root), "outside.vis");
    writeFileSync(outside, LIB, "utf8");
    const app = (imp: string, at: string) => {
      const abs = join(proj.root, ...at.split("/"));
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, APP(imp), "utf8");
      return loadProject(proj.root, abs);
    };
    // Relative to the file: <root>/outside.vis is missing; the root fallback reaches <base>/outside.vis.
    const viaFallback = await app("../outside.vis", "sub/app.vis");
    const direct = await app("../outside.vis", "app.vis");
    const absolute = await app(outside.split("\\").join("/"), "app2.vis");
    for (const l of [viaFallback, direct, absolute]) {
      expect(l.built, l.errors.join("\n")).toBeUndefined();
      expect(l.errors.join("\n")).toMatch(/import-outside-root/);
    }
  });

  it("a file next to the importer wins over the root fallback; a missing one in both places is an error", async () => {
    const near = await load(
      { "lib.vis": "type RootLib {\n  x: text\n}\n", "sub/lib.vis": LIB, "sub/app.vis": APP("lib.vis") },
      "sub/app.vis",
    );
    expect(near.errors).toEqual([]);
    expect(near.built?.schemas.types.Lib).toBeDefined();
    expect(near.built?.schemas.types.RootLib).toBeUndefined();
    const none = await load({ "sub/app.vis": APP("nope.vis") }, "sub/app.vis");
    expect(none.errors.join("\n")).toMatch(/import-missing/);
  });
});

describe("T17 r1: the Developer can't edit the acceptance tests, whatever the path spelling", () => {
  it.runIf(WIN)(
    "a case-changed path (TESTS/Acceptance) into the Tester's tests is denied too",
    async () => {
      const proj = makeSdlcProject();
      p = proj;
      const pass = readFixtures(join(proj.root, ...FIXTURES.pass.split("/")));
      const tester = testerTestWrites(proj.root, pass);
      const base = withoutDeveloperCode(proj.root, pass).fx;
      const steps = tester.slice(0, 4).map((w) => ({
        tool: "Write",
        input: {
          file_path: fromInstance(proj.root, "Developer", w.abs).replace("tests/acceptance", "TESTS/Acceptance"),
          content: CHEAT_TEST,
        },
      }));
      base["Developer.build"] = (base["Developer.build"] ?? []).map((c) => [...steps, ...c]);
      const r = await sdlcRun(proj, { fixtures: writeFixtures(proj.root, "t17-fixtures/case", base) });
      expect(r.code, show(r)).toBe(3);
      for (const w of tester) expect(w.contents).toContain(readFileSync(w.abs, "utf8"));
      expect(readdirSync(acceptanceDir(proj.root)).length).toBe(tester.length);
    },
    T,
  );
});

describe("T17 r1: write claims in `ultron run` (spec 4.1, decision 17)", () => {
  const SRC = `type Out {
  n: number
}
agent W {
  model: "haiku"
  tools: ["Read", "Write"]
  workspace: "write"
  prompt: """Write."""
  work() -> Out """Write the shared file."""
}
program P() {
  let xs = ["a", "b"]
  let esc = new FileEscalator()
  parallel for x in xs (max: 2) {
    try {
      let w = new W()
      let o = w.work()
    } escalate (e) to esc
  }
  return "ok"
}
`;
  it(
    "REAL GAP: two iterations writing one workspace file: the second is a WriteConflict (exit 3), as with runProgram",
    async () => {
      p = makeProject();
      p.write("claims.vis", SRC);
      const step = (c: string) => [
        { tool: "Write", input: { file_path: "../../../shared.txt", content: c } },
        { structured: { n: 1 } },
      ];
      const fx = p.fixtures("fx", { "W.work": [step("first"), step("second")] });
      const r = await ultron(p, ["run", "claims.vis", "--driver", "fake", "--fixtures", fx]);
      const id = runIdOf(r.stdout) as string;
      const kinds = escalationFiles(p.root, id).map((f) => frontmatter(f).kind);
      expect(kinds, show(r)).toEqual(["WriteConflict"]);
      expect(r.code).toBe(3);
      expect(existsSync(join(p.root, "shared.txt"))).toBe(true);
    },
    T,
  );
});
