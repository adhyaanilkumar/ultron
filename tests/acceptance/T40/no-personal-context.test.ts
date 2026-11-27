// T40 acceptance: agent sessions carry no personal context. Whatever the SDK's claude_code preset and the CLI add
// on their own (the auto-memory index and notes, the account e-mail, the git status) must not reach an agent; the
// agent still gets its working directory, today's date and ultron's dated facts block. Written by the independent
// tester before the fix (tasks.md T40); developers never edit this folder. Offline: no test calls the real CLI.
// Every personal value in this folder is SYNTHETIC (ZZ-T40-* markers, example.invalid addresses).
//
// MEASURED SOURCES (2026-11-27, 7 live calls, plan login, no API key, SDK 0.3.331 query() and its bundled CLI
// 2.1.331, model haiku, maxTurns 3, ultron's own buildOptions from dist (preset claude_code + append,
// settingSources [], dontAsk, the guard hooks, outputFormat for `ping() -> bool`). The cwd was the object folder
// inside a fresh temp git repo: one commit whose message held ZZ-T40-GIT-MARKER, one uncommitted file, a CLAUDE.md
// holding a marker, and synthetic auto-memory (MEMORY.md + a note) planted in the CLI's per-project memory folder
// for BOTH the repo root key and the object folder key, each with its own marker. After each call the session
// transcript the CLI wrote (its projects folder) was scanned by category; counts only, nothing printed.
// Categories: (1) auto-memory  (2) account e-mail / account details  (3) git status block  (4) working directory
// and platform  (5) CLAUDE.md  (6) other ~/.claude content (skills list, MCP instructions).
//
//   # | switch tried (one at a time)                          | (1) | (2) | (3) | (4) | (5) | (6) | facts | answer
//   1 | none (ultron today)                                   |  3  |  3  |  3  | yes |  0  |  0  |  yes  | ok
//   2 | env CLAUDE_CODE_DISABLE_AUTO_MEMORY=1                 |  0  |  3  |  3  | yes |  0  |  0  |  yes  | ok
//   3 | env CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1            |  3  |  3  |  0  | yes |  0  |  0  |  yes  | ok
//   4 | systemPrompt = the append text as a plain string      |  3  |  3  |  0  | yes |  0  |  0  |  yes  | ok
//   5 | settings {autoMemoryEnabled:false,                    |  0  |  3  |  0  | yes |  0  |  0  |  yes  | ok
//     |           includeGitInstructions:false}               |     |     |     |     |     |     |       |
//   6 | preset + excludeDynamicSections: true                 |  3  |  3  |  3  | yes |  0  |  0  |  yes  | ok
//   7 | env (both, =1) + settings (both false) + plugins:     |  0  |  0  |  0  | yes |  0  |  0  |  yes  | ok
//     |   one local plugin whose prompt.context hook drops    |     |     |     |     |     |     |       |
//     |   the `userEmail` block                               |     |     |     |     |     |     |       |
// Counts are occurrences in the transcript (session_context attachment, instructions attachment, the request
// copy). "answer ok" = result success, structured_output present, no permission denial (T30/T31 still hold).
// Findings:
// - (1) The memory that leaked was the one keyed by the REPO ROOT (the object folder's git root), not the object
//   folder: in ultron's own runs the objects live under the owner's checkout, so the owner's memory came in. It
//   arrives as an `instructions` attachment holding a file of type "AutoMem" (the MEMORY.md index).
// - (2) The e-mail comes from the plan login's account record (session_context `userEmail`, the sentence "The
//   user's email address is ..."). No env var, setting or SDK option removes it; only the CLI's own
//   prompt.context plugin hook can drop the block (call 7). An organization id is also stored in the transcript
//   (credential_org, session-owner entries) but was NOT in the request copy sent to the model.
// - (3) Git status: CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS or settings.includeGitInstructions:false (the CLI reads
//   the env var first and the setting only when the env var is unset). A plain-string systemPrompt also drops it
//   but loses Claude Code's whole tool-use guidance; excludeDynamicSections only MOVES the sections into the first
//   user message (nothing removed). CLAUDE_CODE_DISABLE_AUTO_MEMORY with a FALSY value ("0", "false") FORCES
//   memory on over any setting, so the child must get "1" whatever the parent environment holds.
// - (4) stays in every variant (environment attachment: working directory, platform, shell, OS), as wanted.
//   (5) and (6) never appeared (settingSources [] already holds). Today's date and the facts block stayed in all.
// - Not usable: CLAUDE_CODE_SIMPLE / --bare (never reads the OAuth plan login), CLAUDE_CONFIG_DIR (moves the
//   login), ANTHROPIC_UNIX_SOCKET (also hides the e-mail, but reroutes the API), CLAUDE_CODE_SESSION_ORIGIN.
// RECOMMENDED (smallest set that removes (1), (2), (3), keeps (4), the facts block and the answer): options.env =
// the parent environment with CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 and CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1 written
// last (they win over inherited values, whatever their case on win32), plus options.plugins = [one local plugin,
// shipped with ultron, whose prompt.context hook removes the `userEmail` block]. The settings pair is optional
// belt and braces; it must never say true. Note for the parked Max-plan work (decision 59 on the T21 branch): if
// the child environment is ever an allow list again, both switch names must be on it.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../../src/cli/main.js";
import type { Built } from "../../../src/cli/project.js";
import type { ClassIR } from "../../../src/compiler/index.js";
import { cliOutputSchema } from "../../../src/session/cli-schema.js";
import { SdkDriver, SessionManager } from "../../../src/session/index.js";
import { allowedToolsOf, appendPrompt, disallowedToolsOf } from "../../../src/session/options.js";
import { PLAN_AUTH_VARS } from "../../../src/session/plan-guard.js";
import { buildExample, buildFile, EXAMPLES, makeWorld, promptMethods, type World } from "../T30/helpers.js";
import { hookDecision } from "../T31/helpers.js";
import {
  type ContextInput,
  capture,
  FACTS,
  FORBIDDEN_ADDED_ENV,
  isDir,
  isInside,
  isOn,
  type LoadedPlugin,
  loadPlugin,
  optionsOf,
  PERSONAL,
  personalFound,
  pluginEntries,
  REPO,
  runContextHooks,
  SWITCH_NAMES,
  SYN,
  scanTranscript,
  sink,
  switchProblems,
  syntheticBlocks,
  syntheticTranscript,
  writeFixture,
} from "./helpers.js";

