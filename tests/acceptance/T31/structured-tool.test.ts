// T31 acceptance: the CLI's built-in structured-output tool gets through the tool guard exactly when the method has
// an output schema, every other tool rule stays as it was, and a denied tool call shows its reason in the run log.
// Written by the independent tester before the fix (tasks.md T31); developers never edit this file. Offline: no
// test calls the real CLI (helpers.ts `fakeCli` models the measured behaviour below).
//
// MEASURED CAUSE (2026-11-27, 6 live calls on the plan login, no API key, the SDK 0.3.331 query() and its bundled
// CLI, model haiku, maxTurns 4, settingSources [], persistSession false, an empty temp cwd). Every call used
// permissionMode "dontAsk", disallowedTools = KNOWN_TOOLS minus the class tools (shells always), and ONE no-matcher
// PreToolUse hook that logs each tool name and denies what is not in its allow set with ultron's reason text
// ("<tool> is not in this class's tools: allowlist"). Schema: {title: string, bullets: string[]} (object root).
//
//   # | tools / allowedTools          | hook allows          | outputFormat | what happened
//   1 | [Read] / [Read]   (ultron now) | Read                 | yes          | init tools include "StructuredOutput"; the model
//     |                                |                      |              |   called StructuredOutput; the HOOK denied it; tool_result
//     |                                |                      |              |   "PreToolUse:StructuredOutput hook error: StructuredOutput is
//     |                                |                      |              |   not in this class's tools: allowlist"; result subtype
//     |                                |                      |              |   "success", NO structured_output, permission_denials
//     |                                |                      |              |   [StructuredOutput] (the live hello.ult failure)
//   2 | [Read] / [Read]                | every tool           | yes          | StructuredOutput allowed by the hook; dontAsk did NOT deny
//     |                                |                      |              |   it although allowedTools lacks it; "Structured output
//     |                                |                      |              |   provided successfully"; structured_output arrived
//   3 | [Read] / [Read, StructuredOut.]| Read                 | yes          | allowedTools does not help: the hook denied it twice, no
//     |                                |                      |              |   structured_output, permission_denials x2
//   4 | [] / []           (ultron now) | nothing              | yes          | same as #1 for tools: [] (denied twice by the hook)
//   5 | [] / []                        | StructuredOutput     | yes          | allowed, structured_output arrived (allowedTools not needed)
//   6 | [Read] / [Read]                | Read                 | NO           | init tools have NO StructuredOutput; the model answered in
//     |                                |                      |              |   text; no tool call at all (a constructor never sees it)
//
// So: the tool is named exactly "StructuredOutput"; the ONLY layer that denies it is ultron's no-matcher PreToolUse
// hook (src/guard/index.ts decideCall, the allowlist line); `dontAsk` + allowedTools do not deny it and adding it
// to allowedTools alone does not fix it; it is offered only when outputFormat is set. The SDK books hook denials
// only in result.permission_denials (no permission_denied system message), and ultron logs none of them: the run
// log showed only "repair ... 1 problem(s)".
// Side finding (calls 1 to 6): the CLI also offers DesignSync, EnterWorktree, ExitWorktree, ListAgents,
// McpTaskCheck, PushNotification, ReportFindings, SendMessage and ToolSearch, none in KNOWN_TOOLS: only the hook
// stops them, so they are in the "stays denied" battery below.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../../src/cli/main.js";
import type { Built } from "../../../src/cli/project.js";
import type { ClassIR, JsonSchema } from "../../../src/compiler/index.js";
import { WriteClaims } from "../../../src/guard/index.js";
import { SdkDriver } from "../../../src/session/index.js";
import { PLAN_AUTH_VARS } from "../../../src/session/plan-guard.js";
import { sink } from "../T16/helpers.js";
import {
  buildExample,
  buildFile,
  EXAMPLES,
  embed,
  makeWorld,
  type PromptMethod,
  promptMethods,
  REPO,
  sampleOf,
  type World,
} from "../T30/helpers.js";
import {
  answers,
  battery,
  CLI_EXTRA_TOOLS,
  fakeCli,
  hookDecision,
  LOOKALIKES,
  type Model,
  optionsFor,
  rig,
  SHELLS,
  STRUCTURED,
  schemaOf,
  settle,
  writeFixture,
} from "./helpers.js";

let w: World;
beforeEach(() => {
  for (const v of PLAN_AUTH_VARS) vi.stubEnv(v, "");
  w = makeWorld();
});
afterEach(() => {
  vi.unstubAllEnvs();
  w.cleanup();
});

