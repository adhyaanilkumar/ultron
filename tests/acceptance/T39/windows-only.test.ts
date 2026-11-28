// T39 (tester, 2026-11-28): the Windows-only list is explicit. Every test or helper under tests/ that returns
// early or is skipped by platform is listed here by file, with how many gates it has and why. A new gate, a
// removed one, or a changed count fails this test until the list is updated, so a Linux or macOS run can say
// exactly what it did not run. Developers never edit this folder.
//
// Gates counted (the same regexes as the inventory run in the Linux container):
//   Windows-only: run-if(WIN), skip-if(!WIN), `if (!WIN) return`, `process.platform !== "win32") return`
//   POSIX-only:   `if (WIN) return`, `process.platform === "win32") return`
// (WIN stands for WIN, IS_WIN, isWin, win, or `process.platform === "win32"` in a run-if/skip-if.) The Vitest
// modifier names are spelled with joins below so that T26's guard, which counts those tokens in every test file,
// does not read this file as adding a skip.
// Not scanned: tests/acceptance/T26/ (its guard tests hold these words as strings) and this file.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SELF = "tests/acceptance/T39/windows-only.test.ts";
const RUN_IF = ["run", "If"].join("");
const SKIP_IF = ["skip", "If"].join("");

const W = String.raw`(?:WIN|IS_WIN|isWin|win|process\.platform === "win32")`;
const WIN_ONLY = [
  new RegExp(String.raw`\.${RUN_IF}\(\s*${W}\s*\)`, "g"),
  new RegExp(String.raw`\.${SKIP_IF}\(\s*!\s*${W}\s*\)`, "g"),
  /if \(\s*!\s*(?:WIN|IS_WIN|isWin|win)\s*\)\s*return\b/g,
  /process\.platform !== "win32"\)\s*return\b/g,
];
const POSIX_ONLY = [/if \(\s*(?:WIN|IS_WIN|isWin|win)\s*\)\s*return\b/g, /process\.platform === "win32"\)\s*return\b/g];

interface Entry {
  file: string;
  win: number;
  posix: number;
  reason: string;
}

const CASE =
  "Windows file names are case-insensitive (spec 4.2); on Linux and macOS (APFS default) other case is another file";
const ENV_CASE = "Windows environment names are case-insensitive; on POSIX a lower-case name is another variable";
const DOS = "8.3 short names, drive letters, trailing dots/spaces, streams, device and UNC paths exist on Windows only";
const CMD = "cmd.exe shims, PATHEXT and NoDefaultCurrentDirectoryInExePath are Windows-only process rules";
const JUNCTION = "junctions are Windows-only; the POSIX symlink cases are a gap (not tested), listed in the T39 report";