const OOP = readdirSync(join(REPO, "examples", "oop"))
  .filter((f) => f.endsWith(".ult") && !f.endsWith("-refused.ult"))
  .map((f) => `examples/oop/${f}`);
const FILES = [...EXAMPLES, ...OOP];

let w: World;
beforeEach(() => {
  w = makeWorld();
});
afterEach(() => {
  vi.unstubAllEnvs();
  w.cleanup();
});

/** Every session a file can open: each prompt method (with its output schema) and each class's constructor. */
function sessionsOf(
  file: string,
  built: Built,
): { label: string; ir: ClassIR; output: ClassIR["methods"][string]["output"] | undefined }[] {
  const out: { label: string; ir: ClassIR; output: ClassIR["methods"][string]["output"] | undefined }[] = [];
  for (const m of promptMethods(file, built))
    out.push({ label: `${file} ${m.cls.name}.${m.name}`, ir: m.cls, output: m.method.output });
  for (const cls of Object.values(built.classes)) {
    if (!cls.instantiable || cls.abstract) continue;
    out.push({ label: `${file} ${cls.name} constructor`, ir: cls, output: undefined });
  }
  return out;
}

async function buildAny(file: string): Promise<Built> {
  return (EXAMPLES as readonly string[]).includes(file)
    ? buildExample(file as (typeof EXAMPLES)[number])
    : buildFile(REPO, join(REPO, file));
}

/** The plugins `options` name, loaded; throws (test red) when a named plugin cannot be loaded. */
async function pluginsOf(options: Record<string, unknown>): Promise<LoadedPlugin[]> {
  const out: LoadedPlugin[] = [];
  for (const e of pluginEntries(options)) out.push(await loadPlugin(String(e.path)));
  return out;
}