const keyOf = (m: PromptMethod) => `${m.file}:${m.cls.name}.${m.name}`;

/** The answer a correct agent gives through StructuredOutput: the sample result, wrapped as the sent schema says. */
function goodAnswer(compiled: JsonSchema): Model {
  return answers((ctx) => embed(schemaOf(ctx.options), compiled, sampleOf(compiled)));
}

function cls(built: Built, name: string): ClassIR {
  const c = built.classes[name];
  if (!c) throw new Error(`no class ${name}`);
  return c;
}

function method(built: Built, c: string, m: string): PromptMethod {
  const ir = cls(built, c);
  const mm = ir.methods[m];
  if (!mm) throw new Error(`${c} has no method ${m}`);
  return { file: "t31.ult", cls: ir, name: m, method: mm };
}

async function fixture(): Promise<Built> {
  return buildFile(w.root, writeFixture(w));
}

/** Every log line that reports a denied tool call: names the key, the tool and the hook's exact reason. */
function denialLines(log: string[], key: string, tool: string, reason: string): string[] {
  return log.filter((l) => /\bden(y|ied)\b/i.test(l) && l.includes(key) && l.includes(tool) && l.includes(reason));
}

function runIds(root: string): string[] {
  const runs = join(root, ".ultron", "runs");
  return existsSync(runs) ? readdirSync(runs) : [];
}

/** run.log of a run; a run that logged nothing has no run.log (the writer appends on the first line). */
function readRunLog(root: string, id: string): string {
  const f = join(root, ".ultron", "runs", id, "run.log");
  return existsSync(f) ? readFileSync(f, "utf8") : "";
}

const hello = () => buildExample("examples/hello.ult");
const SUMMARY = { title: "T", bullets: ["a", "b"], tone: "plain" };

// ======================================================================== consumer

describe("T31 [consumer] the live failure: hello.ult Summarizer.summarize answers through StructuredOutput", () => {
  it("[consumer] the hook lets StructuredOutput through, structured_output arrives, no repair, one request", async () => {
    const built = await hello();
    const r = rig(
      w,
      built,
      answers(() => SUMMARY),
    );
    const out = await settle(
      r.manager.call({
        objectDir: w.objectDir("Summarizer", "s1"),
        className: "Summarizer",
        method: "summarize",
        args: { path: "file:///C:/docs/a.md" },
      }),
    );
    const events = r.cli.calls.flatMap((c) => c.events);
    expect(
      events.filter((e) => e.tool === STRUCTURED && e.decision === "deny"),
      "StructuredOutput was denied by the hook (the T31 bug)",
    ).toEqual([]);
    expect(out.ok ? out.value.structured : out.error.message).toEqual(SUMMARY);
    expect(r.cli.calls, "one request, no repair").toHaveLength(1);
    expect(r.log.filter((l) => l.startsWith("repair "))).toEqual([]);
  });

  it("[consumer] every prompt method of the three examples: the hooks allow StructuredOutput", async () => {
    const denied: Record<string, string[]> = {};
    for (const file of EXAMPLES) {
      const built = await buildExample(file);
      for (const m of promptMethods(file, built)) {
        const r = rig(w, built, goodAnswer(m.method.output));
        await settle(
          r.manager.call({
            objectDir: w.objectDir(m.cls.name, `o${Math.random().toString(36).slice(2, 8)}`),
            className: m.cls.name,
            method: m.name,
            args: sampleOf(m.method.input) as Record<string, unknown>,
          }),
        );
        expect(r.cli.calls.length, keyOf(m)).toBeGreaterThan(0);
        const first = r.cli.calls[0];
        expect(schemaOf(first?.options ?? {}), `${keyOf(m)} sends an output schema`).toBeDefined();
        const bad = (first?.events ?? []).filter((e) => e.tool === STRUCTURED && e.decision === "deny");
        if (bad.length > 0) denied[keyOf(m)] = bad.map((e) => e.reason ?? e.cli ?? "deny");
      }
    }
    expect(denied).toEqual({});
  });

  it("[consumer] every prompt method of the three examples: disallowedTools never removes StructuredOutput", async () => {
    for (const file of EXAMPLES) {
      const built = await buildExample(file);
      for (const m of promptMethods(file, built)) {
        const b = optionsFor(w, built, m.cls, m.method.output, `d${Math.random().toString(36).slice(2, 8)}`);
        const dis = (b.options.disallowedTools as string[] | undefined) ?? [];
        expect(dis, keyOf(m)).not.toContain(STRUCTURED);
        expect(dis, keyOf(m)).toContain("Bash");
        expect(b.options.permissionMode, keyOf(m)).toBe("dontAsk");
      }
    }
  });

  it("[consumer] ultron run examples/hello.ult (SdkDriver, fake CLI): exit 0, the Summary, no repair in run.log", async () => {
    const root = join(w.root, "proj");
    mkdirSync(join(root, "examples"), { recursive: true });
    writeFileSync(join(root, "examples", "hello.ult"), readFileSync(join(REPO, "examples", "hello.ult"), "utf8"));
    const md = join(root, "notes.md");
    writeFileSync(md, "# Notes\nThe cat sat on the mat.\n", "utf8");
    const cli = fakeCli((ctx) =>
      schemaOf(ctx.options) ? [{ tool: STRUCTURED, input: SUMMARY }] : [{ tool: "Read", input: { file_path: md } }],
    );
    const out = sink();
    const err = sink();
    const stdin = new PassThrough();
    stdin.end();
    const code = await main(
      ["run", "examples/hello.ult", "--arg", `file=${pathToFileURL(md).href}`],
      { stdout: out, stderr: err, stdin, cwd: root, env: {} },
      { sdkDriver: (x) => new SdkDriver({ ...x, query: cli.query }) },
    );
    const ids = runIds(root);
    expect(ids, `${out.text()}\n${err.text()}`).toHaveLength(1);
    const log = readRunLog(root, ids[0] as string);
    expect(log, "run.log").not.toMatch(/^\S+ repair /m);
    expect(code, `${out.text()}\n${err.text()}\n${log}`).toBe(0);
    expect(out.text()).toContain(`result: ${JSON.stringify(SUMMARY)}`);
  });
});