/** Every platform-gated file under tests/, with its gate counts and the reason. */
const GATES: Entry[] = [
  { file: "tests/acceptance/integration-w6/helpers.ts", win: 1, posix: 0, reason: `plantFakeNode: ${CMD}` },
  { file: "tests/acceptance/T07/access-modifiers.test.ts", win: 1, posix: 0, reason: CASE },
  { file: "tests/acceptance/T07/adversarial-r2.test.ts", win: 1, posix: 0, reason: CASE },
  { file: "tests/acceptance/T07/adversarial-r3.test.ts", win: 1, posix: 0, reason: DOS },
  { file: "tests/acceptance/T07/adversarial.test.ts", win: 2, posix: 0, reason: DOS },
  { file: "tests/acceptance/T07/workspace.test.ts", win: 1, posix: 0, reason: CASE },
  { file: "tests/acceptance/T08/doc-validator.test.ts", win: 1, posix: 0, reason: `${CASE}; back slashes` },
  { file: "tests/acceptance/T16/cli-process.test.ts", win: 1, posix: 0, reason: `${DOS}; back-slash paths` },
  { file: "tests/acceptance/T16/round2-verify.test.ts", win: 1, posix: 0, reason: CASE },
  { file: "tests/acceptance/T17/round1-verify.test.ts", win: 1, posix: 0, reason: CASE },
  { file: "tests/acceptance/T17/round2-verify.test.ts", win: 1, posix: 0, reason: CASE },
  { file: "tests/acceptance/T19/round1.test.ts", win: 2, posix: 0, reason: ENV_CASE },
  { file: "tests/acceptance/T19/round2.test.ts", win: 5, posix: 0, reason: ENV_CASE },
  { file: "tests/acceptance/T19/round3.test.ts", win: 1, posix: 0, reason: ENV_CASE },
  { file: "tests/acceptance/T19/round4-verify.test.ts", win: 3, posix: 0, reason: ENV_CASE },
  {
    file: "tests/acceptance/T22/adversarial.test.ts",
    win: 2,
    posix: 1,
    reason: `${CASE}; ${DOS}. POSIX-only: a file name holding ':' is illegal on Windows`,
  },
  { file: "tests/acceptance/T23/round1-verify.test.ts", win: 1, posix: 0, reason: CMD },
  { file: "tests/acceptance/T23/round2-verify.test.ts", win: 1, posix: 0, reason: CMD },
  {
    file: "tests/acceptance/T25/helpers-proof.test.ts",
    win: 1,
    posix: 0,
    reason: "taskkill /T semantics (a grandchild is missed once its parent is gone)",
  },
  {
    file: "tests/acceptance/T25/round1-verify.test.ts",
    win: 5,
    posix: 0,
    reason: "the PowerShell process-snapshot helper exists on Windows only (POSIX uses ps)",
  },
  {
    file: "tests/acceptance/T25/round2-verify.test.ts",
    win: 6,
    posix: 0,
    reason: "the PowerShell process-snapshot helper exists on Windows only (POSIX uses ps)",
  },
  { file: "tests/acceptance/T28/verify.test.ts", win: 1, posix: 0, reason: CASE },
  {
    file: "tests/acceptance/T28/verify2.test.ts",
    win: 0,
    posix: 1,
    reason: "POSIX-only: a named pipe (FIFO) as an import; Windows has no FIFO files",
  },
  { file: "tests/acceptance/T29/core-twice.test.ts", win: 5, posix: 0, reason: `${CASE}; ${DOS}` },
  { file: "tests/acceptance/T29/helpers.ts", win: 1, posix: 0, reason: `shortName(): ${DOS}` },
  {
    file: "tests/acceptance/T29/verify.test.ts",
    win: 3,
    posix: 0,
    reason: `${JUNCTION}; FileShare None locks are Windows-only`,
  },
  { file: "tests/acceptance/T33/live-smoke.test.ts", win: 1, posix: 0, reason: ENV_CASE },
  { file: "tests/acceptance/T33/round2.test.ts", win: 1, posix: 0, reason: `the upper-case folder case: ${CASE}` },
  { file: "tests/acceptance/T35/cli-usability.test.ts", win: 1, posix: 0, reason: ENV_CASE },
  {
    file: "tests/acceptance/T35/verify.test.ts",
    win: 6,
    posix: 0,
    reason: `${CMD}; detached children and taskkill /T. The POSIX tree kill is pinned by T39 login-probe-posix`,
  },
  { file: "tests/acceptance/T35/verify2.test.ts", win: 2, posix: 0, reason: ENV_CASE },
  {
    file: "tests/acceptance/T38/round3-exists.test.ts",
    win: 1,
    posix: 0,
    reason: `an 8.3 short name or a trailing dot of .agents: ${DOS}`,
  },
  {
    file: "tests/acceptance/T39/login-probe-posix.test.ts",
    win: 0,
    posix: 1,
    reason: "POSIX-only: process groups and an sh `claude`; T35 covers the Windows tree kill",
  },
  {
    file: "tests/acceptance/T39/probe-answer-kill.test.ts",
    win: 0,
    posix: 5,
    reason: "POSIX-only: process groups, setsid and an sh `claude`; on Windows the answer path has no tree to kill",
  },
  {
    file: "tests/acceptance/T39/probe-dies-with-ultron.test.ts",
    win: 0,
    posix: 13,
    reason:
      "POSIX-only: process groups, signals sent to a node harness and an sh `claude`; the Windows exit branch (taskkill /T /F) is untested",
  },
  { file: "tests/acceptance/T40/no-personal-context.test.ts", win: 1, posix: 0, reason: ENV_CASE },
  { file: "tests/acceptance/T40/verify.test.ts", win: 1, posix: 0, reason: ENV_CASE },
  { file: "tests/acceptance/T40/verify2.test.ts", win: 2, posix: 0, reason: `${CASE}; ${JUNCTION}` },
  {
    file: "tests/acceptance/T40/verify3.test.ts",
    win: 2,
    posix: 0,
    reason: `${CASE}; the bundled claude.exe of the Windows SDK package`,
  },
  { file: "tests/live/env.ts", win: 1, posix: 0, reason: "hasDeviceName(): Windows device names (CON, NUL) only" },
  { file: "tests/unit/guard-paths.test.ts", win: 2, posix: 0, reason: `${CASE}; ${DOS}` },
  { file: "tests/unit/runtime-exec.test.ts", win: 6, posix: 0, reason: CMD },
  {
    file: "tests/unit/session/ref-notes.test.ts",
    win: 1,
    posix: 0,
    reason: `a short-name or trimmed (trailing dot/space) segment: ${DOS}`,
  },
  { file: "tests/unit/t25-followups.test.ts", win: 1, posix: 0, reason: "the PowerShell process-snapshot helper" },
  { file: "tests/unit/t29-core-once.test.ts", win: 1, posix: 0, reason: `${CASE}; ${DOS}` },
  { file: "tests/unit/t33-live-versions.test.ts", win: 3, posix: 0, reason: DOS },
];