const EMAIL_FILTER_MISSING =
  "options.plugins names no local plugin with a prompt.context hook, so the account e-mail block (session_context userEmail) reaches the model";

/** What the model would be sent for the synthetic blocks, through the plugins `options` names. */
async function filtered(options: Record<string, unknown>, input: ContextInput = { blocks: syntheticBlocks() }) {
  const plugins = await pluginsOf(options);
  const hooks = plugins.reduce((n, p) => n + p.contextHooks.length, 0);
  return { plugins, hooks, result: await runContextHooks(plugins, input) };
}

// ------------------------------------------------------------------ [consumer]

describe("T40 [consumer] every session of the examples and the OOP samples switches the measured sources off", () => {
  for (const file of FILES) {
    it(`[consumer] ${file}: every method and constructor gets the env switches; facts block and class prompt still appended`, async () => {
      const built = await buildAny(file);
      const sessions = sessionsOf(file, built);
      expect(sessions.length, `${file} opens sessions`).toBeGreaterThan(0);
      const problems: string[] = [];
      for (const s of sessions) {
        const o = optionsOf(w, built, s.ir, s.output, { id: `o${problems.length}` });
        const sp = o.systemPrompt as { type?: string; append?: string };
        expect(sp.append, `${s.label}: append`).toBe(appendPrompt(s.ir, FACTS));
        expect(sp.append, `${s.label}: facts block`).toContain(`- Today's date: ${FACTS.date}`);
        for (const p of switchProblems(o)) problems.push(`${s.label}: ${p}`);
      }
      expect(problems, "the measured sources are still on").toEqual([]);
    });
  }

  it("[consumer] every session names the same e-mail filter plugin, which drops the userEmail block and keeps the date", async () => {
    const seen = new Set<string>();
    for (const file of FILES) {
      const built = await buildAny(file);
      for (const s of sessionsOf(file, built)) {
        const o = optionsOf(w, built, s.ir, s.output, { id: `p${seen.size}` });
        const { hooks, result } = await filtered(o);
        expect(hooks, `${s.label}: ${EMAIL_FILTER_MISSING}`).toBeGreaterThan(0);
        expect(
          result.blocks.map((b) => b.name),
          `${s.label}: blocks sent`,
        ).not.toContain("userEmail");
        expect(JSON.stringify(result.blocks), `${s.label}: the e-mail text`).not.toContain(SYN.email);
        expect(result.blocks.find((b) => b.name === "currentDate")?.text, `${s.label}: date kept`).toBe(SYN.date);
        seen.add(JSON.stringify(pluginEntries(o)));
      }
    }
    expect(seen.size, "one plugin list for every class, method and constructor").toBe(1);
  });

  it("[consumer] the e-mail filter plugin is ultron's own (an absolute folder inside the ultron package, never ~/.claude)", async () => {
    const built = await buildExample("examples/hello.ult");
    const ir = built.classes.Summarizer as ClassIR;
    const o = optionsOf(w, built, ir, ir.methods.summarize?.output);
    const entries = pluginEntries(o);
    expect(entries.length, EMAIL_FILTER_MISSING).toBeGreaterThan(0);
    for (const e of entries) {
      expect(e.type, "plugin type").toBe("local");
      const p = String(e.path);
      expect(isDir(p), `plugin folder ${p} exists`).toBe(true);
      expect(isInside(REPO, p), `plugin folder ${p} is inside the ultron package`).toBe(true);
      const loaded = await loadPlugin(p);
      expect(
        loaded.events.filter((ev) => ev.startsWith("tool.")),
        "the plugin must not hook tool calls (the guard hooks decide those)",
      ).toEqual([]);
    }
  });

  it("[consumer] SessionManager + SdkDriver: what query() receives for hello.ult carries the switches and the plugin", async () => {
    const built = await buildExample("examples/hello.ult");
    const cap = capture();
    const manager = new SessionManager({
      driver: new SdkDriver({ query: cap.query }),
      classes: built.classes,
      schemas: built.schemas,
      projectRoot: w.root,
      workspaceRoot: w.workspace,
      facts: FACTS,
    });
    const dir = w.objectDir("Summarizer", "s1");
    writeFileSync(join(dir, "object.json"), `${JSON.stringify({ class: "Summarizer", args: { tone: "plain" } })}\n`);
    await manager
      .call({ objectDir: dir, className: "Summarizer", method: "init", args: { tone: "plain" } })
      .catch(() => undefined);
    await manager
      .call({
        objectDir: dir,
        className: "Summarizer",
        method: "summarize",
        args: { path: pathToFileURL(join(w.root, "n.md")).href },
      })
      .catch(() => undefined);
    expect(cap.sent.length, "query() was reached").toBeGreaterThan(0);
    for (const [i, o] of cap.sent.entries()) {
      expect(switchProblems(o), `query() call ${i}`).toEqual([]);
      expect((await filtered(o)).hooks, `query() call ${i}: ${EMAIL_FILTER_MISSING}`).toBeGreaterThan(0);
    }
  });

  it("[consumer] ultron run examples/hello.ult (fake CLI): exit 0 and every query() call is switched off", async () => {
    const root = join(w.root, "proj");
    mkdirSync(join(root, "examples"), { recursive: true });
    writeFileSync(join(root, "examples", "hello.ult"), readFileSync(join(REPO, "examples", "hello.ult"), "utf8"));
    const md = join(root, "notes.md");
    writeFileSync(md, "# Notes\nThe cat sat on the mat.\n", "utf8");
    const cap = capture();
    const out = sink();
    const err = sink();
    const stdin = new PassThrough();
    stdin.end();
    const code = await main(
      ["run", "examples/hello.ult", "--arg", `file=${pathToFileURL(md).href}`],
      // [indirection] the CLI's own env says "memory on": it must not reach the child.
      { stdout: out, stderr: err, stdin, cwd: root, env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" } },
      { sdkDriver: (x) => new SdkDriver({ ...x, query: cap.query }) },
    );
    expect(code, `${out.text()}\n${err.text()}`).toBe(0);
    expect(cap.sent.length).toBeGreaterThan(0);
    for (const [i, o] of cap.sent.entries()) expect(switchProblems(o), `query() call ${i}`).toEqual([]);
  });
});

// ------------------------------------------------------------------ [nested] / [indirection]

describe("T40 [nested] [indirection] inheritance, bind, parallel for, resumed sessions: the same switches everywhere", () => {
  it("[nested] a program with bind + inheritance + a prompted constructor + parallel for + a second call (resume)", async () => {
    const file = writeFixture(w.root);
    const cap = capture();
    const out = sink();
    const err = sink();
    const stdin = new PassThrough();
    stdin.end();
    const code = await main(
      // [indirection] a program argument that looks like a switch changes nothing.
      ["run", file, "--arg", "tag=CLAUDE_CODE_DISABLE_AUTO_MEMORY=0"],
      { stdout: out, stderr: err, stdin, cwd: w.root, env: {} },
      { sdkDriver: (x) => new SdkDriver({ ...x, query: cap.query }) },
    );
    expect(code, `${out.text()}\n${err.text()}`).toBe(0);
    const cwds = new Set(cap.sent.map((o) => String(o.cwd)));
    expect(
      cap.sent.some((o) => typeof o.resume === "string"),
      "some call resumed a session",
    ).toBe(true);
    expect(
      cap.sent.some((o) => o.outputFormat === undefined),
      "some call was a constructor",
    ).toBe(true);
    expect(cwds.size, "the bound Child and three parallel Base objects").toBeGreaterThanOrEqual(4);
    const problems = cap.sent.flatMap((o, i) => switchProblems(o).map((p) => `call ${i} (${String(o.cwd)}): ${p}`));
    expect(problems).toEqual([]);
    const lists = new Set(cap.sent.map((o) => JSON.stringify(pluginEntries(o))));
    expect(lists.size, "one plugin list").toBe(1);
    expect((await filtered(cap.sent[0] as Record<string, unknown>)).hooks, EMAIL_FILTER_MISSING).toBeGreaterThan(0);
  });

  it("[indirection] buildOptions with resume and a parallel for iteration path: switches unchanged", async () => {
    const built = await buildFile(w.root, writeFixture(w.root));
    const child = built.classes.Child as ClassIR;
    const plain = optionsOf(w, built, child, child.methods.card?.output, { id: "c1" });
    const resumed = optionsOf(w, built, child, child.methods.card?.output, {
      id: "c1",
      resume: "sess-1",
      iteration: [2, 0],
    });
    expect(resumed.resume).toBe("sess-1");
    expect(switchProblems(plain), "fresh").toEqual([]);
    expect(switchProblems(resumed), "resumed, inside parallel for").toEqual([]);
    expect(pluginEntries(resumed)).toEqual(pluginEntries(plain));
  });

  it('[indirection] the parent process says \'on\' ("0" / "false"): the child still gets "1" for both switches', async () => {
    vi.stubEnv("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "0");
    vi.stubEnv("CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS", "false");
    const built = await buildExample("examples/hello.ult");
    const ir = built.classes.Summarizer as ClassIR;
    const o = optionsOf(w, built, ir, ir.methods.summarize?.output);
    expect(switchProblems(o)).toEqual([]);
  });
});

// ------------------------------------------------------------------ [wrong type] / [missing]

describe("T40 [wrong type] [missing] odd classes and inputs cannot switch a source back on", () => {
  it("[missing] a class with no model, tools: [] and an empty prompt: switches present, method and constructor", async () => {
    const built = await buildFile(w.root, writeFixture(w.root));
    const bare = built.classes.Bare as ClassIR;
    expect(bare.model, "fixture: no model").toBeUndefined();
    for (const output of [bare.methods.card?.output, bare.methods.flag?.output, undefined]) {
      expect(switchProblems(optionsOf(w, built, bare, output))).toEqual([]);
    }
  });

  it('[wrong type] env values are strings (the child gets exactly "1"), not booleans or numbers', async () => {
    const built = await buildExample("examples/hello.ult");
    const ir = built.classes.Summarizer as ClassIR;
    const env = optionsOf(w, built, ir, undefined).env as Record<string, unknown> | undefined;
    for (const n of SWITCH_NAMES) expect(typeof env?.[n], n).toBe("string");
    expect(
      Object.values(env ?? {}).every((v) => typeof v === "string" || v === undefined),
      "every env value is a string",
    ).toBe(true);
  });

  it("[missing] the e-mail filter: no instructionFiles, no userEmail block, an empty list all pass through unchanged", async () => {
    const built = await buildExample("examples/hello.ult");
    const ir = built.classes.Summarizer as ClassIR;
    const o = optionsOf(w, built, ir, undefined);
    const plain = await filtered(o, { blocks: [{ name: "currentDate", text: SYN.date }] });
    expect(plain.hooks, EMAIL_FILTER_MISSING).toBeGreaterThan(0);
    expect(plain.result.blocks).toEqual([{ name: "currentDate", text: SYN.date }]);
    const empty = await filtered(o, { blocks: [] });
    expect(empty.result.blocks).toEqual([]);
  });

  it("[wrong type] the e-mail filter gets a frozen input (as the engine sends it) and still answers", async () => {
    const built = await buildExample("examples/hello.ult");
    const ir = built.classes.Summarizer as ClassIR;
    const o = optionsOf(w, built, ir, undefined);
    const { hooks, result } = await filtered(o, Object.freeze({ blocks: Object.freeze(syntheticBlocks()) }));
    expect(hooks, EMAIL_FILTER_MISSING).toBeGreaterThan(0);
    expect(result.blocks.map((b) => b.name)).toEqual(["currentDate"]);
  });
});

// ------------------------------------------------------------------ [repeated]

describe("T40 [repeated] the switches are identical on every call of the same object", () => {
  it("[repeated] three calls on one object: env switches, settings and plugins identical", async () => {
    const built = await buildExample("examples/hello.ult");
    const ir = built.classes.Summarizer as ClassIR;
    const runs = [0, 1, 2].map((i) =>
      optionsOf(w, built, ir, i === 1 ? undefined : ir.methods.summarize?.output, {
        id: "same",
        ...(i > 0 ? { resume: "s" } : {}),
      }),
    );
    for (const o of runs) expect(switchProblems(o)).toEqual([]);
    const view = (o: Record<string, unknown>) =>
      JSON.stringify({
        sw: SWITCH_NAMES.map((n) => (o.env as Record<string, unknown> | undefined)?.[n]),
        settings: o.settings,
        plugins: pluginEntries(o),
      });
    expect(new Set(runs.map(view)).size).toBe(1);
  });

  it("[repeated] two userEmail blocks (a re-read) are both dropped", async () => {
    const built = await buildExample("examples/hello.ult");
    const ir = built.classes.Summarizer as ClassIR;
    const o = optionsOf(w, built, ir, undefined);
    const blocks = [...syntheticBlocks(), { name: "userEmail", text: `The user's email address is ${SYN.email}.` }];
    const { hooks, result } = await filtered(o, { blocks });
    expect(hooks, EMAIL_FILTER_MISSING).toBeGreaterThan(0);
    expect(result.blocks.filter((b) => b.name === "userEmail")).toEqual([]);
  });

  it("[repeated] win32: a switch name already in the parent env under another case cannot carry an 'on' value next to ultron's", async () => {
    if (process.platform !== "win32") return;
    vi.stubEnv("claude_code_disable_auto_memory", "0");
    const built = await buildExample("examples/hello.ult");
    const ir = built.classes.Summarizer as ClassIR;
    const env = (optionsOf(w, built, ir, undefined).env ?? {}) as Record<string, unknown>;
    for (const n of SWITCH_NAMES) {
      const values = Object.entries(env)
        .filter(([k]) => k.toUpperCase() === n)
        .map(([, v]) => v);
      expect(values.length, `${n}: at least one entry`).toBeGreaterThan(0);
      expect(values.every(isOn), `${n}: every entry (any case) is on: ${JSON.stringify(values)}`).toBe(true);
    }
  });
});

// ------------------------------------------------------------------ [over-refusal]

describe("T40 [over-refusal] nothing else changes", () => {
  it("[over-refusal] preset, append, settingSources [], dontAsk, tools, output schema and cwd are as before", async () => {
    const built = await buildExample("examples/hello.ult");
    const ir = built.classes.Summarizer as ClassIR;
    const output = ir.methods.summarize?.output;
    const o = optionsOf(w, built, ir, output);
    expect(o.systemPrompt).toMatchObject({ type: "preset", preset: "claude_code", append: appendPrompt(ir, FACTS) });
    expect(o.settingSources).toEqual([]);
    expect(o.permissionMode).toBe("dontAsk");
    expect(o.allowedTools).toEqual(allowedToolsOf(ir));
    expect(o.disallowedTools).toEqual(disallowedToolsOf(allowedToolsOf(ir)));
    expect(o.outputFormat).toEqual({ type: "json_schema", schema: cliOutputSchema(output as never) });
    expect(o.cwd).toBe(w.objectDir("Summarizer", "o1"));
  });

  it("[over-refusal] the tool guard and the T31 StructuredOutput rule decide exactly as before", async () => {
    const built = await buildExample("examples/hello.ult");
    const ir = built.classes.Summarizer as ClassIR;
    const objectDir = w.objectDir("Summarizer", "o1");
    const withOut = { options: optionsOf(w, built, ir, ir.methods.summarize?.output), objectDir };
    const without = { options: optionsOf(w, built, ir, undefined), objectDir };
    expect(await hookDecision(withOut, "StructuredOutput", { title: "t" })).toBe("allow");
    expect(await hookDecision(without, "StructuredOutput", { title: "t" })).toBe("deny");
    expect(await hookDecision(withOut, "Bash", { command: "echo x" })).toBe("deny");
    expect(await hookDecision(withOut, "Read", { file_path: join(objectDir, "private", "a.md") })).toBe("allow");
  });

  it("[over-refusal] the child keeps the parent environment (PATH, the login's home) and gains no billing or login variable", async () => {
    vi.stubEnv("ZZ_T40_PARENT_VAR", "kept");
    const built = await buildExample("examples/hello.ult");
    const ir = built.classes.Summarizer as ClassIR;
    // No options.env means the child inherits process.env (nothing lost); the fix's own env must keep it all.
    const env = (optionsOf(w, built, ir, undefined).env ?? { ...process.env }) as Record<string, unknown>;
    const switched = new Set<string>(SWITCH_NAMES.map((n) => n.toUpperCase()));
    const lost = Object.entries(process.env).filter(
      ([k, v]) => v !== undefined && !switched.has(k.toUpperCase()) && env[k] !== v,
    );
    expect(
      lost.map(([k]) => k),
      "parent variables lost or changed",
    ).toEqual([]);
    expect(env.ZZ_T40_PARENT_VAR).toBe("kept");
    const added = FORBIDDEN_ADDED_ENV.filter((n) => env[n] !== undefined && process.env[n] === undefined);
    expect(added, "billing or login variables added").toEqual([]);
    for (const n of PLAN_AUTH_VARS) expect(env[n], n).toBe(process.env[n]);
  });

  it("[over-refusal] the Max-plan guard still refuses a session when ANTHROPIC_API_KEY is set (query never reached)", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "zz-t40-not-a-key");
    const built = await buildExample("examples/hello.ult");
    const cap = capture();
    const manager = new SessionManager({
      driver: new SdkDriver({ query: cap.query }),
      classes: built.classes,
      schemas: built.schemas,
      projectRoot: w.root,
      workspaceRoot: w.workspace,
      facts: FACTS,
    });
    const dir = w.objectDir("Summarizer", "s1");
    await expect(
      manager.call({ objectDir: dir, className: "Summarizer", method: "init", args: { tone: "plain" } }),
    ).rejects.toThrow(/ANTHROPIC_API_KEY/);
    expect(cap.sent).toEqual([]);
  });
});

