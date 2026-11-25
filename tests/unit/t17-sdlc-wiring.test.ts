// T17 developer unit tests: the FakeDriver `{{self}}` placeholder, T12's `startRun` prepare hook, and the CLI's
// journaled `run` plus `resume` (spec 5.5, decisions 16, 37, 46-49). Offline: fake driver, AutoGate, HumanGate on
// a scripted stdin. The acceptance suite (tests/acceptance/T17) runs the SDLC program end to end.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../src/cli/main.js";
import { loadProject } from "../../src/cli/project.js";
import { readJournal, resumeRun, startRun } from "../../src/runtime/journal.js";
import { FakeDriver, type FakeStep, type SessionResult } from "../../src/session/index.js";

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
function tmp(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "t17 unit ")));
  dirs.push(d);
  return d;
}

async function lastResult(driver: FakeDriver, cwd: string, key: string): Promise<SessionResult | undefined> {
  let out: SessionResult | undefined;
  for await (const ev of driver.run({ key, prompt: "p", options: { cwd } })) if (ev.type === "result") out = ev.result;
  return out;
}

describe("FakeDriver {{self}} placeholder (decision 48)", () => {
  it("fills {{self}} in structured strings, nested too, with vis://<Class>/<id> of the calling object", async () => {
    const root = tmp();
    const cwd = join(root, ".agents", "Developer", "o-0123abcd");
    mkdirSync(cwd, { recursive: true });
    const fx: Record<string, FakeStep[][]> = {
      "Developer.planWork": [[{ structured: "{{self}}/public/plan.md" }]],
      "Developer.build": [[{ structured: { refs: ["{{self}}/public/a.md", "plain"], n: 1, ok: true } }]],
    };
    const d = new FakeDriver({ fixtures: fx });
    expect((await lastResult(d, cwd, "Developer.planWork"))?.structured).toBe(
      "vis://Developer/o-0123abcd/public/plan.md",
    );
    expect((await lastResult(d, cwd, "Developer.build"))?.structured).toEqual({
      refs: ["vis://Developer/o-0123abcd/public/a.md", "plain"],
      n: 1,
      ok: true,
    });
  });

  it("leaves the fixture itself unchanged, so a second call fills its own object", async () => {
    const root = tmp();
    const a = join(root, ".agents", "Tester", "o-a");
    const b = join(root, ".agents", "Tester", "o-b");
    const step = { structured: "{{self}}/public/x.md" };
    const d = new FakeDriver({ fixtures: { "Tester.m": [[step], [step]] } });
    expect((await lastResult(d, a, "Tester.m"))?.structured).toBe("vis://Tester/o-a/public/x.md");
    expect((await lastResult(d, b, "Tester.m"))?.structured).toBe("vis://Tester/o-b/public/x.md");
    expect(step.structured).toBe("{{self}}/public/x.md");
  });
});

// ------------------------------------------------------------------ programs

const GATED = `doc Note {
  title: text
}
agent Writer {
  model: "haiku"
  tools: ["Read", "Write"]
  prompt: """You write notes."""
  public state note: Note at "note.md"
  write() -> Note ensures valid(note) """Write note.md."""
}
program Gated() {
  bind Gate to HumanGate
  let g = new Gate(name: "owner")
  let w = new Writer()
  let n = w.write()
  let d = await approval(n, by: g, ask: "Ship it?")
  return d.verdict
}
`;

const WRITE: Record<string, FakeStep[][]> = {
  "Writer.write": [
    [
      { tool: "Write", input: { file_path: "public/note.md", content: "---\ntitle: Hello\n---\n# Note\n" } },
      { structured: "{{self}}/public/note.md" },
    ],
  ],
};

function project(): string {
  const root = tmp();
  writeFileSync(join(root, "gated.vis"), GATED, "utf8");
  const fx = join(root, "fx");
  mkdirSync(fx);
  for (const [k, v] of Object.entries(WRITE)) writeFileSync(join(fx, `${k}.json`), JSON.stringify(v), "utf8");
  return root;
}

function sink() {
  let text = "";
  return {
    write(s: string) {
      text += s;
      return true;
    },
    text: () => text,
  };
}

async function cli(root: string, argv: string[], input = "") {
  const out = sink();
  const err = sink();
  const stdin = new PassThrough();
  stdin.end(input);
  const code = await main(argv, { stdout: out, stderr: err, stdin, cwd: root, env: {} });
  return { code, out: out.text(), err: err.text() };
}

const runIdOf = (s: string) => /^run: (\S+)/m.exec(s)?.[1];

