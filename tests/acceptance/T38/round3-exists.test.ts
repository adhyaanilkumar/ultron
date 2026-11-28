// T38 round 3 verify: `ensures exists("<glob>")` (decision 67), the new language behaviour, through the real CLI
// (child runs, fake driver) and through checkWorkspaceFile (what the session manager calls after each call).
// Written by the tester after developer round 3 (73e6553); developers never edit tests/acceptance/T38/.
// Pinned semantics (tester's reading of decision 67 and the journal rules):
//  - existence, not freshness: a matching regular file that was already there satisfies the ensures;
//  - a replayed call (resume) is NOT re-checked against the disk: the journal's recorded output is the result;
//  - only regular files count: a folder, a link to a file, and a match reached through a link or junction (also
//    in the pattern's literal prefix) do not; `.agents/` and `.ultron/` are never looked into, by any spelling;
//  - the glob syntax is the workspace one: `**`, `*`, `?`; `[`, `]`, `{`, `}` are literal characters.
// Titles carry the round-1 attack kind.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkWorkspaceFile } from "../../../src/session/contracts.js";
import { makeProject, type Project, runCli } from "../T16/helpers.js";
import { probe } from "./helpers.js";

const WIN = process.platform === "win32";
const roots: string[] = [];
const projects: Project[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
  for (const p of projects) {
    try {
      p.cleanup();
    } catch {
      /* Windows handle still open: harmless */
    }
  }
});
function root(): string {
  const r = mkdtempSync(join(tmpdir(), "t38-exists-"));
  roots.push(r);
  return r;
}
function file(r: string, rel: string, text = "x\n"): void {
  const abs = join(r, ...rel.split("/"));
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text, "utf8");
}
const ok = (glob: string, r: string) => checkWorkspaceFile(glob, r) === undefined;