// ------------------------------------------------------------------ transcript scanner (offline, synthetic)

describe("T40 transcript scanner (reused by T32 fixtures and the live check)", () => {
  it("[consumer] a transcript shaped like the measured one, with memory, e-mail and git: all three found", () => {
    const t = syntheticTranscript({ memory: true, email: true, git: true });
    expect(personalFound(t, { markers: { memory: [SYN.memory], gitStatus: [SYN.git] } })).toEqual([
      "memory",
      "email",
      "gitStatus",
    ]);
    const r = scanTranscript(t);
    expect(r.workingDir, "the working directory is allowed and seen").toBeGreaterThan(0);
    expect(r.factsBlock, "ultron's facts block is seen").toBeGreaterThan(0);
  });

  it("[missing] a clean transcript (what the fix must give) has no personal category", () => {
    const t = syntheticTranscript({});
    expect(personalFound(t)).toEqual([]);
  });

  for (const part of ["memory", "email", "git"] as const) {
    it(`[nested] only ${part}: exactly that category`, () => {
      const t = syntheticTranscript({ [part]: true });
      const want = part === "git" ? "gitStatus" : part;
      expect(personalFound(t)).toEqual([want]);
    });
  }

  it("[over-refusal] the commit trailer's noreply address is not personal; any other address is", () => {
    expect(personalFound("Co-Authored-By: Claude <noreply@anthropic.com>")).toEqual([]);
    expect(personalFound(`mail ${SYN.email} here`)).toEqual(["email"]);
    expect(personalFound(`mail ${SYN.email}`, { allowEmails: [SYN.email] })).toEqual([]);
  });

  it("[wrong type] counts only: the scanner returns numbers, never the text it found", () => {
    const r = scanTranscript(syntheticTranscript({ memory: true, email: true, git: true }));
    for (const c of PERSONAL) expect(typeof r[c], c).toBe("number");
    expect(JSON.stringify(r)).not.toContain(SYN.email);
  });
});