function* walk(d: string): Generator<string> {
  for (const e of readdirSync(d)) {
    const p = join(d, e);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (p.endsWith(".ts")) yield p;
  }
}

function count(text: string, res: RegExp[]): number {
  return res.reduce((n, re) => n + (text.match(re) ?? []).length, 0);
}

/** The gates actually in the tree, as `file win posix` lines. */
function scanned(): string[] {
  const out: string[] = [];
  for (const f of walk(join(REPO, "tests"))) {
    const rel = relative(REPO, f).split("\\").join("/");
    if (rel.startsWith("tests/acceptance/T26/") || rel === SELF) continue;
    const s = readFileSync(f, "utf8");
    const win = count(s, WIN_ONLY);
    const posix = count(s, POSIX_ONLY);
    if (win + posix > 0) out.push(`${rel} win=${win} posix=${posix}`);
  }
  return out.sort();
}

describe("T39: every platform-gated test is listed with a reason", () => {
  it("the list matches the gates in tests/ exactly (file and counts)", () => {
    const listed = GATES.map((g) => `${g.file} win=${g.win} posix=${g.posix}`).sort();
    expect(scanned()).toEqual(listed);
  });

  it("every entry has a reason and appears once", () => {
    const files = GATES.map((g) => g.file);
    expect(new Set(files).size).toBe(files.length);
    for (const g of GATES) expect(g.reason.trim().length, g.file).toBeGreaterThan(10);
  });

  it("the scan sees a gate it is shown (the regexes have teeth)", () => {
    const sample = [
      `it.${RUN_IF}(WIN)("x", () => {});`,
      `it.${SKIP_IF}(!WIN)(`,
      "if (!IS_WIN) return;",
      'if (process.platform !== "win32") return;',
      `it.${RUN_IF}(process.platform === "win32")(`,
    ].join("\n");
    expect(count(sample, WIN_ONLY)).toBe(5);
    expect(count('if (win) return;\nif (process.platform === "win32") return;', POSIX_ONLY)).toBe(2);
    expect(count('if (process.platform !== "win32") {', WIN_ONLY)).toBe(0);
  });
});
