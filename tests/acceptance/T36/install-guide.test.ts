// T36 criterion 1: INSTALL.md, linked from the README, and every command in it run with its output compared.
// Written by the independent tester before any T36 code exists; developers never edit tests/acceptance/T36/.
// The block conventions are pinned in the header of helpers.ts (read it first). Needs `npm run build`.
// Titles carry the round-1 attack kind: [missing] [repeated] [wrong type] [nested] [indirection] [consumer].
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { filesList, trackedFiles } from "../../../scripts/pack-files.mjs";
import { BILLING_VARS } from "../../../src/session/plan-guard.js";
import { cliEnv, npmEnv, packDryRun, readPkg } from "../T34/helpers.js";
import {
  BIN,
  type BlockRun,
  commandLines,
  type Doc,
  freshDir,
  INSTALL_MD,
  isShell,
  killAll,
  literalFor,
  liveEnv,
  outputMatches,
  parseDoc,
  REPO,
  readDoc,
  runGuide,
  SECTION,
  sectionOf,
  sourceLiterals,
  splitWords,
  tagOf,
  tmpGroup,
} from "./helpers.js";

const LIVE = process.env.ULTRON_LIVE === "1";

function doc(): Doc {
  return readDoc();
}

function section(re: RegExp): { title: string; text: string } {
  const s = sectionOf(doc(), re);
  if (s === undefined) throw new Error(`INSTALL.md has no "## " section matching ${re}`);
  return s;
}

const blocksIn = (re: RegExp) => doc().blocks.filter((b) => re.test(b.section));

// ================================================================== the helpers themselves

describe("T36 helpers (self-check of the tester's own tools)", () => {
  it("outputMatches: <x> spans, ... lines, CRLF and trailing spaces", () => {
    expect(outputMatches("ok: <path>", "ok: C:\\a b\\hello.ult\r\n")).toBe(true);
    expect(outputMatches("ok: <path>", "ok: \n")).toBe(false);
    expect(outputMatches("run: <id>\n...\nresult: <json>", "run: r-1\nx\ny\nresult: {}\n")).toBe(true);
    expect(outputMatches("run: <id>\nresult: <json>", "run: r-1\nx\nresult: {}\n")).toBe(false);
    expect(outputMatches("a.b", "aXb")).toBe(false);
  });
  it("splitWords keeps quoted words together", () => {
    expect(splitWords(`ultron run x.ult --arg idea="Add a slugify() helper" --arg 'k=v w'`)).toEqual([
      "ultron",
      "run",
      "x.ult",
      "--arg",
      "idea=Add a slugify() helper",
      "--arg",
      "k=v w",
    ]);
  });
  it("parseDoc finds blocks, tags, attrs, sections and the prose after a block", () => {
    const d = parseDoc(
      "# T\n\n## Install ultron\n\n```sh run\n$ ultron --version\n```\n\n```text expect\nultron <v>\n```\nFix it.\n",
    );
    expect(d.blocks.map((b) => [b.lang, b.tags, b.section])).toEqual([
      ["sh", ["run"], "Install ultron"],
      ["text", ["expect"], "Install ultron"],
    ]);
    expect(commandLines(d.blocks[0] as never)).toEqual(["ultron --version"]);
    expect(d.blocks[1]?.after).toBe("Fix it.");
  });
  it("literalFor: a template placeholder matches anything, a short literal never counts", () => {
    const lits = sourceLiterals();
    expect(literalFor("ultron: no such file: <path>", lits)).toBeDefined();
    // T39: Node 22 minimum, owner decision 2026-11-28
    expect(literalFor("ultron needs Node 22.22.2 or newer, but this is Node 18.19.0.", lits)).toBeDefined();
    expect(literalFor("ultron: the moon is made of cheese and it broke.", lits)).toBeUndefined();
  });
});

// ================================================================== the file and its link