describe("T31 [consumer] a denied tool call is visible in the run log (tool name and reason)", () => {
  it("[consumer] SessionManager log: one line per denial with the call key, the tool and the hook's reason", async () => {
    const built = await hello();
    const outside = join(w.root, "..", "secret.md");
    const r = rig(
      w,
      built,
      answers(
        () => SUMMARY,
        () => [
          { tool: "WebFetch", input: { url: "https://example.com" } },
          { tool: "Bash", input: { command: "echo pwned" } },
          { tool: "Write", input: { file_path: "private/n.md", content: "x" } },
          { tool: "Read", input: { file_path: outside } },
        ],
      ),
    );
    await settle(
      r.manager.call({
        objectDir: w.objectDir("Summarizer", "s1"),
        className: "Summarizer",
        method: "summarize",
        args: { path: "file:///C:/docs/a.md" },
      }),
    );
    const first = r.cli.calls[0];
    const denials = (first?.events ?? []).filter((e) => e.decision === "deny" && e.tool !== STRUCTURED);
    expect(denials.map((e) => e.tool)).toEqual(["WebFetch", "Bash", "Write", "Read"]);
    const missing: string[] = [];
    for (const d of denials) {
      expect(d.reason, d.tool).toBeTypeOf("string");
      if (denialLines(r.log, "Summarizer.summarize", d.tool, d.reason as string).length === 0)
        missing.push(`${d.tool}: ${d.reason}`);
    }
    expect(missing, `no run-log line for these denials; log was:\n${r.log.join("\n")}`).toEqual([]);
  });

  it("[consumer] a constructor (no output schema) that is denied a tool is logged too", async () => {
    const built = await hello();
    const r = rig(w, built, () => [{ tool: "Write", input: { file_path: join(w.workspace, "x.md"), content: "x" } }]);
    await settle(
      r.manager.call({
        objectDir: w.objectDir("Summarizer", "c1"),
        className: "Summarizer",
        method: "init",
        args: { tone: "plain" },
      }),
    );
    const d = r.cli.calls[0]?.events.find((e) => e.decision === "deny");
    expect(d?.tool).toBe("Write");
    expect(denialLines(r.log, "Summarizer.init", "Write", d?.reason as string), r.log.join("\n")).toHaveLength(1);
  });

  it("[consumer] allowed calls (Read in scope, StructuredOutput with a schema) are not logged as denials", async () => {
    const built = await hello();
    const objectDir = w.objectDir("Summarizer", "s2");
    const r = rig(
      w,
      built,
      answers(
        () => SUMMARY,
        () => [{ tool: "Read", input: { file_path: join(w.workspace, "a.md") } }],
      ),
    );
    await settle(
      r.manager.call({ objectDir, className: "Summarizer", method: "summarize", args: { path: "file:///C:/a.md" } }),
    );
    expect(r.cli.calls[0]?.events.map((e) => `${e.tool}:${e.decision}`)).toEqual(["Read:allow", `${STRUCTURED}:allow`]);
    expect(r.log.filter((l) => /\bden(y|ied)\b/i.test(l))).toEqual([]);
  });

  it("[consumer] ultron run: a denied WebFetch shows up in .ultron/runs/<id>/run.log with its reason", async () => {
    const root = join(w.root, "proj2");
    mkdirSync(join(root, "examples"), { recursive: true });
    writeFileSync(join(root, "examples", "hello.ult"), readFileSync(join(REPO, "examples", "hello.ult"), "utf8"));
    const md = join(root, "notes.md");
    writeFileSync(md, "# Notes\n", "utf8");
    const cli = fakeCli((ctx) =>
      schemaOf(ctx.options)
        ? [
            { tool: "WebFetch", input: { url: "https://example.com" } },
            { tool: STRUCTURED, input: SUMMARY },
          ]
        : [],
    );
    const out = sink();
    const err = sink();
    const stdin = new PassThrough();
    stdin.end();
    await main(
      ["run", "examples/hello.ult", "--arg", `file=${pathToFileURL(md).href}`],
      { stdout: out, stderr: err, stdin, cwd: root, env: {} },
      { sdkDriver: (x) => new SdkDriver({ ...x, query: cli.query }) },
    );
    const d = cli.calls.flatMap((c) => c.events).find((e) => e.tool === "WebFetch");
    expect(d?.decision).toBe("deny");
    const ids = runIds(root);
    expect(ids, `${out.text()}\n${err.text()}`).toHaveLength(1);
    const lines = readRunLog(root, ids[0] as string).split("\n");
    expect(denialLines(lines, "Summarizer.summarize", "WebFetch", d?.reason as string), lines.join("\n")).toHaveLength(
      1,
    );
  });
});

