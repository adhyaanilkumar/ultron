// T40 acceptance helpers (not a test file). Written by the independent tester before the fix; developers never
// edit this folder. Offline: nothing here spawns the CLI. The measured sources are pinned at the top of
// no-personal-context.test.ts. Everything personal in these files is SYNTHETIC (ZZ-T40-* markers, example.invalid).
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Built } from "../../../src/cli/project.js";
import type { ClassIR, JsonSchema } from "../../../src/compiler/index.js";
import type { QueryFn } from "../../../src/session/index.js";
import { buildOptions } from "../../../src/session/options.js";
import { FACTS, REPO, sampleOf, type World } from "../T30/helpers.js";

export { FACTS, REPO };

// ------------------------------------------------------------------ the measured switches (see the test file)

/**
 * Child environment switches the bundled CLI 2.1.331 reads (measured, calls 2, 3 and 7). A truthy value turns
 * the source off. A FALSY value ("0", "false") of CLAUDE_CODE_DISABLE_AUTO_MEMORY FORCES auto-memory on, over
 * any setting, so the child must get the truthy value whatever the parent environment holds.
 */
export const ENV_SWITCHES = {
  /** Removes the auto-memory index and notes (the `instructions` attachment of type AutoMem). */
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "memory",
  /** Removes the git status block (branch, git user, status, recent commits) and the git workflow text. */
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "git status",
} as const;
export type SwitchName = keyof typeof ENV_SWITCHES;
export const SWITCH_NAMES = Object.keys(ENV_SWITCHES) as SwitchName[];

/** Values the CLI reads as "on" for these switches (its truthy-env parser); ultron should send "1". */
export function isOn(v: unknown): boolean {
  return typeof v === "string" && /^(1|true|yes|on)$/i.test(v.trim());
}

/**
 * Names that change how the child logs in or bills, or that cut the plan login off. None may be ADDED by the fix
 * (the Max-plan rule): API keys and tokens, other providers, another API host or config folder, bare mode
 * (CLAUDE_CODE_SIMPLE: OAuth is never read), a claude.ai session origin.
 */
export const FORBIDDEN_ADDED_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_UNIX_SOCKET",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_SIMPLE",
  "CLAUDE_CODE_SESSION_ORIGIN",
] as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Every problem with how `options` switch off the measured sources; empty when they all hold. */
export function switchProblems(options: Record<string, unknown>): string[] {
  const out: string[] = [];
  const env = options.env;
  if (!isRecord(env)) {
    out.push(
      `options.env is ${env === undefined ? "absent" : typeof env}: the child inherits process.env, so ${SWITCH_NAMES.join(" and ")} are not set (auto-memory and the git status reach the model)`,
    );
  } else {
    for (const name of SWITCH_NAMES) {
      if (!isOn(env[name])) {
        out.push(
          `options.env.${name} is ${JSON.stringify(env[name])}, not "1": the ${ENV_SWITCHES[name]} source stays on`,
        );
      }
    }
  }
  const settings = options.settings;
  if (isRecord(settings)) {
    if (settings.autoMemoryEnabled === true) out.push("options.settings.autoMemoryEnabled is true");
    if (settings.includeGitInstructions === true) out.push("options.settings.includeGitInstructions is true");
  }
  return out;
}

// ------------------------------------------------------------------ the userEmail filter (a prompt.context hook)

/** A context block as the CLI's `prompt.context` event carries it (types of the bundled CLI 2.1.332). */
export interface ContextBlock {
  name: string;
  text: string;
}
export interface ContextInput {
  blocks: readonly ContextBlock[];
  instructionFiles?: readonly { path: string; type?: string; content: string }[];
}

type Hook = ($: unknown, e: ContextInput, next: (e: ContextInput) => Promise<unknown>) => unknown;

export interface LoadedPlugin {
  path: string;
  manifest: Record<string, unknown>;
  modules: string[];
  /** The prompt.context hooks the plugin's hooks modules register, in order. */
  contextHooks: Hook[];
  /** Every event name the modules register a hook for. */
  events: string[];
}

/** The local plugins named in `options.plugins` (`[{ type: "local", path }]`), as the SDK hands them to the CLI. */
export function pluginEntries(options: Record<string, unknown>): { type: unknown; path: unknown }[] {
  const p = options.plugins;
  return Array.isArray(p)
    ? p.map((e) => (isRecord(e) ? { type: e.type, path: e.path } : { type: undefined, path: e }))
    : [];
}

