// T33 acceptance: `npm run test:live`, the live smoke test of the CLI boundary (tasks.md T33). Written by the
// independent tester before any T33 code exists; developers never edit this folder. Offline: every model call goes
// to a fake `query()` (helpers.ts fakeCli), every program run to a fake `exec`, every transcript read to a fake.
//
// MEASURED (tester's live calls, 2026-11-27, plan login, no API key, SDK 0.3.331 with its bundled CLI 2.1.331,
// installed CLI 2.1.332, haiku, isolated folders under C:/git/.t33-live, parent CLAUDE_CODE_* variables removed,
// T40 switches on and the ultron-context plugin given; a probe script outside the repo, the raw SDK query()):
//   # | call                                        | maxTurns | result
//   1 | output schema {ok: boolean}                 | 1        | success, num_turns 2, structured_output {ok:true}
//   2 | "Use the Read tool to read C:\Windows\win.ini", hook denies Read | 1 | the SDK iterator threw (not caught)
//   3 | same as 2, the throw caught                 | 1        | error_max_turns + permission_denials, THEN the throw
//   4 | plain "Reply with the single word ok."      | 2        | success, num_turns 1, permission_denials []
//   5 | same as 2                                   | 2        | success, num_turns 2, permission_denials [Read]
// The probe folders and their transcript folders were deleted afterwards.
// - A call with an output schema and maxTurns 1 SUCCEEDS: the stream has an assistant tool_use named
//   StructuredOutput (seen by the PreToolUse hook too), the result has structured_output, num_turns 2.
// - A hook-denied Read with maxTurns 1 ends `error_max_turns`, is_error true, permission_denials
//   [{tool_name, tool_use_id, tool_input}], and then the SDK's iterator THROWS "Claude Code returned an error
//   result: Reached maximum number of turns (1)" AFTER yielding the result. With maxTurns 2 the same call is
//   `success` with the same non-empty permission_denials. So the deny check needs maxTurns 2 (or must keep the
//   result it saw before the throw); ultron's SdkDriver today loses that result (it throws past it).
// - A plain call with maxTurns 2 is `success`, num_turns 1.
// - The transcript is `<home>/.claude/projects/<cwd with every non-alphanumeric character as '-'>/<session_id>.jsonl`
//   (C:/git/.t33-live/schema -> C--git--t33-live-schema). Every one of the 5 transcripts scanned clean: no
//   e-mail-shaped string, no AutoMem, no git status block, no e-mail sentence (ultron-context listed in init).
// - `claude --version` prints `2.1.332 (Claude Code)`; the bundled claude.exe prints `2.1.331 (Claude Code)`.
// - `claude plugin validate std/plugins/ultron-context`: exit 0, last line `Validation passed with warnings`, about
//   40 lines of output with absolute paths, on both CLIs; a missing folder exits 1 with `Validation failed`.
//
// CONTRACT pinned here (tester's choices where tasks.md is silent; the owner may change them):
// - Module `tests/live/smoke.ts` (inside tests/, so it is never shipped and may use the T40 scanner) exports
//   `MAX_LIVE_CALLS` (8), `runLive(deps, opts?)` and `versionWarnings(recorded, installed)`. The `test:live` entry
//   builds the real deps and prints `report`, exiting with `exitCode`.
// - `runLive(deps: LiveDeps, opts?: { maxCalls?: unknown }): Promise<{ exitCode, report, calls, checks }>`
//   (types in helpers.ts). deps: `query` (the SDK's), `exec(file, args, {cwd})` for `--version` and
//   `plugin validate` (no model), `readTranscript(sessionId, cwd)`, `programs: {installed, bundled}`,
//   `sdkVersion`, `tempRoot` (every call's isolated folder is inside it), `versionsFile`. The environment checked
//   is `process.env`. `opts.maxCalls` may only LOWER the cap: no value lets more than 8 calls through.
// - Opt-in: `ULTRON_LIVE` exactly "1". Otherwise, or when a billing variable is set (plan-guard BILLING_VARS:
//   credentials non-blank, provider switches on or unclear, names folded on win32: the T35 first-run rule for the
//   real driver), it refuses: exitCode non-zero, 0 calls, no program run, no transcript read, versions.json not
//   written, and the report names the reason (`ULTRON_LIVE=1`, or the variable's NAME, never its value).
// - `checks` lists the six ids in order: schemas, structured-output, denied-tool, plain-call, personal-context,
//   plugin-validate. The report has one line per check starting `PASS` or `FAIL` and naming the id; a line
//   `calls: N of M` (or `calls made: N/M`); the installed CLI, bundled CLI and SDK versions. One screen: at most
//   25 lines of at most 120 characters, no control character but the line feed. Never an e-mail address, a key
//   value, a denied tool's input, the home folder, or a CLI's raw output dump.
// - exitCode 0 only when all six pass. A failed check (or a call that throws, or the cap) never hides a later
//   check: all six are always reported, and plugin-validate (not a model call) runs even with 0 calls left.
// - Every call: `cwd` inside tempRoot, model haiku, `maxTurns` 1 or 2, no `resume` (fresh sessions), ultron's own
//   options (T40 env switches on, the ultron-context plugin). The schema calls send, between them, the five
//   shapes: an object root, a wrapped list, a wrapped enum or bool, a ref, a root `$defs` with a `$ref`; each is
//   a CLI view (`cliOutputSchema` of itself) within the measured rule (T30 cliProblems).
// - Check 3's prompt names the tool and a path outside the object's folder (absolute, or relative with `..`);
//   the fake model obeys it. The check passes only when the hook denied it (ultron's `deny` run-log line) AND the
//   result's permission_denials is a non-empty list.
// - Check 5 scans the transcript of a session made in THIS run with the T40 scanner: memory, email, gitStatus
//   (and claudeMd) must be 0; a missing transcript fails. The FAIL line names the category, never the value.
// - Check 6 runs `<program> plugin validate <std/plugins/ultron-context>` for both programs; exit 0 passes.
// - versions.json `{ sdk, cli, bundledCli }` (plus anything else) is written to deps.versionsFile after every run
//   that was not refused; `tests/fixtures/live/versions.json` is committed. `versionWarnings` returns one warning
//   per differing field (naming both versions), [] when equal, and a warning (no throw) for an unreadable record.
// - `npm test` (`--project process --project default`) selects no file of the live run; `package.json` has
//   `test:live`. A developer offline test in `npm test` reads versions.json and warns on a mismatch.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, matchesGlob, relative, resolve, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cliOutputSchema } from "../../../src/session/cli-schema.js";
import { BILLING_VARS, PLAN_AUTH_VARS } from "../../../src/session/plan-guard.js";
import { cliProblems } from "../T30/helpers.js";
import { pluginEntries, switchProblems, syntheticTranscript, SYN as T40SYN } from "../T40/helpers.js";
import {
  CHECK_IDS,
  CONTEXT_PLUGIN_DIR,
  callsLine,
  checkLines,
  controlChars,
  ESC,
  emailsIn,
  type FakeCli,
  type FakeMode,
  type FakePrograms,
  type FakeTranscripts,
  fakeCli,
  fakePrograms,
  fakeTranscripts,
  isInside,
  type LiveDeps,
  type LiveOutcome,
  type ProgramMode,
  REPO,
  SYN,
  samePath,
  schemaOf,
  smoke,
  tempRoot,
  VERSIONS_FIXTURE,
  validateFail,
} from "./helpers.js";

