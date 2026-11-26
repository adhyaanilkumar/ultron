// T29 acceptance: `ultron check std/core.ult` does not load core twice (tasks.md T29).
// Written by the independent tester before any T29 code exists. Developers never edit tests/acceptance/T29/.
//
// std/core.ult is the implicit prelude of every program (src/cli/project.ts CORE_PATH). Today checking or
// building the file itself, or a file that imports it, loads it a second time, so the T05 compile step
// (compileModules -> checkDuplicates) reports `duplicate-enum/-doc/-type/-interface/-class` for every
// declaration in it and the CLI exits 2. The T03 checker (`checkFile`) already keys modules by path; it is
// tested here too because T28 will route the CLI through it.
//
// What counts as "the prelude" is REAL file identity: every spelling of the same file (relative, absolute,
// `./`, `..`, slashes, drive-letter case, file-name case on Windows, 8.3 names, `\\?\`, a junction or a
// symlink) is core; a different file with identical bytes (a copy) is a user file that really redeclares
// core's names, and must still report them.
import { mkdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { check, checkFile } from "../../../src/checker/index.js";
import { main } from "../../../src/cli/main.js";
import {
  codeLines,
  declsOf,
  diffSnapshots,
  dupLines,
  EXAMPLES,
  flipDrive,
  IS_WIN,
  isFileAt,
  killAll,
  linesOf,
  makeSandbox,
  REPO,
  REPO_CORE,
  REPO_SDLC,
  type Sandbox,
  shortName,
  snapshot,
} from "./helpers.js";

const T = 60_000;
const CORE_DECLS = declsOf(REPO_CORE);

let sb: Sandbox;
beforeAll(() => {
  sb = makeSandbox();
}, 120_000);
afterAll(() => {
  killAll();
  sb?.cleanup();
}, 60_000);

/** Asserts a clean `ultron check` of `abs`: exit 0, stdout exactly `ok: <abs>`, nothing on stderr. */
function expectOk(r: { code: number | null; stdout: string; stderr: string; all: string }, abs?: string): void {
  expect(dupLines(r.all), "core must not be loaded twice: no duplicate-declaration lines").toEqual([]);
  expect(r.code, r.all).toBe(0);
  if (abs !== undefined) expect(r.stdout).toBe(`ok: ${abs}\n`);
  else expect(r.stdout).toMatch(/^ok: .+\n$/);
  expect(r.stderr).toBe("");
}

/**
 * A copy of core is a user file: every core declaration is reported once, naming both the prelude and the copy
 * (`<file>:<line>`; the compiler prints document paths, so the drive letter's case is not compared).
 */
function expectEveryCoreNameReported(all: string, copy: string, prelude: string): void {
  for (const d of CORE_DECLS) {
    const hits = codeLines(all, `duplicate-${d.kind}`).filter((l) =>
      l.includes(`: error: ${d.name} is declared more than once`),
    );
    expect(hits, `${d.kind} ${d.name}: one duplicate line\n${all}`).toHaveLength(1);
    const low = (hits[0] as string).toLowerCase();
    expect(low).toMatch(new RegExp(`${escapeRe(copy.toLowerCase())}:\\d+`));
    expect(low).toMatch(new RegExp(`${escapeRe(prelude.toLowerCase())}:\\d+`));
  }
  expect(dupLines(all)).toHaveLength(CORE_DECLS.length);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ======================================================================= the acceptance criteria, as consumers

describe("T29 [consumer] the real ultron binary on std/core.ult and std/sdlc.ult", () => {
  it(
    "[consumer] check std/core.ult prints exactly `ok: <abs>` on stdout, nothing on stderr, exit 0",
    async () => {
      expect(CORE_DECLS.length).toBeGreaterThanOrEqual(10);
      expectOk(await sb.run(["check", "std/core.ult"]), sb.core);
    },
    T,
  );

  it(
    "[consumer] build std/core.ult exits 0, prints `built: <root>/.ultron/build` and writes only there",
    async () => {
      const repoBefore = snapshot(join(REPO, ".ultron"));
      const before = snapshot(sb.root);
      const r = await sb.run(["build", "std/core.ult"]);
      expect(dupLines(r.all)).toEqual([]);
      expect(r.code, r.all).toBe(0);
      expect(r.stdout).toBe(`built: ${join(sb.root, ".ultron", "build")}\n`);
      expect(r.stderr).toBe("");
      const d = diffSnapshots(before, snapshot(sb.root));
      expect(d.removed).toEqual([]);
      expect(d.changed).toEqual([]);
      expect(d.added.filter((f) => !f.startsWith(".ultron/build/"))).toEqual([]);
      expect(diffSnapshots(repoBefore, snapshot(join(REPO, ".ultron")))).toEqual({
        added: [],
        removed: [],
        changed: [],
      });
    },
    T,
  );

  it(
    "[consumer] run std/core.ult --driver fake: exit 2 only because the file has no program (as std/sdlc.ult)",
    async () => {
      const fx = join(sb.root, "fx-empty");
      mkdirSync(fx, { recursive: true });
      const sdlc = await sb.run(["run", "std/sdlc.ult", "--driver", "fake", "--fixtures", fx]);
      expect(sdlc.code, sdlc.all).toBe(2);
      expect(sdlc.stderr).toContain("has no program to run");
      const r = await sb.run(["run", "std/core.ult", "--driver", "fake", "--fixtures", fx]);
      expect(dupLines(r.all)).toEqual([]);
      expect(r.code, r.all).toBe(2);
      expect(r.stderr).toContain(`${sb.core}: error: the file has no program to run.`);
      expect(linesOf(r.stderr).filter((l) => l.includes("error"))).toHaveLength(1);
    },
    T,
  );

  it(
    "[nested] check std/sdlc.ult (imports nothing, core is implicit) prints ok, no core duplicates",
    async () => {
      expectOk(await sb.run(["check", "std/sdlc.ult"]), join(sb.root, "std", "sdlc.ult"));
    },
    T,
  );

  it(
    "[nested] build std/sdlc.ult exits 0 with no duplicate lines",
    async () => {
      const r = await sb.run(["build", "std/sdlc.ult"]);
      expect(dupLines(r.all)).toEqual([]);
      expect(r.code, r.all).toBe(0);
    },
    T,
  );

  it(
    '[nested] a user file with `import "std/sdlc.ult"` checks ok, no core duplicates',
    async () => {
      const f = sb.write("uses-sdlc.ult", 'import "std/sdlc.ult"\n\nenum Mood { calm, busy }\n');
      expectOk(await sb.run(["check", "uses-sdlc.ult"]), f);
    },
    T,
  );

  it(
    "[repeated] check std/core.ult twice in a row gives the same clean result",
    async () => {
      expectOk(await sb.run(["check", "std/core.ult"]), sb.core);
      expectOk(await sb.run(["check", "std/core.ult"]), sb.core);
    },
    T,
  );
});

// ======================================================================= path spellings of the same file

describe("T29 [indirection] every spelling of std/core.ult is the prelude itself", () => {
  const spellings: Array<[string, () => string]> = [
    ["relative std/core.ult", () => "std/core.ult"],
    ["relative ./std/core.ult", () => "./std/core.ult"],
    ["with a .. segment std/../std/core.ult", () => "std/../std/core.ult"],
    ["with a no-op segment std/./core.ult", () => "std/./core.ult"],
    ["with a doubled slash std//core.ult", () => "std//core.ult"],
    ["absolute, native separators", () => sb.core],
    ["absolute, forward slashes", () => sb.core.split("\\").join("/")],
    ["absolute with a .. segment", () => [sb.root, "std", "..", "std", "core.ult"].join(sep)],
    [
      "absolute with a .. segment out of the root and back in",
      () => [sb.root, "..", "my proj", "std", "core.ult"].join(sep),
    ],
  ];
  for (const [name, spell] of spellings) {
    it(
      `[indirection] ${name}: check prints ok, exit 0`,
      async () => {
        expectOk(await sb.run(["check", spell()]));
      },
      T,
    );
  }

  it(
    "[indirection] Windows: back slashes std\\core.ult",
    async () => {
      if (!IS_WIN) return;
      expectOk(await sb.run(["check", "std\\core.ult"]));
    },
    T,
  );

  it(
    "[indirection] Windows: the drive letter in the other case (C: vs c:)",
    async () => {
      if (!IS_WIN) return;
      expectOk(await sb.run(["check", flipDrive(sb.core)]));
    },
    T,
  );

  it(
    "[indirection] Windows: other letter case of the folder and file name (STD/core.ult, std/CORE.ult, Std/Core.ult)",
    async () => {
      if (!IS_WIN) return;
      for (const v of ["STD/core.ult", "std/CORE.ult", "Std\\Core.ult"]) {
        if (!isFileAt(join(sb.root, v))) continue; // a case-sensitive folder: not the same file
        expectOk(await sb.run(["check", v]));
      }
    },
    T,
  );

  it(
    "[indirection] Windows: upper-case extension STD/Core.ULT never reports core names as duplicates",
    async () => {
      if (!IS_WIN || !isFileAt(join(sb.root, "STD", "Core.ULT"))) return;
      const r = await sb.run(["check", "STD/Core.ULT"]);
      expect(dupLines(r.all)).toEqual([]);
    },
    T,
  );

  it(
    "[indirection] Windows: a trailing dot or space is either the same file (ok) or no file (usage error), never a duplicate",
    async () => {
      if (!IS_WIN) return;
      for (const v of ["std/core.ult.", "std/core.ult "]) {
        const r = await sb.run(["check", v]);
        expect(dupLines(r.all), JSON.stringify(v)).toEqual([]);
        if (isFileAt(join(sb.root, v))) expectOk(r);
        else {
          expect(r.code, r.all).toBe(2);
          expect(r.stderr).toContain("no such file");
        }
      }
    },
    T,
  );

  it(
    "[indirection] Windows: the 8.3 short name of the core path is core (no duplicate lines)",
    async () => {
      const short = shortName(sb.core);
      if (short === undefined) return; // no 8.3 names on this volume
      const r = await sb.run(["check", short]);
      expect(dupLines(r.all), short).toEqual([]);
    },
    T,
  );

  it(
    "[indirection] Windows: the \\\\?\\ long-path prefix spelling is core (no duplicate lines)",
    async () => {
      if (!IS_WIN) return;
      const bs = String.fromCodePoint(0x5c);
      const prefixed = `${bs}${bs}?${bs}${sb.core}`;
      expect(isFileAt(prefixed)).toBe(true);
      const r = await sb.run(["check", prefixed]);
      expect(dupLines(r.all), prefixed).toEqual([]);
    },
    T,
  );

  it(
    "[indirection] a junction (directory link) stdlink -> std: check stdlink/core.ult prints ok, exit 0",
    async () => {
      if (!sb.link("stdlink", join(sb.root, "std"), "junction")) return; // the OS refused the link
      expectOk(await sb.run(["check", "stdlink/core.ult"]));
    },
    T,
  );

  it(
    "[indirection] a file symlink core-link.ult -> std/core.ult: check prints ok, exit 0",
    async () => {
      if (!sb.link("core-link.ult", sb.core, "file")) return; // no symlink privilege (Windows without dev mode)
      expectOk(await sb.run(["check", "core-link.ult"]));
    },
    T,
  );
});

// ======================================================================= explicit imports of core

describe("T29 [indirection] a file that imports std/core.ult explicitly loads it once", () => {
  const cases: Array<[string, string, string]> = [
    ['import "std/core.ult" at the project root', "imp-a.ult", 'import "std/core.ult"\n\nenum Mood { calm }\n'],
    ['import "../std/core.ult" from a sub-folder', "imp/b.ult", 'import "../std/core.ult"\n\nenum Mood { calm }\n'],
    [
      'import "std/core.ult" from a sub-folder (found from the project root)',
      "imp/deep/c.ult",
      'import "std/core.ult"\n\nenum Mood { calm }\n',
    ],
    [
      "two spellings of core imported in one file",
      "imp/d.ult",
      'import "../std/core.ult"\nimport "../std/./core.ult"\n\nenum Mood { calm }\n',
    ],
    [
      'import "std/sdlc.ult" and "std/core.ult"',
      "imp/e.ult",
      'import "std/sdlc.ult"\nimport "std/core.ult"\n\nenum Mood { calm }\n',
    ],
  ];
  for (const [name, rel, text] of cases) {
    it(
      `[indirection] ${name}: check prints ok, exit 0`,
      async () => {
        const f = sb.write(rel, text);
        expectOk(await sb.run(["check", rel]), f);
      },
      T,
    );
  }

  it(
    '[indirection] root-level file: import "./std/core.ult" prints ok, exit 0',
    async () => {
      const f = sb.write("imp-root.ult", 'import "./std/core.ult"\n\nenum Mood { calm }\n');
      expectOk(await sb.run(["check", "imp-root.ult"]), f);
    },
    T,
  );

  it(
    "[indirection] import of core through a junction (linked/core.ult) prints ok, exit 0",
    async () => {
      if (!sb.link("linked", join(sb.root, "std"), "junction")) return;
      const f = sb.write("imp-link.ult", 'import "linked/core.ult"\n\nenum Mood { calm }\n');
      expectOk(await sb.run(["check", "imp-link.ult"]), f);
    },
    T,
  );

  it(
    "[repeated] importing core AND redeclaring one of its names reports that one name once",
    async () => {
      sb.write("imp-redecl.ult", 'import "std/core.ult"\nenum Verdict { yes, no }\n');
      const r = await sb.run(["check", "imp-redecl.ult"]);
      expect(r.code, r.all).toBe(2);
      const enums = codeLines(r.all, "duplicate-enum");
      expect(enums, r.all).toHaveLength(1);
      expect(enums[0]).toContain("Verdict is declared more than once");
      expect(enums[0]).toContain("imp-redecl.ult:2");
      expect(dupLines(r.all).filter((l) => !l.includes("Verdict"))).toEqual([]);
    },
    T,
  );
});

// ======================================================================= copies of core are user files

describe("T29 [repeated] a COPY of std/core.ult is a user file that really redeclares core", () => {
  for (const rel of ["vendor/core.ult", "other/std/core.ult", "core.ult"]) {
    it(
      `[repeated] check ${rel} (identical bytes, another file): exit 2, every core name reported once`,
      async () => {
        const copy = sb.copyCore(rel);
        const r = await sb.run(["check", rel]);
        expect(r.code, r.all).toBe(2);
        expectEveryCoreNameReported(r.all, copy, sb.core);
      },
      T,
    );
  }

  it(
    '[indirection] a program that imports a copy (import "lib/core.ult"): every core name reported once',
    async () => {
      const copy = sb.copyCore("lib/core.ult");
      sb.write("uses-copy.ult", 'import "lib/core.ult"\n\nenum Mood { calm }\n');
      const r = await sb.run(["check", "uses-copy.ult"]);
      expect(r.code, r.all).toBe(2);
      expectEveryCoreNameReported(r.all, copy, sb.core);
    },
    T,
  );

  it(
    "[repeated] in-process CLI (prelude = this checkout's std/core.ult): the sandbox's std/core.ult is a copy",
    async () => {
      const r = await cliIn(["check", "std/core.ult"], sb.root);
      expect(r.code, r.all).toBe(2);
      expectEveryCoreNameReported(r.all, sb.core, REPO_CORE);
    },
    T,
  );
});

// ======================================================================= real duplicates still reported

describe("T29 [repeated] a file that really declares a name twice still reports it", () => {
  it(
    "[repeated] the two-line fixture `enum Tone { a }` twice: one duplicate-enum line, at the user's lines 1 and 2",
    async () => {
      const f = sb.write("two.ult", "enum Tone { a }\nenum Tone { b }\n");
      const r = await sb.run(["check", "two.ult"]);
      expect(r.code, r.all).toBe(2);
      const enums = codeLines(r.all, "duplicate-enum");
      expect(enums, r.all).toHaveLength(1);
      expect(enums[0]).toContain("Tone is declared more than once");
      expect(enums[0]).toMatch(/two\.ult:1\b/);
      expect(enums[0]).toMatch(/two\.ult:2\b/);
      expect(enums[0]?.startsWith(`${f}: error: `)).toBe(true);
      expect(r.all).not.toContain("core.ult");
    },
    T,
  );

  it(
    "[repeated] three declarations of one name (enum, type, doc): one line per extra declaration, with its line",
    async () => {
      sb.write("three.ult", "enum Tone { a }\ntype Tone { x: text }\ndoc Tone { }\n");
      const r = await sb.run(["check", "three.ult"]);
      expect(r.code, r.all).toBe(2);
      const type = codeLines(r.all, "duplicate-type");
      const doc = codeLines(r.all, "duplicate-doc");
      expect(type, r.all).toHaveLength(1);
      expect(doc, r.all).toHaveLength(1);
      expect(type[0]).toMatch(/three\.ult:2\b/);
      expect(doc[0]).toMatch(/three\.ult:3\b/);
      expect(codeLines(r.all, "duplicate-enum")).toEqual([]);
      expect(r.all).not.toContain("core.ult");
    },
    T,
  );

  it(
    "[repeated] a user file declaring a core name (enum Verdict) reports exactly that one clash against core",
    async () => {
      sb.write("verdict.ult", "enum Verdict { yes, no }\n");
      const r = await sb.run(["check", "verdict.ult"]);
      expect(r.code, r.all).toBe(2);
      const dups = dupLines(r.all);
      expect(dups, r.all).toHaveLength(1);
      expect(dups[0]).toContain("[duplicate-enum]");
      expect(dups[0]).toContain("Verdict is declared more than once");
      expect(dups[0]).toMatch(/core\.ult:\d+/);
      expect(dups[0]).toMatch(/verdict\.ult:1\b/);
    },
    T,
  );
});

// ======================================================================= missing and wrong-type arguments

describe("T29 [missing] / [wrong type] arguments keep their usage errors", () => {
  for (const cmd of ["check", "build"]) {
    it(
      `[missing] ${cmd} with no file: exit 2, "takes exactly one file, got 0", no duplicates`,
      async () => {
        const r = await sb.run([cmd]);
        expect(r.code).toBe(2);
        expect(r.stderr).toContain(`ultron: ${cmd} takes exactly one file, got 0.`);
        expect(dupLines(r.all)).toEqual([]);
      },
      T,
    );
  }

  it(
    "[missing] check std/nope.ult (no such file next to core): exit 2, no such file",
    async () => {
      const r = await sb.run(["check", "std/nope.ult"]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(`ultron: no such file: ${join(sb.root, "std", "nope.ult")}`);
      expect(dupLines(r.all)).toEqual([]);
    },
    T,
  );

  it(
    "[wrong type] check std/core.ult std/sdlc.ult (two files): exit 2, got 2",
    async () => {
      const r = await sb.run(["check", "std/core.ult", "std/sdlc.ult"]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("ultron: check takes exactly one file, got 2.");
      expect(dupLines(r.all)).toEqual([]);
    },
    T,
  );

  for (const v of ["std", "std/"]) {
    it(
      `[wrong type] check ${JSON.stringify(v)} (the std folder): exit 2, not a file; build writes nothing`,
      async () => {
        const r = await sb.run(["check", v]);
        expect(r.code).toBe(2);
        expect(r.stderr).toContain(`ultron: not a file: ${join(sb.root, "std")}`);
        expect(dupLines(r.all)).toEqual([]);
        const before = snapshot(sb.root);
        const b = await sb.run(["build", v]);
        expect(b.code).toBe(2);
        expect(diffSnapshots(before, snapshot(sb.root))).toEqual({ added: [], removed: [], changed: [] });
      },
      T,
    );
  }
});

// ======================================================================= over-refusal

describe("T29 [over-refusal] normal programs behave exactly as before", () => {
  for (const ex of EXAMPLES) {
    it(
      `[over-refusal] check ${ex}: ok, exit 0`,
      async () => {
        expectOk(await sb.run(["check", ex]), join(sb.root, ...ex.split("/")));
      },
      T,
    );
  }

  it(
    "[over-refusal] build examples/hello.ult: exit 0 and program.json written",
    async () => {
      const r = await sb.run(["build", "examples/hello.ult"]);
      expect(r.code, r.all).toBe(0);
      expect(JSON.parse(readFileSync(join(sb.root, ".ultron", "build", "program.json"), "utf8"))).toMatchObject({
        name: "Hello",
      });
    },
    T,
  );

  it(
    "[over-refusal] a syntax error on the user's line 3 is reported at line 3 (not offset by core's lines)",
    async () => {
      const f = sb.write("syn.ult", "enum Tone { a }\n\nenum {\n");
      const r = await sb.run(["check", "syn.ult"]);
      expect(r.code).toBe(2);
      const at = linesOf(r.stderr)
        .filter((l) => l.startsWith(`${f}:`))
        .map((l) => Number(/^.*?\.ult:(\d+):/.exec(l)?.[1]));
      expect(at.length).toBeGreaterThan(0);
      expect(new Set(at)).toEqual(new Set([3]));
      expect(dupLines(r.all)).toEqual([]);
    },
    T,
  );

  it(
    "[over-refusal] a normal user file next to core (no imports) checks ok",
    async () => {
      const f = sb.write("plain.ult", "enum Mood { calm, busy }\n\ntype Note {\n  mood: Mood\n  verdict: Verdict\n}\n");
      expectOk(await sb.run(["check", "plain.ult"]), f);
    },
    T,
  );
});

// ======================================================================= the T03 checker (T28 wires it in)

interface InProc {
  code: number;
  stdout: string;
  stderr: string;
  all: string;
}

/** The CLI's `main` in this process (prelude: this checkout's std/core.ult). Only read-only commands. */
async function cliIn(argv: string[], cwd: string, deps: Parameters<typeof main>[2] = {}): Promise<InProc> {
  let stdout = "";
  let stderr = "";
  const code = await main(
    argv,
    {
      stdout: { write: (t: string) => (stdout += t) },
      stderr: { write: (t: string) => (stderr += t) },
      stdin: Readable.from([]),
      cwd,
      env: { NO_COLOR: "1" },
    },
    deps,
  );
  return { code, stdout, stderr, all: stdout + stderr };
}

/** T03's checker as a CLI CheckFn: what T28 plugs into `check`, `build` and `run`. */
const t03 = { check: (ast: unknown, file: string) => check(ast, { path: file }) };

describe("T29 [consumer] the T03 checker passes on std/core.ult (T28 routes the CLI through it)", () => {
  it(
    "[consumer] checkFile(std/core.ult) returns no diagnostics at all",
    async () => {
      expect(await checkFile(REPO_CORE)).toEqual([]);
    },
    T,
  );

  it(
    "[nested] checkFile(std/sdlc.ult) returns no diagnostics at all",
    async () => {
      expect(await checkFile(REPO_SDLC)).toEqual([]);
    },
    T,
  );

  it(
    "[indirection] checkFile on other spellings of core (.. segment, forward slashes, drive case) returns []",
    async () => {
      const variants = [join(REPO, "std", "..", "std", "core.ult"), REPO_CORE.split("\\").join("/")];
      if (IS_WIN) variants.push(flipDrive(REPO_CORE));
      for (const v of variants) expect(await checkFile(v), v).toEqual([]);
    },
    T,
  );

  it(
    "[indirection] checkFile on the sandbox's core with stdDir = the sandbox's std (and via the junction) returns []",
    async () => {
      const std = join(sb.root, "std");
      expect(await checkFile(sb.core, { stdDir: std })).toEqual([]);
      if (sb.link("chk-link", std, "junction")) {
        expect(await checkFile(join(sb.root, "chk-link", "core.ult"), { stdDir: std })).toEqual([]);
      }
    },
    T,
  );

  it(
    "[repeated] checkFile still reports a name declared twice in the user's file (duplicate-name, line 2)",
    async () => {
      const f = sb.write("chk-two.ult", "enum Tone { a }\nenum Tone { b }\n");
      const d = await checkFile(f, { stdDir: join(sb.root, "std") });
      expect(d.map((x) => [x.code, x.line])).toEqual([["duplicate-name", 2]]);
    },
    T,
  );

  it(
    "[consumer] in-process CLI with T03's checker wired in: check std/core.ult prints ok, exit 0",
    async () => {
      const r = await cliIn(["check", REPO_CORE], REPO, t03);
      expect(dupLines(r.all)).toEqual([]);
      expect(r.code, r.all).toBe(0);
      expect(r.stdout).toBe(`ok: ${REPO_CORE}\n`);
      expect(r.stderr).toBe("");
    },
    T,
  );

  it(
    "[nested] in-process CLI with T03's checker wired in: check std/sdlc.ult prints ok, exit 0",
    async () => {
      const r = await cliIn(["check", REPO_SDLC], REPO, t03);
      expect(dupLines(r.all)).toEqual([]);
      expect(r.code, r.all).toBe(0);
    },
    T,
  );

  it(
    "[repeated] in-process CLI, no checker: check std/core.ult twice in one process, both ok",
    async () => {
      for (let i = 0; i < 2; i++) {
        const r = await cliIn(["check", "std/core.ult"], REPO);
        expect(dupLines(r.all), `run ${i + 1}`).toEqual([]);
        expect(r.code, r.all).toBe(0);
        expect(r.stdout).toBe(`ok: ${REPO_CORE}\n`);
      }
    },
    T,
  );
});