describe("startRun prepare hook", () => {
  it("is called once with the new run dir before the program runs; resumeRun never calls it", async () => {
    const root = project();
    const l = await loadProject(root, join(root, "gated.vis"));
    const b = l.built;
    if (!b?.program) throw new Error(l.errors.join("\n"));
    const seen: string[] = [];
    const runner = {
      call: () => {
        throw new Error("no session may start");
      },
    };
    const o = await startRun({
      runId: "r-prep",
      program: b.program,
      classes: b.classes,
      enums: b.enums,
      args: {},
      root,
      runner,
      prepare: (dir: string) => {
        seen.push(dir);
        expect(existsSync(join(dir, "journal.jsonl"))).toBe(true);
        expect(readJournal(dir)).toEqual([]);
      },
    });
    expect(seen).toEqual([join(root, ".ultron", "runs", "r-prep")]);
    expect(o.status).toBe("failed");
    await expect(
      resumeRun({
        runId: "r-prep",
        program: b.program,
        classes: b.classes,
        enums: b.enums,
        root,
        runner,
        prepare: () => seen.push("resume"),
      } as Parameters<typeof resumeRun>[0]),
    ).resolves.toBeDefined();
    expect(seen).toHaveLength(1);
  });
});

describe("CLI run and resume through the T12 journal", () => {
  it("`ultron run` writes journal.jsonl and cli.json in .ultron/runs/<runId>/ and exits 0", async () => {
    const root = project();
    const r = await cli(root, ["run", "gated.vis", "--driver", "fake", "--fixtures", "fx", "--bind", "Gate=AutoGate"]);
    expect(r.code, r.out + r.err).toBe(0);
    const id = runIdOf(r.out) as string;
    const runDir = join(root, ".ultron", "runs", id);
    expect(JSON.parse(readFileSync(join(runDir, "cli.json"), "utf8")).file).toBe(join(root, "gated.vis"));
    const es = readJournal(runDir);
    expect(es.map((e) => e.kind)).toEqual(["new", "new", "call", "native"]);
    expect(es[3]?.question).toMatch(/@\[\]$/);
    expect(r.out).toMatch(/^result: "approve"$/m);
  });

  it("a HumanGate quit pauses (75); `ultron resume` replays the journal, asks again and exits 0", async () => {
    const root = project();
    const first = await cli(root, ["run", "gated.vis", "--driver", "fake", "--fixtures", "fx"], "quit\n");
    expect(first.code, first.out + first.err).toBe(75);
    const id = runIdOf(first.out) as string;
    expect(first.out).toContain(`ultron resume ${id}`);
    // No fixtures at all: the Writer's call is replayed, never re-run.
    mkdirSync(join(root, "empty"));
    const second = await cli(root, ["resume", id, "--driver", "fake", "--fixtures", "empty"], "approve\nok\n");
    expect(second.code, second.out + second.err).toBe(0);
    expect(runIdOf(second.out)).toBe(id);
    expect(second.out).toMatch(/^result: "approve"$/m);
    const es = readJournal(join(root, ".ultron", "runs", id));
    expect(es.filter((e) => e.kind === "call")).toHaveLength(1);
    expect(es.at(-1)?.kind).toBe("native");
    const again = await cli(root, ["resume", id]);
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/already finished/);
  });

  it("a run that fails on a missing fixture exits 1 naming the key, and its journal stays readable", async () => {
    const root = project();
    mkdirSync(join(root, "none"));
    const r = await cli(root, [
      "run",
      "gated.vis",
      "--driver",
      "fake",
      "--fixtures",
      "none",
      "--bind",
      "Gate=AutoGate",
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Writer.write");
    const id = runIdOf(r.out) as string;
    expect(readJournal(join(root, ".ultron", "runs", id)).at(-1)?.error?.kind).toBe("ApiError");
  });
});

describe("imports fall back to the project root (decision 49)", () => {
  it('`import "std/x.vis"` from a sub folder finds <root>/std/x.vis; a file next to the importer wins', async () => {
    const root = tmp();
    mkdirSync(join(root, "std"));
    mkdirSync(join(root, "app", "std"), { recursive: true });
    writeFileSync(join(root, "std", "x.vis"), "type FromRoot {\n  a: text\n}\n", "utf8");
    writeFileSync(join(root, "app", "main.vis"), 'import "std/x.vis"\nprogram M() {\n  return 1\n}\n', "utf8");
    const a = await loadProject(root, join(root, "app", "main.vis"));
    expect(a.errors).toEqual([]);
    expect(a.built?.schemas.types.FromRoot).toBeDefined();
    writeFileSync(join(root, "app", "std", "x.vis"), "type FromApp {\n  a: text\n}\n", "utf8");
    const b = await loadProject(root, join(root, "app", "main.vis"));
    expect(b.built?.schemas.types.FromApp).toBeDefined();
    expect(b.built?.schemas.types.FromRoot).toBeUndefined();
    writeFileSync(join(root, "app", "main.vis"), 'import "std/none.vis"\nprogram M() {\n  return 1\n}\n', "utf8");
    expect((await loadProject(root, join(root, "app", "main.vis"))).errors.join("\n")).toMatch(/import-missing/);
  });
});