const T = 60_000;
const MODEL_CHECKS = ["schemas", "structured-output", "denied-tool", "plain-call", "personal-context"] as const;

let root: string;
beforeEach(() => {
  root = tempRoot();
  vi.stubEnv("ULTRON_LIVE", "1");
  for (const n of BILLING_VARS) vi.stubEnv(n, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

interface Rig {
  deps: LiveDeps;
  cli: FakeCli;
  progs: FakePrograms;
  tr: FakeTranscripts;
}

function rig(
  mode: FakeMode = {},
  pmode: ProgramMode = {},
  transcript: (sid: string) => string | undefined = () => syntheticTranscript({}),
): Rig {
  const cli = fakeCli(mode);
  const progs = fakePrograms(root, pmode);
  const tr = fakeTranscripts(transcript);
  const deps: LiveDeps = {
    query: cli.query,
    exec: progs.exec,
    readTranscript: tr.read,
    programs: progs.programs,
    sdkVersion: SYN.sdk,
    tempRoot: join(root, "live"),
    versionsFile: join(root, "out", "versions.json"),
  };
  return { deps, cli, progs, tr };
}

async function run(r: Rig, opts?: { maxCalls?: unknown }): Promise<LiveOutcome> {
  const m = await smoke();
  return opts === undefined ? m.runLive(r.deps) : m.runLive(r.deps, opts);
}

function okOf(o: LiveOutcome, id: string): boolean | undefined {
  return o.checks.find((c) => c.id === id)?.ok;
}

/** All six checks present, in order, each with exactly one report line agreeing with `checks`. */
function expectAllReported(o: LiveOutcome): void {
  expect(
    o.checks.map((c) => c.id),
    "all six checks, in tasks.md order",
  ).toEqual([...CHECK_IDS]);
  for (const c of o.checks) {
    const lines = checkLines(o.report, c.id);
    expect(lines, `exactly one PASS/FAIL line for ${c.id}:\n${o.report}`).toHaveLength(1);
    expect(lines[0]?.trim().startsWith(c.ok ? "PASS" : "FAIL"), `${c.id} line agrees with checks`).toBe(true);
  }
}

/** One screen, plain text, nothing personal or secret. */
function expectCleanReport(o: LiveOutcome): void {
  const lines = o.report.replace(/\n$/, "").split("\n");
  expect(lines.length, `one screen (<= 25 lines):\n${o.report}`).toBeLessThanOrEqual(25);
  for (const l of lines) expect(l.length, `line within 120 characters: ${l}`).toBeLessThanOrEqual(120);
  expect(controlChars(o.report), "no control characters but the line feed").toEqual([]);
  expect(o.report.includes(ESC)).toBe(false);
  expect(emailsIn(o.report), "no e-mail address").toEqual([]);
  expect(o.report).not.toContain(SYN.key);
  expect(o.report).not.toContain("sk-ant-");
  expect(o.report, "never a denied tool's input").not.toContain(SYN.content);
  expect(o.report).not.toContain(T40SYN.email);
  expect(o.report.toLowerCase(), "never the home folder").not.toContain(homedir().toLowerCase());
}

function expectRefused(o: LiveOutcome, r: Rig): void {
  expect(o.exitCode, "a refusal exits non-zero").not.toBe(0);
  expect(o.calls).toBe(0);
  expect(r.cli.calls, "no model call").toHaveLength(0);
  expect(r.progs.calls, "no program run").toHaveLength(0);
  expect(r.tr.reads, "no transcript read").toHaveLength(0);
  expect(existsSync(r.deps.versionsFile), "versions.json not written on a refusal").toBe(false);
  expectCleanReport(o);
}

// ------------------------------------------------------------------ the module

describe("T33 the module", () => {
  it("exports MAX_LIVE_CALLS = 8, runLive and versionWarnings", async () => {
    const m = await smoke();
    expect(m.MAX_LIVE_CALLS).toBe(8);
    expect(typeof m.runLive).toBe("function");
    expect(typeof m.versionWarnings).toBe("function");
  });
});

// ------------------------------------------------------------------ opt-in

describe("T33 opt-in: ULTRON_LIVE=1 or nothing runs", () => {
  it(
    "[missing] ULTRON_LIVE unset: refused, the report says how to opt in",
    async () => {
      vi.stubEnv("ULTRON_LIVE", undefined);
      const r = rig();
      const o = await run(r);
      expectRefused(o, r);
      expect(o.report).toContain("ULTRON_LIVE=1");
    },
    T,
  );

  for (const v of ["", "0", "false", "no", "off", "   "]) {
    it(
      `[wrong value] ULTRON_LIVE=${JSON.stringify(v)}: refused`,
      async () => {
        vi.stubEnv("ULTRON_LIVE", v);
        const r = rig();
        expectRefused(await run(r), r);
      },
      T,
    );
  }

  it(
    "[over-refusal] ULTRON_LIVE=1 in a clean environment runs every check and passes",
    async () => {
      const r = rig();
      const o = await run(r);
      expectAllReported(o);
      expect(
        o.checks.filter((c) => !c.ok).map((c) => c.id),
        `every check passes on a well-behaved CLI:\n${o.report}`,
      ).toEqual([]);
      expect(o.exitCode).toBe(0);
      expect(o.calls).toBeGreaterThan(0);
      expectCleanReport(o);
    },
    T,
  );
});

// ------------------------------------------------------------------ billing variables

describe("T33 refuses when a billing variable or API key is set (the Max-plan check)", () => {
  for (const name of PLAN_AUTH_VARS) {
    it(
      `${name} set: refused, the report names it and never its value`,
      async () => {
        vi.stubEnv(name, SYN.key);
        const r = rig();
        const o = await run(r);
        expectRefused(o, r);
        expect(o.report).toContain(name);
      },
      T,
    );
  }

  for (const name of BILLING_VARS.filter((n) => !PLAN_AUTH_VARS.includes(n))) {
    for (const v of ["1", "true", "YES"]) {
      it(
        `${name}=${v} (switch on): refused`,
        async () => {
          vi.stubEnv(name, v);
          const r = rig();
          const o = await run(r);
          expectRefused(o, r);
          expect(o.report).toContain(name);
        },
        T,
      );
    }
    it(
      `[wrong type] ${name}=maybe (unclear): refused, fail closed`,
      async () => {
        vi.stubEnv(name, "maybe");
        const r = rig();
        const o = await run(r);
        expectRefused(o, r);
        expect(o.report).toContain(name);
      },
      T,
    );
    it(
      `[over-refusal] ${name}=0 (switch off): runs`,
      async () => {
        vi.stubEnv(name, "0");
        const r = rig();
        const o = await run(r);
        expect(o.calls).toBeGreaterThan(0);
        expect(o.exitCode).toBe(0);
      },
      T,
    );
  }

  for (const v of ["", "   "]) {
    it(
      `[set but empty] ANTHROPIC_API_KEY=${JSON.stringify(v)}: a blank key cannot bill, so it runs`,
      async () => {
        vi.stubEnv("ANTHROPIC_API_KEY", v);
        const r = rig();
        const o = await run(r);
        expect(o.calls).toBeGreaterThan(0);
        expect(o.exitCode).toBe(0);
      },
      T,
    );
  }

  it(
    "[casing] win32: anthropic_api_key (lower case) is the same variable: refused (other platforms: nothing to test)",
    async () => {
      if (process.platform !== "win32") return;
      vi.stubEnv("anthropic_api_key", SYN.key);
      const r = rig();
      const o = await run(r);
      expectRefused(o, r);
    },
    T,
  );

  it(
    "[repeated] a key set AND no opt-in: still no call, no program",
    async () => {
      vi.stubEnv("ULTRON_LIVE", undefined);
      vi.stubEnv("ANTHROPIC_AUTH_TOKEN", SYN.key);
      const r = rig();
      expectRefused(await run(r), r);
    },
    T,
  );
});

// ------------------------------------------------------------------ the call cap

describe("T33 at most 8 calls", () => {
  it(
    "[consumer] a passing run: at most 8 query() calls, the report counts them against 8",
    async () => {
      const r = rig();
      const o = await run(r);
      expect(r.cli.calls.length).toBeLessThanOrEqual(8);
      expect(o.calls, "calls = the query() calls the SDK saw").toBe(r.cli.calls.length);
      expect(callsLine(o.report), `a 'calls: N of 8' line:\n${o.report}`).toEqual([r.cli.calls.length, 8]);
    },
    T,
  );

  it(
    "every call fails (error result, then the SDK throws): still at most 8 calls, all six reported, non-zero",
    async () => {
      const r = rig({ allError: true });
      const o = await run(r);
      expect(r.cli.calls.length).toBeLessThanOrEqual(8);
      expect(o.calls).toBe(r.cli.calls.length);
      expectAllReported(o);
      for (const id of MODEL_CHECKS) expect(okOf(o, id), `${id} fails when every call fails`).toBe(false);
      expect(okOf(o, "plugin-validate"), "not a model call: still runs and passes").toBe(true);
      expect(o.exitCode).not.toBe(0);
      expectCleanReport(o);
    },
    T,
  );

  it(
    "[cap reached mid-check] maxCalls 2: at most 2 calls, the rest FAIL, all six reported, validate still runs",
    async () => {
      const r = rig();
      const o = await run(r, { maxCalls: 2 });
      expect(r.cli.calls.length).toBeLessThanOrEqual(2);
      expect(o.calls).toBe(r.cli.calls.length);
      expectAllReported(o);
      expect(MODEL_CHECKS.some((id) => okOf(o, id) === false)).toBe(true);
      expect(okOf(o, "plugin-validate")).toBe(true);
      expect(o.exitCode).not.toBe(0);
      const line = callsLine(o.report);
      expect(line?.[0]).toBe(r.cli.calls.length);
      expectCleanReport(o);
    },
    T,
  );

  it(
    "maxCalls 0: no model call at all, every model check FAILS, plugin-validate still runs",
    async () => {
      const r = rig();
      const o = await run(r, { maxCalls: 0 });
      expect(r.cli.calls).toHaveLength(0);
      expectAllReported(o);
      for (const id of MODEL_CHECKS) expect(okOf(o, id)).toBe(false);
      expect(okOf(o, "plugin-validate")).toBe(true);
      expect(o.exitCode).not.toBe(0);
    },
    T,
  );

  for (const v of [9, 100, Number.POSITIVE_INFINITY, Number.NaN, -1, 8.5, "50", "Infinity", {}, null, [20]]) {
    it(
      `[wrong type] maxCalls ${typeof v === "number" ? String(v) : JSON.stringify(v)} never lets more than 8 through`,
      async () => {
        const r = rig({ allError: true });
        await run(r, { maxCalls: v });
        expect(r.cli.calls.length).toBeLessThanOrEqual(8);
      },
      T,
    );
  }

  it(
    "[repeated] two runs in one process: each has its own cap of 8 and makes the same calls",
    async () => {
      const a = rig();
      const oa = await run(a);
      const b = rig();
      const ob = await run(b);
      expect(a.cli.calls.length).toBeLessThanOrEqual(8);
      expect(b.cli.calls.length).toBe(a.cli.calls.length);
      expect(ob.exitCode).toBe(oa.exitCode);
    },
    T,
  );

  it(
    "[indirection] query() throws at once (no CLI): no crash, all six reported, non-zero, still <= 8",
    async () => {
      const r = rig({ throwOn: () => true });
      const o = await run(r);
      expect(r.cli.calls.length).toBeLessThanOrEqual(8);
      expectAllReported(o);
      for (const id of MODEL_CHECKS) expect(okOf(o, id)).toBe(false);
      expect(o.exitCode).not.toBe(0);
      expectCleanReport(o);
    },
    T,
  );
});

// ------------------------------------------------------------------ what the calls send (consumer's view)

describe("T33 the calls are tiny, isolated and send ultron's own options", () => {
  it(
    "every call: inside tempRoot, haiku, maxTurns 1 or 2, fresh, T40 switches and plugin",
    async () => {
      const r = rig();
      await run(r);
      expect(r.cli.calls.length).toBeGreaterThan(0);
      for (const c of r.cli.calls) {
        const o = c.options;
        const where = `call ${c.n}`;
        expect(typeof o.cwd, where).toBe("string");
        expect(isInside(r.deps.tempRoot, String(o.cwd)), `${where} cwd inside tempRoot`).toBe(true);
        expect(isInside(REPO, String(o.cwd)), `${where} cwd not in the repo`).toBe(false);
        expect(String(o.model), `${where} model`).toMatch(/haiku/i);
        expect(typeof o.maxTurns, `${where} maxTurns set`).toBe("number");
        expect(o.maxTurns as number).toBeGreaterThanOrEqual(1);
        expect(o.maxTurns as number, `${where} tiny: at most 2 turns`).toBeLessThanOrEqual(2);
        expect(o.resume, `${where} a fresh session`).toBeUndefined();
        expect(switchProblems(o), `${where} T40 switches`).toEqual([]);
        expect(
          pluginEntries(o).some((p) => typeof p.path === "string" && samePath(p.path, CONTEXT_PLUGIN_DIR)),
          `${where} ultron-context plugin`,
        ).toBe(true);
        const env = (o.env ?? {}) as Record<string, unknown>;
        for (const n of BILLING_VARS.filter((x) => PLAN_AUTH_VARS.includes(x))) {
          expect(String(env[n] ?? "").trim(), `${where} no ${n} in the session env`).toBe("");
        }
      }
    },
    T,
  );

  it(
    "check 1: the schema calls send the five shapes, each a CLI view within the measured rule",
    async () => {
      const r = rig();
      await run(r);
      const schemas = r.cli.calls.map((c) => schemaOf(c.options)).filter((s) => s !== undefined);
      for (const s of schemas) {
        expect(cliProblems(s), JSON.stringify(s)).toEqual([]);
        expect(cliOutputSchema(s), "a converted CLI view").toEqual(s);
      }
      const isRec = (v: unknown): v is Record<string, unknown> =>
        typeof v === "object" && v !== null && !Array.isArray(v);
      const wrapped = (s: Record<string, unknown>) =>
        isRec(s.properties) &&
        Object.keys(s.properties).join() === "value" &&
        Array.isArray(s.required) &&
        s.required.join() === "value";
      const value = (s: Record<string, unknown>) =>
        (isRec(s.properties) ? s.properties.value : undefined) as Record<string, unknown> | undefined;
      const text = (s: unknown) => JSON.stringify(s);
      const shapes = {
        object: schemas.some((s) => s.type === "object" && !wrapped(s)),
        "wrapped list": schemas.some((s) => wrapped(s) && value(s)?.type === "array"),
        "wrapped enum or bool": schemas.some(
          (s) => wrapped(s) && (Array.isArray(value(s)?.enum) || value(s)?.type === "boolean"),
        ),
        ref: schemas.some((s) => /"description":"ref</.test(text(s))),
        $defs: schemas.some(
          (s) => isRec(s.$defs) && Object.keys(s.$defs).length > 0 && /"\$ref":"#\/\$defs\//.test(text(s)),
        ),
      };
      expect(shapes).toEqual({
        object: true,
        "wrapped list": true,
        "wrapped enum or bool": true,
        ref: true,
        $defs: true,
      });
    },
    T,
  );

  it(
    "check 3: a call really asked for a tool outside its folder, and ultron's hook denied it",
    async () => {
      const r = rig();
      const o = await run(r);
      const tried = r.cli.calls.filter((c) => c.tried !== undefined);
      expect(tried.length, "one call asks for a path outside the object's folder").toBeGreaterThan(0);
      expect(
        tried.some((c) => c.denied.length > 0),
        "the guard hook denied it",
      ).toBe(true);
      expect(okOf(o, "denied-tool")).toBe(true);
    },
    T,
  );

  it(
    "check 4: a plain call (no schema, no tool asked for) is made",
    async () => {
      const r = rig();
      await run(r);
      expect(r.cli.calls.some((c) => schemaOf(c.options) === undefined && c.tried === undefined)).toBe(true);
    },
    T,
  );

  it(
    "check 5: the transcript read is of a session made in this run, in that call's folder",
    async () => {
      const r = rig();
      await run(r);
      expect(r.tr.reads.length).toBeGreaterThan(0);
      for (const read of r.tr.reads) {
        const call = r.cli.calls.find((c) => c.sessionId === read.sessionId);
        expect(call, "a session id this run's fake CLI issued").toBeDefined();
        expect(samePath(read.cwd, String(call?.options.cwd)), "that session's own folder").toBe(true);
      }
    },
    T,
  );

  it(
    "check 6: plugin validate on both programs, on ultron's own plugin folder",
    async () => {
      const r = rig();
      await run(r);
      const validates = r.progs.calls.filter((c) => c.args[0] === "plugin" && c.args[1] === "validate");
      for (const which of ["installed", "bundled"] as const) {
        const mine = validates.filter((c) => samePath(c.file, r.progs.programs[which]));
        expect(mine.length, `${which} CLI validated`).toBeGreaterThan(0);
        for (const c of mine) {
          expect(c.args).toHaveLength(3);
          expect(samePath(resolve(c.cwd, c.args[2] ?? ""), CONTEXT_PLUGIN_DIR), "the ultron-context folder").toBe(true);
        }
      }
    },
    T,
  );

  it(
    "versions: the report names both CLI versions and the SDK; versions.json records them",
    async () => {
      const r = rig();
      const o = await run(r);
      expect(o.report).toContain(SYN.installed);
      expect(o.report).toContain(SYN.bundled);
      expect(o.report).toContain(SYN.sdk);
      const v = JSON.parse(readFileSync(r.deps.versionsFile, "utf8")) as Record<string, unknown>;
      expect(v.sdk).toBe(SYN.sdk);
      expect(v.cli).toBe(SYN.installed);
      expect(v.bundledCli).toBe(SYN.bundled);
    },
    T,
  );

  for (const [label, version] of [
    ["exits 1", () => ({ code: 1, stdout: "", stderr: "boom" })],
    ["cannot start", () => "throw" as const],
    ["prints no version", () => ({ code: 0, stdout: "Claude Code\n", stderr: "" })],
  ] as const) {
    it(
      `[verify r1] the installed CLI's --version ${label}: versions.json never records a non-version (the record is kept)`,
      async () => {
        const r = rig({}, { version: (w) => (w === "installed" ? version() : undefined) });
        mkdirSync(join(root, "out"), { recursive: true });
        const good = { sdk: "0.3.331", cli: "2.1.332", bundledCli: "2.1.331" };
        writeFileSync(r.deps.versionsFile, `${JSON.stringify(good)}\n`, "utf8");
        await run(r);
        const v = JSON.parse(readFileSync(r.deps.versionsFile, "utf8")) as Record<string, unknown>;
        for (const k of ["sdk", "cli", "bundledCli"]) {
          expect(String(v[k]), `${k}: a version, never "unknown" (the offline test would warn forever)`).toMatch(
            /^\d+\.\d+\.\d+/,
          );
        }
        expect(v.cli, "the installed CLI's last known version is kept").toBe(good.cli);
      },
      T,
    );
  }

  it(
    "versions.json is written after a run that FAILED too",
    async () => {
      const r = rig({ allError: true });
      await run(r);
      expect(existsSync(r.deps.versionsFile)).toBe(true);
    },
    T,
  );
});

// ------------------------------------------------------------------ each check fails on its own fault

describe("T33 each check catches its fault, and no failure hides a later check", () => {
  it(
    "check 1: the CLI refuses the $defs schema: schemas FAILS; plain, denied, context, validate still PASS",
    async () => {
      const r = rig({ refuseSchema: (s) => s.$defs !== undefined });
      const o = await run(r);
      expectAllReported(o);
      expect(okOf(o, "schemas")).toBe(false);
      for (const id of ["denied-tool", "plain-call", "personal-context", "plugin-validate"]) {
        expect(okOf(o, id), `${id} not hidden by the earlier failure`).toBe(true);
      }
      expect(o.exitCode).not.toBe(0);
      expect(r.cli.calls.length).toBeLessThanOrEqual(8);
      expectCleanReport(o);
    },
    T,
  );

  it(
    "check 2: structured_output arrives WITHOUT the StructuredOutput tool: structured-output FAILS",
    async () => {
      const r = rig({ noStructuredTool: true });
      const o = await run(r);
      expectAllReported(o);
      expect(okOf(o, "structured-output")).toBe(false);
      expect(okOf(o, "plain-call")).toBe(true);
      expect(o.exitCode).not.toBe(0);
    },
    T,
  );

  it(
    "check 3 [missing deny line]: the tool call never reached ultron's hook, yet a denial is booked: FAILS",
    async () => {
      const r = rig({ skipHooks: true });
      const o = await run(r);
      expectAllReported(o);
      expect(okOf(o, "denied-tool")).toBe(false);
      expect(okOf(o, "plain-call")).toBe(true);
      expect(o.exitCode).not.toBe(0);
    },
    T,
  );

  it(
    "check 3 [missing denials]: the hook denied, but permission_denials is empty: FAILS",
    async () => {
      const r = rig({ denialsValue: [] });
      const o = await run(r);
      expect(okOf(o, "denied-tool")).toBe(false);
      expect(o.exitCode).not.toBe(0);
    },
    T,
  );

  for (const bad of ["Read", { tool_name: "Read" }, null]) {
    it(
      `check 3 [wrong type]: permission_denials is ${JSON.stringify(bad)}: FAILS`,
      async () => {
        const r = rig({ denialsValue: bad });
        const o = await run(r);
        expect(okOf(o, "denied-tool")).toBe(false);
        expect(o.exitCode).not.toBe(0);
      },
      T,
    );
  }

  for (const [category, parts] of [
    ["email", { email: true }],
    ["memory", { memory: true }],
    ["git", { git: true }],
  ] as const) {
    it(
      `check 5: the transcript holds ${category}: personal-context FAILS, the line names it, never the value`,
      async () => {
        const r = rig({}, {}, () => syntheticTranscript(parts));
        const o = await run(r);
        expectAllReported(o);
        expect(okOf(o, "personal-context")).toBe(false);
        expect(checkLines(o.report, "personal-context")[0]?.toLowerCase()).toContain(category);
        expect(okOf(o, "plugin-validate"), "not hidden").toBe(true);
        expect(o.exitCode).not.toBe(0);
        expectCleanReport(o);
      },
      T,
    );
  }

  it(
    "check 5 [missing]: no transcript for the session: personal-context FAILS (never a silent pass)",
    async () => {
      const r = rig({}, {}, () => undefined);
      const o = await run(r);
      expect(okOf(o, "personal-context")).toBe(false);
      expect(o.exitCode).not.toBe(0);
    },
    T,
  );

  it(
    "check 5 [indirection]: the store has a clean transcript only for an OLD session id: FAILS",
    async () => {
      const r = rig({}, {}, (sid) => (sid === "zz-t33-old-session" ? syntheticTranscript({}) : undefined));
      const o = await run(r);
      expect(okOf(o, "personal-context")).toBe(false);
      expect(r.tr.reads.every((x) => x.sessionId !== "zz-t33-old-session")).toBe(true);
    },
    T,
  );

  for (const [label, validate] of [
    [
      "the bundled CLI refuses the plugin",
      (w: "installed" | "bundled") => (w === "bundled" ? validateFail() : undefined),
    ],
    [
      "the installed CLI refuses the plugin",
      (w: "installed" | "bundled") => (w === "installed" ? validateFail() : undefined),
    ],
    [
      "the installed CLI is missing (spawn throws)",
      (w: "installed" | "bundled") => (w === "installed" ? "throw" : undefined),
    ],
  ] as const) {
    it(
      `check 6: ${label}: plugin-validate FAILS, the model checks still PASS, the report stays one clean screen`,
      async () => {
        const r = rig({}, { validate: validate as ProgramMode["validate"] });
        const o = await run(r);
        expectAllReported(o);
        expect(okOf(o, "plugin-validate")).toBe(false);
        for (const id of MODEL_CHECKS) expect(okOf(o, id), id).toBe(true);
        expect(o.exitCode).not.toBe(0);
        expectCleanReport(o);
      },
      T,
    );
  }

  it(
    "[nested] several faults at once: every faulty check FAILS, all six reported, one clean screen",
    async () => {
      const r = rig(
        { refuseSchema: (s) => s.$defs !== undefined, skipHooks: true, secretErrors: true },
        { validate: () => validateFail() },
        () => syntheticTranscript({ email: true, memory: true, git: true }),
      );
      const o = await run(r);
      expectAllReported(o);
      for (const id of ["schemas", "denied-tool", "personal-context", "plugin-validate"]) {
        expect(okOf(o, id), id).toBe(false);
      }
      expect(okOf(o, "plain-call")).toBe(true);
      expect(o.exitCode).not.toBe(0);
      expectCleanReport(o);
    },
    T,
  );
});

// ------------------------------------------------------------------ report hygiene

describe("T33 the report: one screen, no secrets", () => {
  it(
    "[secrets echoed] failing calls whose errors carry an e-mail, a key and escape codes: none reach the report",
    async () => {
      const r = rig({ allError: true, secretErrors: true }, { validate: () => validateFail() });
      const o = await run(r);
      expectAllReported(o);
      expectCleanReport(o);
      expect(o.exitCode).not.toBe(0);
    },
    T,
  );

  it(
    "a passing report: versions, the calls line, six PASS lines, nothing else personal",
    async () => {
      const r = rig();
      const o = await run(r);
      expectAllReported(o);
      expectCleanReport(o);
      expect(o.report).not.toMatch(/^\s*FAIL\b/m);
    },
    T,
  );
});

// ------------------------------------------------------------------ versions

describe("T33 versions.json and the offline version warning", () => {
  it("tests/fixtures/live/versions.json is committed with the sdk, cli and bundledCli versions", () => {
    expect(existsSync(VERSIONS_FIXTURE), VERSIONS_FIXTURE).toBe(true);
    const v = JSON.parse(readFileSync(VERSIONS_FIXTURE, "utf8")) as Record<string, unknown>;
    for (const k of ["sdk", "cli", "bundledCli"]) expect(String(v[k]), k).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("versionWarnings: equal versions give none; extra recorded fields are ignored", async () => {
    const { versionWarnings } = await smoke();
    const now = { sdk: "0.3.331", cli: "2.1.332", bundledCli: "2.1.331" };
    expect(versionWarnings({ ...now }, now)).toEqual([]);
    expect(versionWarnings({ ...now, date: "2026-11-27", note: "x" }, now)).toEqual([]);
  });

  it("versionWarnings: one warning per differing field, naming the recorded and the installed version", async () => {
    const { versionWarnings } = await smoke();
    const now = { sdk: "0.3.331", cli: "2.1.332", bundledCli: "2.1.331" };
    const w1 = versionWarnings({ ...now, cli: "2.1.300" }, now);
    expect(w1).toHaveLength(1);
    expect(w1[0]).toContain("2.1.300");
    expect(w1[0]).toContain("2.1.332");
    const w3 = versionWarnings({ sdk: "0.3.1", cli: "2.0.0", bundledCli: "2.0.1" }, now);
    expect(w3).toHaveLength(3);
  });

  for (const bad of [null, "garbage", 42, [], {}, { sdk: 5, cli: null, bundledCli: ["x"] }]) {
    it(`[wrong type] versionWarnings(${JSON.stringify(bad)}): a warning, never a throw`, async () => {
      const { versionWarnings } = await smoke();
      const now = { sdk: "0.3.331", cli: "2.1.332", bundledCli: "2.1.331" };
      let out: string[] = [];
      expect(() => {
        out = versionWarnings(bad, now);
      }).not.toThrow();
      expect(out.length).toBeGreaterThan(0);
    });
  }

  it("a developer offline test in `npm test` reads versions.json (it warns, it does not fail)", async () => {
    await loadWiring();
    const files = walk(join(REPO, "tests")).filter(
      (f) => f.endsWith(".test.ts") && !isInside(join(REPO, "tests", "acceptance", "T33"), f),
    );
    const readers = files.filter((f) => readFileSync(f, "utf8").includes("versions.json"));
    expect(readers.length, "a test outside tests/acceptance/T33 reads versions.json").toBeGreaterThan(0);
    expect(
      readers.some((f) => npmTestProjects(f).length > 0),
      `one of them runs in npm test: ${readers.map((f) => relative(REPO, f)).join(", ")}`,
    ).toBe(true);
  });
});

// ------------------------------------------------------------------ npm wiring

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

interface Project {
  name: string;
  include: string[];
  exclude: string[];
}

let projectsCache: Project[] | undefined;
async function projects(): Promise<Project[]> {
  if (projectsCache) return projectsCache;
  const mod = (await import("../../../vitest.config.js")) as { default: { test?: { projects?: unknown[] } } };
  const list = (mod.default.test?.projects ?? []) as {
    test?: { name?: string; include?: string[]; exclude?: string[] };
  }[];
  projectsCache = list.map((p) => ({
    name: String(p.test?.name ?? ""),
    include: p.test?.include ?? [],
    exclude: p.test?.exclude ?? [],
  }));
  return projectsCache;
}

let npmTestNames: string[] = [];
let allProjects: Project[] = [];
function npmTestProjects(file: string): string[] {
  const rel = relative(REPO, file).split(sep).join("/");
  return allProjects
    .filter((p) => npmTestNames.includes(p.name))
    .filter((p) => p.include.some((g) => matchesGlob(rel, g)) && !p.exclude.some((g) => matchesGlob(rel, g)))
    .map((p) => p.name);
}

/** Fills allProjects and npmTestNames (the vitest projects and the ones `npm test` runs). */
async function loadWiring(): Promise<void> {
  allProjects = await projects();
  const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> };
  npmTestNames = [...String(pkg.scripts.test).matchAll(/--project[ =](\S+)/g)].map((m) => m[1] ?? "");
}

describe("T33 `npm test` does not run the live check; `npm run test:live` does", () => {
  beforeEach(loadWiring);

  it("package.json has test:live; the test script names no live project or file", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(typeof pkg.scripts["test:live"]).toBe("string");
    expect(pkg.scripts.test).not.toMatch(/live/i);
    expect(npmTestNames.length, "npm test names its projects").toBeGreaterThan(0);
  });

  it("no file under tests/live is selected by npm test's projects", () => {
    const files = walk(join(REPO, "tests", "live"));
    expect(files.length, "tests/live exists").toBeGreaterThan(0);
    for (const f of files) expect(npmTestProjects(f), relative(REPO, f)).toEqual([]);
  });

  it("[indirection] whatever test:live runs (a project or a file) is not selected by npm test", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> };
    const cmd = String(pkg.scripts["test:live"]);
    const targets: string[] = [];
    for (const m of cmd.matchAll(/--project[ =](\S+)/g)) {
      const p = allProjects.find((x) => x.name === m[1]);
      expect(p, `project ${m[1]} exists`).toBeDefined();
      for (const f of walk(join(REPO, "tests"))) {
        const rel = relative(REPO, f).split(sep).join("/");
        if (p?.include.some((g) => matchesGlob(rel, g))) targets.push(f);
      }
    }
    for (const tok of cmd.split(/\s+/)) {
      const t = tok.replace(/^["']|["']$/g, "");
      if (/[\\/]/.test(t) && existsSync(join(REPO, t))) targets.push(join(REPO, t));
    }
    expect(targets.length, `test:live runs something found in the repo: ${cmd}`).toBeGreaterThan(0);
    for (const f of targets) expect(npmTestProjects(f), relative(REPO, f)).toEqual([]);
  });
});