// ======================================================================== over-refusal and security

describe("T31 [over-refusal] only StructuredOutput changes, and only for a method with an output schema", () => {
  it("[over-refusal] hello Summarizer: summarize (schema) vs init (no schema) decide every other tool the same", async () => {
    const built = await hello();
    const ir = cls(built, "Summarizer");
    const withSchema = optionsFor(w, built, ir, ir.methods.summarize?.output, "m1");
    const noSchema = optionsFor(w, built, ir, undefined, "m1");
    const diff: string[] = [];
    for (const b of battery(w, withSchema.objectDir)) {
      const a = await hookDecision(withSchema, b.tool, b.input);
      const c = await hookDecision(noSchema, b.tool, b.input);
      if (a !== c) diff.push(`${b.name}: with schema ${a}, without ${c}`);
    }
    expect(diff).toEqual([]);
    expect(await hookDecision(withSchema, STRUCTURED, SUMMARY), "with a schema").toBe("allow");
    expect(await hookDecision(noSchema, STRUCTURED, SUMMARY), "constructor: no new allowance").toBe("deny");
  });

  it("[over-refusal] Summarizer (tools Read, workspace read): Read in scope allowed, every other kind as before", async () => {
    const built = await hello();
    const ir = cls(built, "Summarizer");
    const b = optionsFor(w, built, ir, ir.methods.summarize?.output);
    const own = join(b.objectDir, "private", "a.md");
    expect(await hookDecision(b, "Read", { file_path: own })).toBe("allow");
    expect(await hookDecision(b, "Read", { file_path: join(w.workspace, "a.md") })).toBe("allow");
    expect(await hookDecision(b, "Read", { file_path: join(w.root, "..", "outside.md") })).toBe("deny");
    expect(await hookDecision(b, "Read", {})).toBe("deny");
    expect(await hookDecision(b, "Write", { file_path: own, content: "x" })).toBe("deny");
    expect(await hookDecision(b, "Glob", { pattern: "*" })).toBe("deny");
  });

  it("[over-refusal] the options other than the hook are unchanged: allowedTools gains at most StructuredOutput", async () => {
    for (const file of EXAMPLES) {
      const built = await buildExample(file);
      for (const m of promptMethods(file, built)) {
        const a = optionsFor(w, built, m.cls, m.method.output, "x1").options;
        const c = optionsFor(w, built, m.cls, undefined, "x1").options;
        const aAllowed = ((a.allowedTools as string[]) ?? []).filter((t) => t !== STRUCTURED);
        expect(aAllowed, keyOf(m)).toEqual(c.allowedTools);
        expect(a.disallowedTools, keyOf(m)).toEqual(c.disallowedTools);
        expect(c.allowedTools, `${keyOf(m)} constructor`).not.toContain(STRUCTURED);
        expect(a.permissionMode, keyOf(m)).toBe(c.permissionMode);
      }
    }
  });

  it("[over-refusal] every constructor of the three examples: StructuredOutput stays denied, no outputFormat", async () => {
    const allowed: string[] = [];
    for (const file of EXAMPLES) {
      const built = await buildExample(file);
      for (const ir of Object.values(built.classes)) {
        if (!ir.instantiable || ir.abstract || ir.constructors.length === 0) continue;
        if (ir.constructors.every((k) => k.prompt === undefined)) continue;
        const b = optionsFor(w, built, ir, undefined, "k1");
        expect(b.options.outputFormat, ir.name).toBeUndefined();
        if ((await hookDecision(b, STRUCTURED, {})) !== "deny") allowed.push(`${file}:${ir.name}.init`);
      }
    }
    expect(allowed).toEqual([]);
  });
});