describe("T36 c1 [missing] INSTALL.md exists, is tracked and is linked from the README", () => {
  it("[missing] INSTALL.md is at the repo root", () => {
    expect(existsSync(INSTALL_MD), INSTALL_MD).toBe(true);
  });

  it("[missing] git tracks it (an untracked guide cannot ship: the pack rule packs tracked files only)", () => {
    const r = spawnSync("git", ["-C", REPO, "ls-files", "--error-unmatch", "INSTALL.md"], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
  });

  it("[indirection] README.md links to it with a relative markdown link that resolves", () => {
    const readme = readFileSync(join(REPO, "README.md"), "utf8");
    const links = [...readme.matchAll(/\]\(\s*(\.\/)?INSTALL\.md(#[^)\s]*)?\s*\)/g)];
    expect(links.length, "a [..](INSTALL.md) link in README.md").toBeGreaterThan(0);
  });

  it("[consumer] every relative link in INSTALL.md names a file that ships in the package", () => {
    const pkg = readPkg();
    const files = (Array.isArray(pkg.files) ? pkg.files : []).map((f) => String(f).replace(/^\.\//, ""));
    const ships = (p: string) =>
      p === "package.json" || files.includes(p) || p.startsWith("dist/") || files.some((f) => p.startsWith(`${f}/`));
    const bad: string[] = [];
    for (const m of doc().text.matchAll(/\]\(\s*([^)\s#]+)(#[^)\s]*)?\s*\)/g)) {
      const target = (m[1] ?? "").replace(/^\.\//, "");
      if (/^[a-z]+:/i.test(target)) continue;
      if (!ships(target)) bad.push(target);
    }
    expect(bad, "links an installed user cannot follow (sdlc/, src/ and tests/ do not ship)").toEqual([]);
  });

  it("[repeated] every required section is there exactly once", () => {
    const d = doc();
    for (const [name, re] of Object.entries(SECTION)) {
      const n = [...d.sections.keys()].filter((t) => re.test(t)).length;
      expect(n, `sections matching ${name} ${re}`).toBeGreaterThanOrEqual(1);
    }
    const titles = d.headings.filter((h) => h.level === 2).map((h) => h.title.toLowerCase());
    expect(new Set(titles).size, "no repeated ## heading").toBe(titles.length);
  });
});

// ================================================================== what the sections say

describe("T36 c1 the sections say what tasks.md asks", () => {
  // T39: Node 22 minimum, owner decision 2026-11-28
  it("[missing] what to install first: Node 22 or newer, Claude Code, a plan login, no API key", () => {
    const t = section(SECTION.prereqs).text;
    // T39: Node 22 minimum, owner decision 2026-11-28
    expect(t).toMatch(/Node(\.js)? 22 or newer|Node(\.js)? >= ?22|Node(\.js)? 22\+/i);
    expect(t).toMatch(/Claude Code/);
    expect(t, "how to log in").toMatch(/\/login|claude login|claude auth login/);
    expect(t, "the plan login, not an API key").toMatch(/plan/i);
    expect(t).toContain("ANTHROPIC_API_KEY");
    expect(t, "the reader is told the key must NOT be set").toMatch(/not (be )?set|unset|Remove-Item Env:/i);
  });

  it("[missing] how to install ultron from the package: an `install` block of npm install lines", () => {
    const blocks = blocksIn(SECTION.install).filter((b) => isShell(b) && tagOf(b) === "install");
    expect(blocks.length, "a ```sh install block in the install section").toBeGreaterThan(0);
    for (const b of blocks) {
      for (const l of commandLines(b)) {
        const w = splitWords(l);
        expect(w.slice(0, 2), l).toEqual(["npm", "install"]);
        expect(w.includes("-g") || w.includes("--global") || w.some((x) => x.startsWith("--prefix")), l).toBe(true);
        expect(w.length, `${l}: names the package or the tarball`).toBeGreaterThan(2);
      }
    }
    expect(section(SECTION.install).text, "how to see it worked").toContain("ultron --version");
  });

  it("[missing] the first program: hello.ult as a file block equal to examples/hello.ult", () => {
    const hello = blocksIn(SECTION.first).filter((b) => b.attrs.file === "hello.ult");
    expect(hello.length, "a ```ult file=hello.ult block").toBe(1);
    const want = readFileSync(join(REPO, "examples", "hello.ult"), "utf8")
      .replace(/\r\n/g, "\n")
      .trimEnd();
    expect(hello[0]?.body.trimEnd()).toBe(want);
  });

  it("[missing] the first program: `ultron check hello.ult` runs offline, and hello runs live with its result line", () => {
    const fb = blocksIn(SECTION.first).filter(isShell);
    const lines = (tag: string) => fb.filter((b) => tagOf(b) === tag).flatMap(commandLines);
    expect(
      lines("run").some((l) => /^ultron check \S*hello\.ult$/.test(l)),
      "a run block: ultron check hello.ult",
    ).toBe(true);
    expect(
      lines("live").some((l) => /^ultron run \S*hello\.ult\b/.test(l) && /--arg file=/.test(l)),
      "a live block: ultron run hello.ult --arg file=...",
    ).toBe(true);
    const d = doc();
    const live = d.blocks.findIndex((b) => isShell(b) && tagOf(b) === "live" && /hello\.ult/.test(b.body));
    const exp = d.blocks.slice(live + 1).find((b) => b.tags.includes("expect"));
    expect(exp?.body, "the expected live output").toMatch(/^run: .+$/m);
    expect(exp?.body).toMatch(/^result: .+$/m);
  });

  it("[missing] where the logs are: .ultron/runs/<runId>/ and its journal", () => {
    const t = section(SECTION.logs).text;
    expect(t).toMatch(/\.ultron\/runs\/</);
    expect(t).toContain("journal.jsonl");
    expect(t, "the objects' folders too").toContain(".agents/");
  });

  it("[missing] how to answer a gate: the four verdicts, quit, exit 75 and ultron resume", () => {
    const t = section(SECTION.gate).text;
    for (const w of ["approve", "changes", "reject", "sendBack", "quit", "ultron resume", "75"]) {
      expect(t, w).toContain(w);
    }
  });

  it("[nested] the gate is shown by a run block that answers it on stdin, and the output shows the question and the record", () => {
    const d = doc();
    const idx = d.blocks.findIndex(
      (b, i) =>
        SECTION.gate.test(b.section) && isShell(b) && tagOf(b) === "run" && d.blocks[i + 1]?.tags.includes("stdin"),
    );
    expect(idx, "a ```sh run block followed by ```text stdin in the gate section").toBeGreaterThanOrEqual(0);
    const stdin = d.blocks[idx + 1]?.body ?? "";
    expect(stdin).toMatch(/^(approve|changes|reject|sendBack)\b/m);
    const exp = d.blocks[idx + 2];
    expect(exp?.tags, "then a ```text expect block").toContain("expect");
    expect(exp?.body).toMatch(/Gate ".+" asks for a decision\./);
    expect(exp?.body).toContain("Verdict: approve | changes | reject | sendBack (or quit to pause the run)");
    expect(exp?.body).toMatch(/Recorded: (approve|changes|reject|sendBack)\./);
  });

  it("[consumer] std/sdlc.ult for an installed user: the guide says how an SDLC program finds it", () => {
    expect(doc().text).toContain("std/sdlc.ult");
  });
});

// ================================================================== the five commonest errors

describe("T36 c1 [indirection] the commonest errors are real messages, so the guide cannot drift from the code", () => {
  const errorBlocks = () => blocksIn(SECTION.errors).filter((b) => b.lang === "text" && b.tags.includes("error"));

  it("[missing] at least five ```text error blocks, each followed by a fix", () => {
    const bs = errorBlocks();
    expect(bs.length).toBeGreaterThanOrEqual(5);
    for (const b of bs) expect(b.after.length, `a fix after the error at line ${b.line}`).toBeGreaterThan(20);
  });

  it("[indirection] every line of every error block is produced by a literal in src/", () => {
    const lits = sourceLiterals();
    const bad: string[] = [];
    for (const b of errorBlocks()) {
      for (const l of b.body.split("\n").filter((x) => x.trim() !== "")) {
        if (literalFor(l, lits) === undefined) bad.push(`line ${b.line}: ${l}`);
      }
    }
    expect(bad, "error text no src/ literal produces (copy it from the real output)").toEqual([]);
  });

  it("[repeated] the blocks are five different errors (their first lines come from different literals)", () => {
    const lits = sourceLiterals();
    const firsts = errorBlocks().map((b) => literalFor(b.body.split("\n").find((x) => x.trim() !== "") ?? "", lits));
    const ids = firsts.map((l) => (l ? `${l.file}:${l.text}` : "none"));
    expect(new Set(ids).size, ids.join("\n")).toBe(ids.length);
  });

  it("[missing] they include Node too old, Claude Code not found, not logged in and a billing variable", () => {
    const all = errorBlocks()
      .map((b) => b.body)
      .join("\n");
    expect(all).toMatch(/or newer, but this is/);
    expect(all).toContain("Claude Code (the claude program) was not found on PATH.");
    expect(all).toContain("Claude Code is not logged in.");
    expect(all).toMatch(/so this run would bill per call instead of using your Claude plan\./);
  });
});

// ================================================================== every command is run

describe("T36 c1 [consumer] every command in the guide is run and its output compared", () => {
  let runs: BlockRun[] = [];
  let project = "";

  beforeAll(async () => {
    if (!existsSync(INSTALL_MD)) return;
    if (!existsSync(BIN)) throw new Error(`run npm run build first: ${BIN}`);
    project = freshDir("guide", "install-guide");
    const home = freshDir("home", "install-guide");
    runs = await runGuide(doc(), {
      project,
      pkg: REPO,
      bin: BIN,
      env: cliEnv(home),
      ...(LIVE ? { live: liveEnv(BILLING_VARS) } : {}),
    });
  }, 900_000);

  afterAll(() => {
    killAll();
    rmSync(tmpGroup("install-guide"), { recursive: true, force: true, maxRetries: 5 });
  });

  it("[missing] every shell block is tagged run, live or install (an untagged command is never run)", () => {
    const bad = doc()
      .blocks.filter((b) => isShell(b) && tagOf(b) === undefined)
      .map((b) => `line ${b.line}: \`\`\`${b.lang} ${b.tags.join(" ")}`);
    expect(bad).toEqual([]);
    const two = doc().blocks.filter(
      (b) => isShell(b) && b.tags.filter((t) => ["run", "live", "install"].includes(t)).length > 1,
    );
    expect(
      two.map((b) => b.line),
      "exactly one tag",
    ).toEqual([]);
  });

  it("[wrong type] a run or live block holds only ultron commands, as an installed user types them", () => {
    const bad: string[] = [];
    for (const b of doc().blocks.filter((x) => isShell(x) && (tagOf(x) === "run" || tagOf(x) === "live"))) {
      for (const l of commandLines(b)) {
        if (!/^ultron(\s|$)/.test(l)) bad.push(`line ${b.line}: ${l}`);
        if (/dist[\\/]cli[\\/]bin\.js|node_modules/.test(l)) bad.push(`line ${b.line}: checkout path in ${l}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("[missing] the guide has at least: ultron --version, a check, an offline run --driver fake, and a gate answered on stdin", () => {
    const run = doc()
      .blocks.filter((b) => isShell(b) && tagOf(b) === "run")
      .flatMap(commandLines);
    expect(run).toContain("ultron --version");
    expect(run.some((l) => /^ultron check /.test(l))).toBe(true);
    expect(
      run.some(
        (l) =>
          /^ultron run .*--driver fake .*--fixtures /.test(l) || /^ultron run .*--fixtures .*--driver fake/.test(l),
      ),
    ).toBe(true);
  });

  it("[consumer] every run block ran and printed what the guide says (exit code and output)", () => {
    expect(runs.length, "run blocks found").toBeGreaterThan(0);
    const failed = runs
      .filter((r) => r.skipped === undefined && !r.ok)
      .map((r) => `${r.problem}\n--- expected\n${r.expect?.body ?? "(none)"}\n--- got\n${r.output}`);
    expect(failed.join("\n\n")).toBe("");
  });

  it("[consumer] `ultron --version` in the guide shows this package's version", () => {
    const v = runs.find((r) => r.commands.some((c) => c.argv.join(" ") === "ultron --version"));
    expect(v?.output).toBe(`ultron ${String(readPkg().version)}\n`);
  });

  it("[nested] every run id the guide's runs print has its log folder .ultron/runs/<id>/ with journal.jsonl", () => {
    const ids = runs.flatMap((r) => [...r.output.matchAll(/^run: (\S+)$/gm)].map((m) => m[1] ?? ""));
    expect(ids.length, "the guide runs at least one program offline").toBeGreaterThan(0);
    for (const id of ids) {
      expect(existsSync(join(project, ".ultron", "runs", id, "journal.jsonl")), id).toBe(true);
    }
  });

  it("[indirection] live blocks ran only with ULTRON_LIVE=1, and then passed", () => {
    const live = runs.filter((r) => tagOf(r.block) === "live");
    expect(live.length, "the guide has a live block").toBeGreaterThan(0);
    for (const r of live) {
      if (!LIVE) expect(r.skipped, `line ${r.block.line}`).toBeDefined();
      else expect(r.ok, `${r.problem}\n${r.output}`).toBe(true);
    }
  });

  it("[repeated] the expected output of the offline blocks does not depend on the run: running the guide twice agrees", async () => {
    if (!existsSync(INSTALL_MD)) throw new Error("T36 not implemented: no INSTALL.md");
    const again = await runGuide(doc(), {
      project: freshDir("guide2", "install-guide"),
      pkg: REPO,
      bin: BIN,
      env: cliEnv(freshDir("home2", "install-guide")),
    });
    expect(again.filter((r) => r.skipped === undefined && !r.ok).map((r) => r.problem)).toEqual([]);
  }, 600_000);
});

// ================================================================== the package carries the guide

describe("T36 c1 [consumer] the package ships INSTALL.md and README.md (pack rule kept in step)", () => {
  it("[missing] package.json `files` lists ./INSTALL.md next to ./README.md", () => {
    const files = readPkg().files;
    expect(Array.isArray(files)).toBe(true);
    expect(files).toContain("./INSTALL.md");
    expect(files).toContain("./README.md");
  });

  it("[indirection] the pack rule generates the same list (`filesList(trackedFiles())` of scripts/pack-files.mjs)", async () => {
    const t = trackedFiles(REPO);
    expect(t.git).toBe(true);
    if (!t.git) return;
    expect(readPkg().files).toEqual(filesList(t));
  });

  it("[consumer] `npm run pack:check` passes and the npm pack list holds INSTALL.md and README.md", async () => {
    const r = spawnSync(process.execPath, [join(REPO, "scripts", "pack-files.mjs"), "check"], {
      cwd: REPO,
      encoding: "utf8",
      env: npmEnv(join(freshDir("npmrc", "install-guide"), "npmrc")),
      timeout: 180_000,
    });
    expect(r.status, r.stderr).toBe(0);
    const info = await packDryRun(npmEnv(join(freshDir("npmrc2", "install-guide"), "npmrc")));
    const paths = info.files.map((f) => f.path);
    expect(paths).toContain("INSTALL.md");
    expect(paths).toContain("README.md");
  }, 240_000);
});

describe("T36 c2 [missing] `npm run test:install` exists and is not part of `npm test`", () => {
  it("[missing] scripts.test:install runs scripts/test-install.mjs", () => {
    const s = readPkg().scripts ?? {};
    expect(String(s["test:install"] ?? "")).toMatch(/node\s+scripts[\\/]test-install\.mjs/);
  });

  it("[wrong type] `npm test` does not reach it (no test:install in the test script, no test file under tests/ named for it)", () => {
    const s = readPkg().scripts ?? {};
    expect(String(s.test ?? "")).not.toMatch(/test:install|test-install/);
    expect(existsSync(join(REPO, "scripts", "test-install.test.ts"))).toBe(false);
  });
});