describe("T38 round 3: checkWorkspaceFile glob semantics", () => {
  it("[consumer] `*`, `?`, `**` (zero or more folders) and a plain path", () => {
    const r = root();
    file(r, "out/a.txt");
    file(r, "out/deep/er/b.md");
    expect(ok("out/*.txt", r)).toBe(true);
    expect(ok("out/?.txt", r)).toBe(true);
    expect(ok("out/??.txt", r)).toBe(false);
    expect(ok("out/**/a.txt", r)).toBe(true);
    expect(ok("out/**/b.md", r)).toBe(true);
    expect(ok("**/b.md", r)).toBe(true);
    expect(ok("out/a.txt", r)).toBe(true);
    expect(ok("out/*.md", r)).toBe(false);
    expect(ok("out/x/*.txt", r)).toBe(false);
  });

  it("[wrong type] `[a-z]` and `{a,b}` are literal characters, not classes or alternatives", () => {
    const r = root();
    file(r, "out/a.txt");
    expect(ok("out/[a-z].txt", r)).toBe(false);
    expect(ok("out/{a,b}.txt", r)).toBe(false);
    file(r, "out/[a-z].txt");
    expect(ok("out/[a-z].txt", r)).toBe(true);
  });

  it("[wrong type] case: folds on Windows, exact on POSIX", () => {
    const r = root();
    file(r, "out/a.txt");
    expect(ok("OUT/*.TXT", r)).toBe(WIN);
  });

  it("[missing] a folder named like the pattern does not count; a zero-byte file does (existence, not content)", () => {
    const r = root();
    mkdirSync(join(r, "out", "x.test.js"), { recursive: true });
    expect(ok("out/*.test.js", r)).toBe(false);
    file(r, "out/empty.test.js", "");
    expect(ok("out/*.test.js", r)).toBe(true);
  });

  it("[indirection] a match only through a junction or symlink (in the walk or in the literal prefix) does not count", () => {
    const r = root();
    const outside = root();
    file(outside, "far/a.txt");
    mkdirSync(join(r, "out"), { recursive: true });
    let linked = true;
    try {
      symlinkSync(join(outside, "far"), join(r, "out", "link"), WIN ? "junction" : "dir");
    } catch {
      linked = false;
    }
    if (!linked) return; // no link support here: nothing to prove
    expect(ok("out/**/a.txt", r), "walk through a link").toBe(false);
    expect(ok("out/link/*.txt", r), "a link in the literal prefix").toBe(false);
    expect(ok("out/link/a.txt", r), "a link in a plain path").toBe(false);
  });

  it("[indirection] unsafe patterns fail closed: empty, absolute, drive, backslash, .., runtime folders in any case", () => {
    const r = root();
    file(r, "out/a.txt");
    file(r, ".agents/X/o-1/public/a.md");
    file(r, ".ultron/runs/r/run.log");
    for (const bad of [
      "",
      "/out/a.txt",
      "C:/out/a.txt",
      "out\\a.txt",
      "../out/a.txt",
      "out/../out/a.txt",
      ".agents/**",
      ".AGENTS/X/*/public/*.md",
      "./.agents/**/*.md",
      ".ultron/runs/*/run.log",
      `out/a${String.fromCodePoint(7)}.txt`,
      `out/a.txt${String.fromCodePoint(10)}`,
    ]) {
      expect(checkWorkspaceFile(bad, r), JSON.stringify(bad)).toMatch(/failed/);
    }
    expect(ok("**/*.md", r), "a ** walk from the root skips .agents").toBe(false);
    expect(ok("**/run.log", r), "a ** walk from the root skips .ultron").toBe(false);
  });

  it("[indirection] Windows: a short 8.3 name or a trailing dot of .agents does not reach the runtime folder", () => {
    if (!WIN) return; // 8.3 names and trailing dots are Windows spellings
    const r = root();
    file(r, ".agents/X/o-1/public/a.md");
    const dir = spawnSync("cmd", ["/d", "/c", "dir", "/x", "/a", r], { encoding: "utf8" }).stdout ?? "";
    const short = /\s(\S+~\d)\s+\.agents\s*$/m.exec(dir)?.[1];
    for (const p of [
      short ? `${short}/X/*/public/*.md` : undefined,
      ".agents./X/*/public/*.md",
      ".agents /X/*/public/*.md",
    ]) {
      if (p === undefined) continue;
      expect(ok(p, r), `${p} looked into .agents`).toBe(false);
    }
  });

  it("[repeated] a huge tree: fails closed fast when nothing matches, finds a top-level match at once", () => {
    const r = root();
    for (let i = 0; i < 21_000; i++) file(r, `big/d${i % 50}/f${i}.js`, "");
    let t = Date.now();
    expect(checkWorkspaceFile("big/**/none.txt", r)).toMatch(/failed/);
    expect(Date.now() - t).toBeLessThan(15_000);
    file(r, "big/hit.txt");
    t = Date.now();
    expect(ok("big/*.txt", r)).toBe(true);
    expect(Date.now() - t).toBeLessThan(5_000);
  }, 180_000);
});

// ------------------------------------------------------------------ through the CLI (child runs, fake driver)

const PROGRAM = `doc Note {
  notes: text[]
}

type Files {
  files: text[]
}

agent Maker {
  model: "haiku"
  tools: ["Write"]
  workspace: { read: ["out/**"], write: ["out/**"] }
  public state note: Note at "note.md"
  make() -> Files ensures exists("out/*.txt")
    """Write one text file in the out folder."""
  jot() -> Note """Write public/note.md."""
}

main(x: text) {
  let m = new Maker()
  let f = m.make()
  let g = new HumanGate(name: "g")
  let d = await approval(m.jot(), by: g)
  return f
}
`;
const WRITE = { tool: "Write", input: { file_path: "../../../out/a.txt", content: "made\n" } };
const DONE = { structured: { files: ["out/a.txt"] } };
const JOT = [
  [
    { tool: "Write", input: { file_path: "public/note.md", content: "---\nnotes: []\n---\n# Note\n" } },
    { structured: "{{self}}/public/note.md" },
  ],
];