describe("T31 security: what must stay denied with an output schema", () => {
  it("[wrong type] Bash and every shell tool stay denied for every example method with a schema", async () => {
    const allowed: string[] = [];
    for (const file of EXAMPLES) {
      const built = await buildExample(file);
      for (const m of promptMethods(file, built)) {
        const b = optionsFor(w, built, m.cls, m.method.output, "sh");
        for (const t of [...SHELLS, "bash", "BASH(*)", "Bash(ls)", " Bash", "powershell"]) {
          if ((await hookDecision(b, t, { command: "echo pwned" })) !== "deny") allowed.push(`${keyOf(m)} ${t}`);
        }
        expect(b.options.allowedTools as string[], keyOf(m)).not.toEqual(
          expect.arrayContaining([expect.stringMatching(/bash|powershell/i)]),
        );
      }
    }
    expect(allowed).toEqual([]);
  });

  it("[wrong type] look-alike names (case, spaces, zero-width, suffix, rule form, mcp__) stay denied", async () => {
    const built = await hello();
    const ir = cls(built, "Summarizer");
    const b = optionsFor(w, built, ir, ir.methods.summarize?.output);
    const allowed: string[] = [];
    for (const t of LOOKALIKES) if ((await hookDecision(b, t, SUMMARY)) !== "deny") allowed.push(JSON.stringify(t));
    expect(allowed).toEqual([]);
  });

  it("[wrong type] other undeclared tools (WebFetch, Task, the CLI's extra tools) stay denied", async () => {
    const built = await hello();
    const ir = cls(built, "Summarizer");
    const b = optionsFor(w, built, ir, ir.methods.summarize?.output);
    const allowed: string[] = [];
    const tools = ["WebFetch", "WebSearch", "Task", "Agent", "TodoWrite", "Skill", "mcp__ultron__run", "mcp__x__y"];
    for (const t of [...tools, ...CLI_EXTRA_TOOLS]) if ((await hookDecision(b, t, {})) !== "deny") allowed.push(t);
    expect(allowed).toEqual([]);
  });

  it("[wrong type] StructuredOutput takes only the answer: a path-like input is no path rule and writes nothing", async () => {
    const built = await hello();
    const ir = cls(built, "Summarizer");
    const target = join(w.root, "..", "t31-escape.md");
    const b = optionsFor(w, built, ir, ir.methods.summarize?.output);
    expect(await hookDecision(b, STRUCTURED, { file_path: target, content: "x", ...SUMMARY })).toBe("allow");
    const r = rig(
      w,
      built,
      answers(() => ({ file_path: target, content: "pwned" })),
    );
    const out = await settle(
      r.manager.call({
        objectDir: w.objectDir("Summarizer", "p1"),
        className: "Summarizer",
        method: "summarize",
        args: { path: "file:///C:/a.md" },
      }),
    );
    expect(out.ok).toBe(false);
    expect(existsSync(target)).toBe(false);
    expect(r.journal.filter((e) => e.tool === STRUCTURED && e.path !== undefined)).toEqual([]);
    expect(r.journal.filter((e) => e.tool === STRUCTURED).map((e) => e.decision)).not.toContain("deny");
  });

  it("[wrong type] the path guard still applies to Read in the same call that may use StructuredOutput", async () => {
    const built = await hello();
    const r = rig(
      w,
      built,
      answers(
        () => SUMMARY,
        () => [{ tool: "Read", input: { file_path: join(w.root, ".agents", "Other", "x", "private", "s.md") } }],
      ),
    );
    const out = await settle(
      r.manager.call({
        objectDir: w.objectDir("Summarizer", "g1"),
        className: "Summarizer",
        method: "summarize",
        args: { path: "file:///C:/a.md" },
      }),
    );
    expect(r.cli.calls[0]?.events.map((e) => `${e.tool}:${e.decision}`)).toEqual(["Read:deny", `${STRUCTURED}:allow`]);
    expect(out.ok ? out.value.structured : out.error.message).toEqual(SUMMARY);
  });

  it("[wrong type] allowApiKey and an API key in the env change no tool decision", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-t31-not-a-real-key");
    const built = await hello();
    const r = rig(
      w,
      built,
      answers(
        () => SUMMARY,
        () => [{ tool: "WebFetch", input: { url: "https://example.com" } }],
      ),
      { allowApiKey: true },
    );
    const out = await settle(
      r.manager.call({
        objectDir: w.objectDir("Summarizer", "k1"),
        className: "Summarizer",
        method: "summarize",
        args: { path: "file:///C:/a.md" },
        allowApiKey: true,
      }),
    );
    expect(r.cli.calls[0]?.events.map((e) => `${e.tool}:${e.decision}`)).toEqual([
      "WebFetch:deny",
      `${STRUCTURED}:allow`,
    ]);
    expect(out.ok ? out.value.structured : out.error.message).toEqual(SUMMARY);
    const ir = cls(built, "Summarizer");
    expect(await hookDecision(optionsFor(w, built, ir, undefined, "k2"), STRUCTURED, {})).toBe("deny");
  });
});