/**
 * Loads one plugin folder the way the CLI does for a hooks module: `.claude-plugin/plugin.json`,
 * `hooks/hooks.json` `{ modules: [...] }` (paths relative to that file), each module's `register(on, options)`.
 * The recording `on` keeps `prompt.context` hooks; any matcher argument is accepted.
 */
export async function loadPlugin(path: string): Promise<LoadedPlugin> {
  const manifestFile = join(path, ".claude-plugin", "plugin.json");
  const hooksFile = join(path, "hooks", "hooks.json");
  if (!existsSync(manifestFile)) throw new Error(`plugin ${path}: no .claude-plugin/plugin.json`);
  if (!existsSync(hooksFile)) throw new Error(`plugin ${path}: no hooks/hooks.json`);
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
  const hooksJson = JSON.parse(readFileSync(hooksFile, "utf8")) as { modules?: unknown };
  const modules = Array.isArray(hooksJson.modules) ? hooksJson.modules.map(String) : [];
  const contextHooks: Hook[] = [];
  const events: string[] = [];
  const chain = { catch: () => chain };
  const on = (event: string, a: unknown, b?: unknown) => {
    events.push(event);
    const hook = (typeof b === "function" ? b : a) as Hook;
    if (event === "prompt.context" && typeof hook === "function") contextHooks.push(hook);
    return chain;
  };
  for (const m of modules) {
    const file = resolve(join(path, "hooks"), m);
    if (!existsSync(file)) throw new Error(`plugin ${path}: hooks module ${m} does not exist`);
    const mod = (await import(pathToFileURL(file).href)) as { register?: unknown; default?: unknown };
    const register = (mod.register ?? mod.default) as ((on: unknown, options: unknown) => unknown) | undefined;
    if (typeof register !== "function") throw new Error(`plugin ${path}: ${m} exports no register function`);
    await register(on, {});
  }
  return { path, manifest, modules, contextHooks, events };
}

/** A minimal `$`: `$.plugin.name` is set; any other noun and method is a no-op (the filter needs none). */
function fakeEngine(name: string): unknown {
  const noop: ProxyHandler<() => undefined> = {
    get: (_t, k) => (k === "then" ? undefined : new Proxy(() => undefined, noop)),
    apply: () => undefined,
  };
  return new Proxy({} as Record<string, unknown>, {
    get: (_t, k) => (k === "plugin" ? { name } : k === "then" ? undefined : new Proxy(() => undefined, noop)),
  });
}

/**
 * Runs `input` through the plugins' prompt.context hooks as the engine would (first plugin outermost; the
 * innermost `next` is the engine's own answer: the blocks as given) and returns what the model would be sent.
 */
export async function runContextHooks(plugins: LoadedPlugin[], input: ContextInput): Promise<ContextInput> {
  const hooks = plugins.flatMap((p) => p.contextHooks.map((h) => ({ h, name: String(p.manifest.name ?? "plugin") })));
  const at = async (i: number, e: ContextInput): Promise<ContextInput> => {
    const entry = hooks[i];
    if (entry === undefined)
      return { blocks: e.blocks, ...(e.instructionFiles ? { instructionFiles: e.instructionFiles } : {}) };
    const r = await entry.h(fakeEngine(entry.name), deepFreeze(e), (e2) => at(i + 1, e2));
    if (!isRecord(r) || !Array.isArray(r.blocks))
      throw new Error(`a prompt.context hook returned ${JSON.stringify(r)}`);
    return r as unknown as ContextInput;
  };
  return at(0, input);
}

export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