function project(make: unknown[][]): Project {
  const p = makeProject();
  projects.push(p);
  p.write("maker.ult", PROGRAM);
  p.fixtures("fx", { "Maker.make": make as never, "Maker.jot": JOT as never });
  return p;
}
const run = (p: Project, input: string, fixtures = "fx") =>
  runCli(["run", "maker.ult", "--arg", "x=1", "--driver", "fake", "--fixtures", fixtures], {
    cwd: p.root,
    env: p.env(),
    input,
    timeoutMs: 120_000,
  });
const log = (p: Project, out: string) => {
  const id = /^run: (\S+)/m.exec(out)?.[1] ?? "";
  const f = join(p.root, ".ultron", "runs", id, "run.log");
  return { id, text: existsSync(f) ? readFileSync(f, "utf8") : "" };
};
const show = (r: { code: number | null; stdout: string; stderr: string }) =>
  `exit ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`;

describe("T38 round 3: ensures exists in a real run", () => {
  it('[consumer] `ultron check` accepts ensures exists("<glob>")', async () => {
    const p = project([[DONE]]);
    const r = await runCli(["check", "maker.ult"], { cwd: p.root, env: p.env(), timeoutMs: 60_000 });
    expect(r.code, show(r)).toBe(0);
  }, 60_000);

  it("[repeated] no file after the call: a repair in the same key, the repair prompt names the full path; then it passes", async () => {
    const p = project([[DONE]]);
    // the probe fires when the repair prompt holds the full path of out/ (decision 67's problem line)
    p.fixtures("fx", {
      "Maker.make": [
        [DONE],
        [probe("repair", `no file matches ${join(p.root, "out", "*.txt")}`), WRITE, DONE],
        [WRITE, DONE],
      ] as never,
    });
    const r = await run(p, "approve\n\n");
    expect(r.code, show(r)).toBe(0);
    const l = log(p, r.stdout).text;
    expect(l, l).toMatch(/repair Maker\.make #1/);
    expect(l).not.toMatch(/repair Maker\.make #2/);
    const dirs = readdirSync(join(p.root, ".agents", "Maker"));
    expect(dirs.some((d) => existsSync(join(p.root, ".agents", "Maker", d, "private", "t38-probe-repair.txt")))).toBe(
      true,
    );
  }, 120_000);

  it("[missing] never a file: two repairs, then ContractViolation (not 0, not 75); no endless loop", async () => {
    const p = project([[DONE], [DONE], [DONE], [DONE]]);
    const r = await run(p, "approve\n\n");
    expect(r.code, show(r)).not.toBe(0);
    expect(r.code, show(r)).not.toBe(75);
    expect(`${r.stdout}${r.stderr}`, show(r)).toMatch(/ContractViolation/);
    expect(`${r.stdout}${r.stderr}`, show(r)).toMatch(/exists\("out\/\*\.txt"\)/);
    const l = log(p, r.stdout).text;
    expect((l.match(/repair Maker\.make #/g) ?? []).length, l).toBe(2);
  }, 120_000);

  it("[consumer] existence, not freshness: a file already there satisfies it with no repair", async () => {
    const p = project([[DONE]]);
    p.write("out/old.txt", "from an earlier run\n");
    const r = await run(p, "approve\n\n");
    expect(r.code, show(r)).toBe(0);
    expect(log(p, r.stdout).text).not.toMatch(/repair/);
  }, 120_000);

  it("[indirection] replay on resume does not re-check the disk: the file deleted during the pause, resume still passes", async () => {
    const p = project([[WRITE, DONE]]);
    const r1 = await run(p, "quit\n");
    expect(r1.code, show(r1)).toBe(75);
    const id = log(p, r1.stdout).id;
    rmSync(join(p.root, "out", "a.txt"));
    p.fixtures("empty", { "Other.none": [[]] as never });
    const r2 = await runCli(["resume", id, "--driver", "fake", "--fixtures", "empty"], {
      cwd: p.root,
      env: p.env(),
      input: "approve\n\n",
      timeoutMs: 120_000,
    });
    expect(r2.code, show(r2)).toBe(0);
    expect(r2.stdout).toMatch(/"out\/a\.txt"/);
  }, 180_000);
});