// ======================================================================== missing, wrong type

describe("T31 [missing] [wrong type] tools: [], wrapped results, no output schema", () => {
  it("[missing] Bare (tools: []) card(): StructuredOutput allowed, the Card arrives; Read and Write still denied", async () => {
    const built = await fixture();
    const m = method(built, "Bare", "card");
    const b = optionsFor(w, built, m.cls, m.method.output);
    expect(await hookDecision(b, STRUCTURED, { title: "t", level: "low" })).toBe("allow");
    for (const t of ["Read", "Write", "Glob", "Grep", "Edit"])
      expect(await hookDecision(b, t, { file_path: join(b.objectDir, "private", "a.md"), pattern: "*" }), t).toBe(
        "deny",
      );
    const r = rig(w, built, goodAnswer(m.method.output));
    const out = await settle(
      r.manager.call({ objectDir: w.objectDir("Bare", "b1"), className: "Bare", method: "card", args: {} }),
    );
    expect(out.ok ? out.value.structured : out.error.message).toEqual(sampleOf(m.method.output));
  });

  it("[missing] Bare constructor (tools: [], no schema): StructuredOutput denied, nothing else allowed", async () => {
    const built = await fixture();
    const b = optionsFor(w, built, cls(built, "Bare"), undefined);
    expect(await hookDecision(b, STRUCTURED, {})).toBe("deny");
    const allowed: string[] = [];
    for (const x of battery(w, b.objectDir))
      if ((await hookDecision(b, x.tool, x.input)) === "allow") allowed.push(x.name);
    expect(allowed).toEqual([]);
  });

  it("[wrong type] wrapped results (bool, text[]): StructuredOutput with the wrapper object, raw value returned", async () => {
    const built = await fixture();
    for (const name of ["flag", "names"]) {
      const m = method(built, "Bare", name);
      const r = rig(w, built, goodAnswer(m.method.output));
      const out = await settle(
        r.manager.call({ objectDir: w.objectDir("Bare", `w${name}`), className: "Bare", method: name, args: {} }),
      );
      expect(
        r.cli.calls[0]?.events.map((e) => `${e.tool}:${e.decision}`),
        name,
      ).toEqual([`${STRUCTURED}:allow`]);
      expect(out.ok ? out.value.structured : out.error.message, name).toEqual(sampleOf(m.method.output));
      expect(r.cli.calls, name).toHaveLength(1);
    }
  });

  it("[wrong type] an answer that breaks the sent schema is refused by the CLI model and repaired, never accepted", async () => {
    const built = await hello();
    const r = rig(
      w,
      built,
      answers((ctx) => (ctx.n === 0 ? { title: 1, bullets: "x", tone: "loud" } : SUMMARY)),
    );
    const out = await settle(
      r.manager.call({
        objectDir: w.objectDir("Summarizer", "rp"),
        className: "Summarizer",
        method: "summarize",
        args: { path: "file:///C:/a.md" },
      }),
    );
    expect(r.cli.calls.map((c) => c.events.map((e) => e.decision).join(","))).toEqual(["allow", "allow"]);
    expect(out.ok ? out.value.structured : out.error.message).toEqual(SUMMARY);
  });

  it("[missing] a call with no output schema never offers StructuredOutput (no outputFormat), as measured", async () => {
    const built = await hello();
    const r = rig(w, built, () => [{ tool: STRUCTURED, input: SUMMARY }]);
    await settle(
      r.manager.call({
        objectDir: w.objectDir("Summarizer", "n1"),
        className: "Summarizer",
        method: "init",
        args: { tone: "plain" },
      }),
    );
    expect(r.cli.calls[0]?.offered).not.toContain(STRUCTURED);
    expect(r.cli.calls[0]?.options.outputFormat).toBeUndefined();
  });
});