/** True when `p` is `dir` or inside it (case-insensitive on win32). */
export function isInside(dir: string, p: string): boolean {
  const rel = relative(
    process.platform === "win32" ? dir.toLowerCase() : dir,
    process.platform === "win32" ? p.toLowerCase() : p,
  );
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ synthetic context (never real data)

export const SYN = {
  email: "zz-t40-owner@example.invalid",
  memory: "ZZ-T40-MEMORY-MARKER",
  git: "ZZ-T40-GIT-MARKER",
  project: "ZZ-T40-PROJECT-MARKER",
  date: "Today's date is 2031-01-02.",
} as const;

/** The blocks the CLI computed in the measured sessions, with synthetic values. */
export function syntheticBlocks(): ContextBlock[] {
  return [
    {
      name: "userEmail",
      text: `The user's email address is ${SYN.email}. Use it only to identify the user, such as for authorship.`,
    },
    { name: "currentDate", text: SYN.date },
  ];
}

// ------------------------------------------------------------------ transcript scanner (reused by T32 and the live check)

export type Category = "memory" | "email" | "gitStatus" | "claudeMd" | "workingDir" | "factsBlock";
/** Categories that must never reach a session; workingDir and factsBlock are allowed (and expected). */
export const PERSONAL: readonly Category[] = ["memory", "email", "gitStatus", "claudeMd"];

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

/** Addresses that are not a person's: the commit trailer's noreply address. */
export const NOT_PERSONAL_EMAILS: readonly string[] = ["noreply@anthropic.com"];

export interface ScanOptions {
  /** Synthetic markers that count as personal when seen (the live check plants its own). */
  markers?: Partial<Record<Category, string[]>>;
  /** Addresses to ignore besides NOT_PERSONAL_EMAILS. */
  allowEmails?: string[];
}

/**
 * Counts, per category, the signatures the measured CLI leaves in a session transcript (JSONL as written under
 * the CLI's projects folder, or any text). The signatures are the CLI's own wording and attachment shapes,
 * measured on 2026-11-27: the AutoMem instructions file and the auto-memory header; the user e-mail sentence and
 * any e-mail-shaped string; the git status block's header lines; the CLAUDE.md context header. Never returns text.
 */
export function scanTranscript(text: string, o: ScanOptions = {}): Record<Category, number> {
  const count = (needle: string): number => (needle === "" ? 0 : text.split(needle).length - 1);
  const marks = (c: Category): number => (o.markers?.[c] ?? []).reduce((n, m) => n + count(m), 0);
  const allow = new Set([...NOT_PERSONAL_EMAILS, ...(o.allowEmails ?? [])].map((e) => e.toLowerCase()));
  const emails = (text.match(EMAIL) ?? []).filter((e) => !allow.has(e.toLowerCase())).length;
  return {
    memory: count('"AutoMem"') + count("auto-memory, persists") + count("# auto memory") + marks("memory"),
    email: emails + count("email address is") + marks("email"),
    gitStatus:
      count("This is the git status at the start of the conversation") +
      count("Git user: ") +
      count("Recent commits:") +
      marks("gitStatus"),
    claudeMd: count("Codebase and user instructions are shown below") + count('"claudeMd"') + marks("claudeMd"),
    workingDir: count("Primary working directory") + count('"workingDirectory"') + marks("workingDir"),
    factsBlock: count("## Facts (from ultron's dated reference file") + marks("factsBlock"),
  };
}

/** The personal categories found (count > 0). Empty means the transcript is clean. */
export function personalFound(text: string, o: ScanOptions = {}): Category[] {
  const r = scanTranscript(text, o);
  return PERSONAL.filter((c) => r[c] > 0);
}

/** Synthetic transcript lines shaped like the measured CLI 2.1.331 transcript entries (values are fake). */
export function syntheticTranscript(parts: { memory?: boolean; email?: boolean; git?: boolean }): string {
  const lines: unknown[] = [
    {
      type: "attachment",
      attachment: { type: "environment", snapshot: { workingDirectory: "C:/zz/t40/obj", platform: "win32" } },
    },
    { type: "attachment", attachment: { type: "date", date: "2031-01-02" } },
    {
      type: "attachment",
      attachment: {
        type: "prompt_snapshot",
        systemPrompt: ["## Facts (from ultron's dated reference file; trust these over your own memory)"],
      },
    },
  ];
  if (parts.memory) {
    lines.push({
      type: "attachment",
      attachment: {
        type: "instructions",
        files: [{ path: "C:/zz/memory/MEMORY.md", type: "AutoMem", content: `- ${SYN.memory}` }],
      },
    });
  }
  const context: Record<string, string> = {};
  if (parts.email) context.userEmail = `The user's email address is ${SYN.email}.`;
  if (parts.git) {
    context.gitStatus = [
      "This is the git status at the start of the conversation. Note that this status is a snapshot in time.",
      "Current branch: main",
      "Git user: ZZ T40 Tester",
      "Status:\n?? zz.txt",
      `Recent commits:\nabc1234 ${SYN.git} first commit`,
    ].join("\n\n");
  }
  lines.push({ type: "attachment", attachment: { type: "session_context", context } });
  return `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
}

// ------------------------------------------------------------------ the SDK boundary (offline)

export interface Capture {
  query: QueryFn;
  /** The options object of every `query()` call, as the SDK received it. */
  sent: Record<string, unknown>[];
}

/** The `--json-schema` of a captured options object, or undefined. */
export function schemaOf(options: Record<string, unknown>): JsonSchema | undefined {
  const of = options.outputFormat;
  return isRecord(of) && of.type === "json_schema" && isRecord(of.schema) ? (of.schema as JsonSchema) : undefined;
}

/**
 * A fake `query()` that records the options and answers like the measured CLI: a method (outputFormat set) gets
 * a valid structured answer for the sent schema; a constructor gets a plain success. Session ids are stable per
 * object folder (cwd), so a second call on the same object can resume. Nothing is spawned.
 */
export function capture(): Capture {
  const sent: Record<string, unknown>[] = [];
  const ids = new Map<string, string>();
  const query = ((args: { prompt: unknown; options?: Record<string, unknown> }) => {
    const options = args.options ?? {};
    sent.push(options);
    const cwd = typeof options.cwd === "string" ? options.cwd : "";
    const sid = ids.get(cwd) ?? `t40-session-${ids.size + 1}`;
    ids.set(cwd, sid);
    const schema = schemaOf(options);
    return (async function* () {
      yield { type: "system", subtype: "init", session_id: sid, tools: ["Read"] };
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "",
        ...(schema ? { structured_output: sampleOf(schema) } : {}),
        session_id: sid,
        total_cost_usd: 0,
        num_turns: 1,
      };
    })();
  }) as unknown as QueryFn;
  return { query, sent };
}

/** The options buildOptions makes for one call (`output` set = a method with an output schema). */
export function optionsOf(
  w: World,
  built: Built,
  ir: ClassIR,
  output: JsonSchema | undefined,
  extra: { id?: string; resume?: string; iteration?: number[] } = {},
): Record<string, unknown> {
  const objectDir = w.objectDir(ir.name, extra.id ?? "o1");
  writeFileSync(
    join(objectDir, "object.json"),
    `${JSON.stringify({ class: ir.name, package: ir.package, classChain: ir.chain, args: {} })}\n`,
    "utf8",
  );
  return buildOptions({
    ir,
    objectDir,
    projectRoot: w.root,
    workspaceRoot: w.workspace,
    facts: FACTS,
    schemas: built.schemas,
    ...(output ? { output } : {}),
    ...(extra.resume !== undefined ? { resume: extra.resume } : {}),
    ...(extra.iteration ? { iteration: extra.iteration } : {}),
    abortController: new AbortController(),
    recorder: { onHook() {}, onDeny() {} },
  });
}

/** A text sink for main()'s stdout and stderr. */
export function sink(): { write(t: string): boolean; text(): string } {
  let buf = "";
  return {
    write(t: string) {
      buf += t;
      return true;
    },
    text: () => buf,
  };
}

export function ensureDir(p: string): string {
  mkdirSync(p, { recursive: true });
  return p;
}

// ------------------------------------------------------------------ fixture program

/** Inheritance (tools narrow), a prompted constructor, an interface + bind, a parallel for, a repeat call. */
export const FIXTURE_SOURCE = `package t40
type Card {
  title: text
}
interface Carder {
  card() -> Card
}
agent Bare {
  tools: []
  prompt: """"""
  constructor() """Start."""
  card() -> Card """Make a card."""
  flag() -> bool """Answer yes."""
}
agent Base implements Carder {
  model: "haiku"
  tools: ["Read", "Write"]
  workspace: "write"
  prompt: """ZZ-T40-BASE-PROMPT"""
  constructor(tag: text) """Start with {{tag}}."""
  card() -> Card """Make a base card."""
}
agent Child extends Base {
  tools: ["Read"]
  prompt: """ZZ-T40-CHILD-PROMPT"""
  override card() -> Card """Make a child card."""
}
program Fan(tag: text) {
  bind Carder to Child
  let c: Carder = new Carder(tag: tag)
  let first = c.card()
  let again = c.card()
  let names = ["a", "b", "c"]
  parallel for n in names (max: 2) {
    let b = new Base(tag: n)
    let x = b.card()
  }
  return again
}
`;

export function writeFixture(root: string): string {
  const file = join(root, "t40.ult");
  writeFileSync(file, FIXTURE_SOURCE, "utf8");
  return file;
}
