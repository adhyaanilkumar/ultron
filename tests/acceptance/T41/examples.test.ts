// T41 acceptance tests: examples/main/ (a copy of each shipped example in the new form) and "no user-visible text
// says Vision". Independent tester, round 1. Developers never edit this folder.
//
// Pinned:
// - For every shipped example `examples/<rel>.ult` (outside examples/main/, fixtures and the toy repo) there is
//   `examples/main/<rel>.ult` whose entry point is `main(...)` (no `program Name(` line), declaring the same agents,
//   types, enums, docs and interfaces. `ultron check` (cwd = the repo, as the README runs them) gives the copy the
//   same outcome as the original: exit 0 and `ok:` for the normal examples; for the `-refused` ones the same exit
//   code and the same rule codes (positions may move). The hello copy runs on the fake driver to the same result.
// - No user-visible text says Vision: no source file under src/ (any string the CLI can print: src/cli/*.ts, the
//   compiler's and checker's messages, the runtime's errors), no std/*.ult and no package.json field contains the
//   word; and the output of every help topic, --version and a usage error does not either.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanEnv, runCli } from "../T16/helpers.js";
import {
  cleanupProjects,
  cli,
  declNames,
  EXAMPLES,
  exists,
  expectExit,
  fake,
  mainCopyOf,
  project,
  REPO,
  resultOf,
  rulesOf,
  runIdOf,
  runJson,
  shippedExamples,
  show,
} from "./helpers.js";

const T = 120_000;
afterEach(cleanupProjects);

const SHIPPED = shippedExamples();

describe("T41 examples/main/: a copy of every shipped example in the new form", () => {
  it("the shipped examples are found (hello, reviewers, the OOP samples, sdlc)", () => {
    expect(SHIPPED).toContain("hello.ult");
    expect(SHIPPED).toContain("sdlc/sdlc.ult");
    expect(SHIPPED.filter((x) => x.startsWith("oop/")).length).toBeGreaterThanOrEqual(18);
  });

  for (const rel of SHIPPED) {
    it(
      `${rel}: examples/main/${rel} exists, uses main(...), and checks with the same outcome`,
      async () => {
        const copy = mainCopyOf(rel);
        expect(exists(copy), `missing ${copy}`).toBe(true);
        const orig = readFileSync(join(EXAMPLES, ...rel.split("/")), "utf8");
        const text = readFileSync(copy, "utf8");
        expect(text, "the entry point is main(...)").toMatch(/^main\s*\(/m);
        expect(text, "no old-form entry point").not.toMatch(/^\s*program\s+[A-Za-z_]\w*\s*\(/m);
        expect(declNames(text)).toEqual(declNames(orig));
        const a = await cli(REPO, ["check", join(EXAMPLES, ...rel.split("/"))]);
        const b = await cli(REPO, ["check", copy]);
        expect(b.code, `original:\n${show(a)}\ncopy:\n${show(b)}`).toBe(a.code);
        expect(rulesOf(b), `original:\n${show(a)}\ncopy:\n${show(b)}`).toEqual(rulesOf(a));
        if (rel.includes("-refused")) {
          expect(b.code, show(b)).toBe(2);
        } else {
          expectExit(b, 0);
          expect(b.out).toContain(`ok: ${copy}`);
        }
      },
      T,
    );
  }

  it("examples/main/ holds nothing but those copies (and their support files)", () => {
    const extra: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".ult")) {
          const rel = relative(join(EXAMPLES, "main"), p).split(sep).join("/");
          if (!SHIPPED.includes(rel)) extra.push(rel);
        }
      }
    };
    expect(exists(join(EXAMPLES, "main")), "examples/main/ exists").toBe(true);
    walk(join(EXAMPLES, "main"));
    expect(extra, "a .ult under examples/main/ with no shipped original").toEqual([]);
  });

  it(
    "[consumer] examples/main/hello.ult runs on the fake driver to the same result as examples/hello.ult",
    async () => {
      const p = project();
      const summary = { title: "Notes", bullets: ["a"], tone: "plain" };
      const fx = { "Summarizer.init": [[]], "Summarizer.summarize": [[{ structured: summary }]] };
      const args = ["--arg", "file=file:///notes.md"];
      // Copied into the temp project (a file outside the project root has no default package).
      const orig = p.write("hello.ult", readFileSync(join(EXAMPLES, "hello.ult"), "utf8"));
      const copy = p.write("main/hello.ult", readFileSync(mainCopyOf("hello.ult"), "utf8"));
      const a = await cli(p.root, ["run", orig, ...fake(p, fx), ...args]);
      const b = await cli(p.root, ["run", copy, ...fake(p, fx), ...args]);
      expectExit(a, 0);
      expectExit(b, 0);
      expect(resultOf(b)).toEqual(resultOf(a));
      expect(runJson(p.root, runIdOf(a)).program).toBe("Hello");
      expect(runJson(p.root, runIdOf(b)).program).toBe("main");
    },
    T,
  );

  it(
    "[consumer] the real binary: `ultron check examples/main/hello.ult` exits 0 with ok",
    async () => {
      const r = await runCli(["check", join("examples", "main", "hello.ult")], {
        cwd: REPO,
        env: cleanEnv(project().home),
        timeoutMs: 60_000,
      });
      expect(r.code, `${r.stdout}\n${r.stderr}`).toBe(0);
      expect(r.stdout).toMatch(/^ok: .*hello\.ult\r?$/m);
    },
    T,
  );
});

// ------------------------------------------------------------------ no Vision

function filesUnder(dir: string, keep: (p: string) => boolean, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "generated") continue;
      filesUnder(p, keep, out);
    } else if (keep(p) && statSync(p).size < 2_000_000) out.push(p);
  }
  return out;
}

const OLD_NAME = /\bVision\b/i;

describe("T41 no user-visible text says Vision", () => {
  it("no file under src/ (every string the CLI, compiler, checker and runtime can print) has the old name", () => {
    const hits: string[] = [];
    for (const f of filesUnder(join(REPO, "src"), (p) => p.endsWith(".ts") || p.endsWith(".langium"))) {
      readFileSync(f, "utf8")
        .split("\n")
        .forEach((l, i) => {
          if (OLD_NAME.test(l)) hits.push(`${relative(REPO, f)}:${i + 1}: ${l.trim()}`);
        });
    }
    expect(hits).toEqual([]);
  });

  it("no std/*.ult prompt and no package.json field has the old name", () => {
    for (const f of filesUnder(join(REPO, "std"), (p) => p.endsWith(".ult"))) {
      expect(readFileSync(f, "utf8"), f).not.toMatch(OLD_NAME);
    }
    expect(readFileSync(join(REPO, "package.json"), "utf8")).not.toMatch(OLD_NAME);
  });

  it(
    "[consumer] help for every command, --version, a usage error and a wrong-extension file print no Vision",
    async () => {
      const p = project();
      const txt = p.write("notes.txt", "x\n");
      const argvs = [
        [],
        ["--help"],
        ["help"],
        ["--version"],
        ["nope"],
        ...["check", "build", "run", "resume", "objects"].flatMap((c) => [
          ["help", c],
          [c, "--help"],
        ]),
        ["check", txt],
        ["run", txt],
        ["check", "missing.ult"],
      ];
      for (const argv of argvs) {
        const r = await cli(p.root, argv);
        expect(`${r.out}\n${r.err}`, `ultron ${argv.join(" ")}`).not.toMatch(OLD_NAME);
      }
    },
    T,
  );
});