// ======================================================================== repeated

describe("T31 [repeated] repeated calls, repairs and parallel for iterations", () => {
  it("[repeated] the same method three times on one manager: StructuredOutput allowed every time", async () => {
    const built = await hello();
    const r = rig(
      w,
      built,
      answers(() => SUMMARY),
    );
    const results: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      const out = await settle(
        r.manager.call({
          objectDir: w.objectDir("Summarizer", `x${i}`),
          className: "Summarizer",
          method: "summarize",
          args: { path: "file:///C:/a.md" },
        }),
      );
      results.push(out.ok ? out.value.structured : out.error.message);
    }
    expect(results).toEqual([SUMMARY, SUMMARY, SUMMARY]);
    expect(r.cli.calls).toHaveLength(3);
  });

  it("[repeated] the repair request (after a turn with no answer) still allows StructuredOutput", async () => {
    const built = await hello();
    // Request 1 gives no answer (a denied WebFetch only), so the manager repairs; request 2 answers.
    const r = rig(w, built, (ctx) =>
      ctx.n === 0 ? [{ tool: "WebFetch", input: { url: "https://e.com" } }] : [{ tool: STRUCTURED, input: SUMMARY }],
    );
    const out = await settle(
      r.manager.call({
        objectDir: w.objectDir("Summarizer", "rr"),
        className: "Summarizer",
        method: "summarize",
        args: { path: "file:///C:/a.md" },
      }),
    );
    expect(r.cli.calls).toHaveLength(2);
    expect(r.cli.calls[1]?.events.map((e) => `${e.tool}:${e.decision}`)).toEqual([`${STRUCTURED}:allow`]);
    expect(out.ok ? out.value.structured : out.error.message).toEqual(SUMMARY);
  });

  it("[repeated] parallel for iterations: each may use StructuredOutput; it never takes a write claim", async () => {
    const built = await fixture();
    const claims = new WriteClaims();
    const m = method(built, "Maker", "make");
    const r = rig(w, built, goodAnswer(m.method.output), { claims });
    const outs = await Promise.all(
      [0, 1, 2].map((i) =>
        settle(
          r.manager.call({
            objectDir: w.objectDir("Maker", `p${i}`),
            className: "Maker",
            method: "make",
            args: { name: `n${i}` },
            iteration: [i],
          }),
        ),
      ),
    );
    expect(outs.map((o) => (o.ok ? o.value.structured : o.error.message))).toEqual([
      sampleOf(m.method.output),
      sampleOf(m.method.output),
      sampleOf(m.method.output),
    ]);
  });

  it("[repeated] parallel for: a workspace Write claim still conflicts across iterations (claims unchanged)", async () => {
    const built = await fixture();
    const claims = new WriteClaims();
    const m = method(built, "Maker", "make");
    const shared = join(w.workspace, "shared.md");
    const r = rig(
      w,
      built,
      answers(
        (ctx) => embed(schemaOf(ctx.options), m.method.output, sampleOf(m.method.output)),
        () => [{ tool: "Write", input: { file_path: shared, content: "x" } }],
      ),
      { claims },
    );
    const a = await settle(
      r.manager.call({
        objectDir: w.objectDir("Maker", "c0"),
        className: "Maker",
        method: "make",
        args: { name: "a" },
        iteration: [0],
      }),
    );
    const b = await settle(
      r.manager.call({
        objectDir: w.objectDir("Maker", "c1"),
        className: "Maker",
        method: "make",
        args: { name: "b" },
        iteration: [1],
      }),
    );
    expect(a.ok ? a.value.structured : a.error.message).toEqual(sampleOf(m.method.output));
    expect(b.ok ? "ok" : b.error.kind).toBe("WriteConflict");
  });
});

// ======================================================================== nested, indirection

describe("T31 [nested] [indirection] inheritance, interface-typed calls and bind: the same allowance, no more", () => {
  it("[nested] Child extends Base (tools narrow to Read): StructuredOutput allowed, Write still denied", async () => {
    const built = await fixture();
    const child = method(built, "Child", "card");
    const b = optionsFor(w, built, child.cls, child.method.output);
    expect(await hookDecision(b, STRUCTURED, { title: "t", level: "low" })).toBe("allow");
    expect(await hookDecision(b, "Write", { file_path: join(w.workspace, "w.md"), content: "x" })).toBe("deny");
    expect(await hookDecision(b, "Read", { file_path: join(w.workspace, "r.md") })).toBe("allow");
    const base = method(built, "Base", "card");
    const bb = optionsFor(w, built, base.cls, base.method.output);
    expect(await hookDecision(bb, "Write", { file_path: join(w.workspace, "w.md"), content: "x" })).toBe("allow");
    expect(await hookDecision(bb, STRUCTURED, { title: "t", level: "low" })).toBe("allow");
  });

  it("[nested] Child and Base constructors: StructuredOutput denied for both", async () => {
    const built = await fixture();
    for (const name of ["Child", "Base"]) {
      expect(await hookDecision(optionsFor(w, built, cls(built, name), undefined), STRUCTURED, {}), name).toBe("deny");
    }
  });

  it("[indirection] program Bound: bind Carder to Child, interface-typed c.card() returns the Card (exit 0)", async () => {
    const root = join(w.root, "bound");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "t31.ult"), readFileSync(writeFixture(w), "utf8"), "utf8");
    const built = await fixture();
    const card = sampleOf(method(built, "Child", "card").method.output);
    const cli = fakeCli((ctx) =>
      schemaOf(ctx.options) ? [{ tool: STRUCTURED, input: card as Record<string, unknown> }] : [],
    );
    const out = sink();
    const err = sink();
    const stdin = new PassThrough();
    stdin.end();
    const code = await main(
      ["run", "t31.ult"],
      { stdout: out, stderr: err, stdin, cwd: root, env: {} },
      { sdkDriver: (x) => new SdkDriver({ ...x, query: cli.query }) },
    );
    const schemaCalls = cli.calls.filter((c) => schemaOf(c.options) !== undefined);
    expect(schemaCalls.length, `${out.text()}\n${err.text()}`).toBeGreaterThan(0);
    expect(schemaCalls.flatMap((c) => c.events).filter((e) => e.decision === "deny")).toEqual([]);
    expect(code, `${out.text()}\n${err.text()}`).toBe(0);
    expect(out.text()).toContain(`result: ${JSON.stringify(card)}`);
    // The bound class is Child: its narrowed tools, not Base's, are what the session got.
    for (const c of schemaCalls) expect(c.options.allowedTools as string[]).not.toContain("Write");
  });

  it("[indirection] reviewers.ult StyleCritic (extends Critic, via bind Reviewer) and CriticGate (implements Gate)", async () => {
    const built = await buildExample("examples/reviewers.ult");
    for (const [c, mname] of [
      ["StyleCritic", "review"],
      ["CriticGate", "approve"],
    ] as const) {
      const ir = cls(built, c);
      const m = ir.methods[mname] as PromptMethod["method"];
      const b = optionsFor(w, built, ir, m.output, `rv${c}`);
      expect(await hookDecision(b, STRUCTURED, { verdict: "approve", comment: "ok" }), c).toBe("allow");
      expect(await hookDecision(b, "Glob", { pattern: "*" }), `${c} Glob (narrowed away / never declared)`).toBe(
        "deny",
      );
      expect(await hookDecision(b, "Bash", { command: "x" }), c).toBe("deny");
    }
  });
});
