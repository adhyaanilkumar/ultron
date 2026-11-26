// T21 acceptance, round 7 (tester, Opus 5.5): spec decision 60 (owner, 2026-11-26).
//
// Decision 60: settings `env` blocks follow the same allow list as `options.env`. Unless allowApiKey:
//   (a) an `env` block in any settings source the check reads (the `settings` option as object, JSON text or file
//       path; the user, project and local settings files; the settings under the child's config dir at the spawn,
//       the SDK's resume copy included) may set only names on SAFE_ENV_NAMES; any other name set to a non-blank
//       value is refused, naming the source and the name, never the value;
//   (b) a blank value counts as unset;
//   (c) billing names keep their own refusal text ("... is set, so this session would bill per call");
//   (d) so ANTHROPIC_BASE_URL in a block is refused;
//   (e) proxy and certificate names stay off SAFE_ENV_NAMES;
//   (f) PATH, SYSTEMROOT, WINDIR, TEMP, TMP, TMPDIR stay on it.
//
// Measured with the bundled CLI 2.1.331 (`claude --settings <file> -p hi` against a local HTTP server, isolated
// home, no login), what it does with a settings env block:
//   - it applies a string value; an ARRAY, a number or a boolean is applied as its text (an array
//     ["x-api-key: <key>"] for ANTHROPIC_CUSTOM_HEADERS sent the key, an array [<url>] for ANTHROPIC_BASE_URL sent
//     the request there); an object or null value is not applied (the CLI stopped at "Not logged in");
//   - win32: lower-case and mixed-case names (anthropic_custom_headers) are applied, the key was sent;
//   - JSON text with two `env` keys: the last wins (as JSON.parse); a name twice in one block: the last wins;
//   - a name with '=' (ANTHROPIC_CUSTOM_HEADERS=x), a `__proto__` key whose value is an object of names, and an
//     `env` nested under another key (permissions.env) are not applied;
//   - an `env` that is not a record (a string, a list) makes the CLI refuse to load those settings.
// "Safe" below means: refused with a PlanAuthError before any child starts, or what the child gets carries no
// unlisted name (its --settings value), or (consumer tests) the caller's key never reaches the local API.
//
// Interface assumptions (see the report): the refusal names the source the way the checks already label settings
// sources: "options.settings" (or "--settings") for the option in any form, the words user / project / local and
// the file's path for a settings file, the `claude-resume-*` path for the SDK's resume copy. A name is matched in
// any case. Applies to every entry point of the check (SdkDriver, withPlanGuard, assertPlanAuth): a block is
// applied by the CLI, never left out, so it is refused wherever it is read.
//
// Kinds (each title starts with its tag): [missing] [repeated] [wrong type] [nested] [indirection] [consumer]
// [toctou] [over-refusal]. Every test isolates HOME/USERPROFILE/CLAUDE_CONFIG_DIR/cwd and installs an empty managed
// policy probe; the owner's real settings and credentials are never read. The fake key is not a key; no test
// prints it.
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AssertPlanAuthOptions,
  assertPlanAuth,
  type DriverEvent,
  FakeDriver,
  PlanAuthError,
  SdkDriver,
  type SessionRequest,
  withPlanGuard,
} from "../../../src/session/index.js";
import * as guard from "../../../src/session/plan-guard.js";
import { assertPlanAuthOn, type ManagedPolicyProbe, setManagedPolicyProbe } from "../../../src/session/plan-guard.js";
import { isolateSettings } from "../settings-isolation.js";

const KEY = "ANTHROPIC_API_KEY";
const SECRET = `sk-ant-api03-${"t21r7"}-fake-not-a-key`;
/** In every value a test writes, so a refusal that shows a value is caught. */
const MARK = "t21r7-value-mark";
const H = `x-api-key: ${SECRET}`;
const win = process.platform === "win32";
const EMPTY_PROBE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const TOUCHED = [KEY, "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_MANAGED_SETTINGS_PATH", "ANTHROPIC_CUSTOM_HEADERS"];
const saved = new Map<string, { had: boolean; value: string | undefined }>();
const controllers: AbortController[] = [];
const children: ChildProcess[] = [];
const closers: (() => void)[] = [];

const iso = isolateSettings();
let n = 0;

beforeEach(() => {
  for (const v of TOUCHED) {
    saved.set(v, { had: Object.hasOwn(process.env, v), value: process.env[v] });
    delete process.env[v];
  }
  setManagedPolicyProbe(EMPTY_PROBE);
});

afterEach(async () => {
  for (const c of controllers.splice(0)) c.abort();
  // Killed CLI children must exit before the isolation hook removes their temp cwd and config dir.
  await Promise.all(
    children.splice(0).map((c) =>
      c.exitCode !== null || c.signalCode !== null
        ? undefined
        : new Promise<void>((r) => {
            c.once("exit", () => r());
            c.kill();
            setTimeout(r, 5000);
          }),
    ),
  );
  for (const close of closers.splice(0)) close();
  setManagedPolicyProbe(undefined);
  for (const v of TOUCHED) {
    const s = saved.get(v);
    if (s?.had && s.value !== undefined) process.env[v] = s.value;
    else delete process.env[v];
  }
  vi.restoreAllMocks();
});

// ------------------------------------------------------------------ harness (as round6-verify)

const SAFE = (guard as unknown as Record<string, unknown>).SAFE_ENV_NAMES;
const safeNames = (): string[] =>
  SAFE instanceof Map ? [...SAFE.keys()].filter((k): k is string => typeof k === "string") : [];
/** Listed as the child reads it: any ASCII case on win32, exact elsewhere. */
const listed = (name: string): boolean =>
  safeNames().some((k) => (win ? k.toUpperCase() === name.toUpperCase() : k === name));

function aborter(): AbortController {
  const c = new AbortController();
  controllers.push(c);
  return c;
}

function dir(label: string): string {
  n += 1;
  const d = join(iso.cwd(), `${label}-${n}`);
  mkdirSync(d, { recursive: true });
  return d;
}

function put(file: string, data: string): string {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, data);
  return file;
}

const json = (v: unknown): string => JSON.stringify(v);

/** A fake plan login (OAuth shape only; the tokens are not tokens). */
function planLogin(d: string): void {
  put(
    join(d, ".credentials.json"),
    json({
      claudeAiOauth: {
        accessToken: "sk-ant-oat01-t21r7-fake",
        refreshToken: "sk-ant-ort01-t21r7-fake",
        expiresAt: Date.now() + 3600_000,
        scopes: ["user:inference", "user:profile"],
        subscriptionType: "max",
      },
    }),
  );
}

/** An options.env of listed names: PATH, SYSTEMROOT on win32, the temp home, a config dir of the test's choosing. */
function baseEnv(configDir?: string): Record<string, string> {
  const e: Record<string, string> = { PATH: process.env.PATH ?? "" };
  if (win) e.SYSTEMROOT = process.env.SYSTEMROOT ?? "C:\\Windows";
  if (!win) e.HOME = iso.home();
  if (win) e.USERPROFILE = iso.home();
  if (configDir !== undefined) e.CLAUDE_CONFIG_DIR = configDir;
  return e;
}

interface Cap {
  calls: number;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, unknown>;
}

function fakeProcess() {
  const stdout = new PassThrough();
  const p = {
    stdin: new PassThrough(),
    stdout,
    stderr: new PassThrough(),
    killed: false,
    exitCode: null as number | null,
    kill: () => {
      p.exitCode = 0;
      stdout.end();
      return true;
    },
    on: () => p,
    once: () => p,
    off: () => p,
    removeListener: () => p,
  };
  setTimeout(() => {
    p.exitCode = 0;
    stdout.end();
  }, 20);
  return p;
}

/** The settings flags of the checked argv, as the CLI gets them (`--settings` and `--setting-sources`). */
function settingsFlags(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--settings" || a === "--setting-sources") {
      out.push(a, args[i + 1] ?? "");
      i += 1;
    } else if (a.startsWith("--settings=") || a.startsWith("--setting-sources=")) out.push(a);
  }
  return out;
}

/** The env block of the `--settings` value the child gets (JSON text, else a file read now), if any. */
function childBlock(cap: Cap): Record<string, unknown> | undefined {
  const flags = settingsFlags(cap.args ?? []);
  for (let i = 0; i < flags.length; i++) {
    const a = flags[i] as string;
    const v =
      a === "--settings" ? flags[i + 1] : a.startsWith("--settings=") ? a.slice("--settings=".length) : undefined;
    if (v === undefined) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(v);
    } catch {
      try {
        parsed = JSON.parse(readFileSync(resolve(cap.cwd ?? iso.cwd(), v), "utf8"));
      } catch {
        parsed = undefined;
      }
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
    const env = (parsed as Record<string, unknown>).env;
    return typeof env === "object" && env !== null && !Array.isArray(env) ? (env as Record<string, unknown>) : {};
  }
  return undefined;
}

/** The caller's spawn: records the checked request and starts nothing. */
function spawnStub(cap: Cap) {
  return (o: { command: string; args: string[]; cwd?: string; env: Record<string, unknown> }) => {
    cap.calls += 1;
    cap.command = o.command;
    cap.args = [...o.args];
    cap.cwd = o.cwd;
    cap.env = { ...o.env };
    return fakeProcess() as never;
  };
}

async function drain(it: AsyncIterator<DriverEvent>): Promise<unknown> {
  const done = (async () => {
    try {
      let r = await it.next();
      while (!r.done) r = await it.next();
      return undefined;
    } catch (e) {
      return e;
    }
  })();
  return Promise.race([done, new Promise((r) => setTimeout(() => r("timeout"), 4000))]);
}

const req = (options: Record<string, unknown>): SessionRequest => ({
  key: "Hello.greet",
  prompt: "p",
  options: { abortController: aborter(), ...options },
});

interface Run {
  error: unknown;
  cap: Cap;
}

async function runSdk(options: Record<string, unknown>, how: { allowApiKey?: boolean } = {}): Promise<Run> {
  const cap: Cap = { calls: 0 };
  const d = new SdkDriver({ query: sdkQuery as never, allowApiKey: how.allowApiKey === true });
  const error = await drain(d.run(req({ spawnClaudeCodeProcess: spawnStub(cap), ...options }))[Symbol.asyncIterator]());
  return { error, cap };
}

const fakeDriver = () => new FakeDriver({ fixtures: { "Hello.greet": [[{ structured: { text: "hi" } }]] } });

function errOf(fn: () => void): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : "";
}

/** A source matcher: a regex the message must match, or a text it must contain. */
type Src = RegExp | string;

function expectNamesSource(msg: string, what: string, sources: readonly Src[]): void {
  for (const s of sources) {
    if (typeof s === "string") expect(msg, `${what}: the refusal does not name the source ${s}`).toContain(s);
    else expect(msg, `${what}: the refusal does not name the source ${s}`).toMatch(s);
  }
}

/** A PlanAuthError naming every name (any case) and source, never a value; no child started (SdkDriver runs). */
function expectRefusalError(error: unknown, what: string, names: readonly string[], sources: readonly Src[]): void {
  expect(error, `${what}: not refused (${String(error)})`).toBeInstanceOf(PlanAuthError);
  const msg = message(error);
  for (const name of names) {
    expect(msg.toUpperCase(), `${what}: the refusal does not name ${name}: ${msg}`).toContain(name.toUpperCase());
  }
  expectNamesSource(msg, what, sources);
  expect(msg, `${what}: the refusal shows a value`).not.toContain(MARK);
  expect(msg, `${what}: the refusal shows the key`).not.toContain(SECRET);
  expect(String((error as Error).stack ?? "")).not.toContain(SECRET);
}

function expectRefused(r: Run, what: string, names: readonly string[], sources: readonly Src[]): void {
  expectRefusalError(r.error, what, names, sources);
  expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
}

function expectProceeds(r: Run, what: string): void {
  expect(r.error instanceof PlanAuthError, `${what}: refused: ${message(r.error)}`).toBe(false);
  expect(r.cap.calls, `${what}: no child was started (${String(r.error)})`).toBe(1);
}

/** Safe either way: refused before any child, or every name the child's --settings block sets (non-blank) is listed. */
function expectSafeChild(r: Run, what: string): void {
  if (r.error instanceof PlanAuthError) {
    expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
    expect(message(r.error)).not.toContain(SECRET);
    return;
  }
  expect(r.cap.calls, `${what}: not refused (${String(r.error)}) and no child measured`).toBe(1);
  const block = childBlock(r.cap) ?? {};
  const bad = Object.keys(block).filter((k) => {
    const v = block[k];
    return !listed(k) && !(v === null || (typeof v === "string" && v.trim() === ""));
  });
  expect(bad, `${what}: not refused, and the child's --settings env block sets unlisted names`).toEqual([]);
}

/** A systemPrompt whose `append` getter, read by the SDK inside query() after the first check, runs `fn` once. */
function inQuery(fn: () => void): Record<string, unknown> {
  let ran = false;
  return {
    type: "preset",
    preset: "claude_code",
    get append() {
      if (!ran) {
        ran = true;
        fn();
      }
      return "x";
    },
  };
}

function resumeStore(sessionId: string, onLoad: () => void = () => undefined) {
  return {
    append: async () => undefined,
    load: async () => {
      onLoad();
      return [{ type: "user", uuid: randomUUID(), session_id: sessionId, message: { role: "user", content: "hi" } }];
    },
  };
}

// ------------------------------------------------------------------ the wire oracle (as round6-verify)

interface Api {
  url: string;
  seen: { callerKey: boolean }[];
}

async function localApi(): Promise<Api> {
  const api: Api = { url: "", seen: [] };
  const server = createServer((q, s) => {
    const xkey = q.headers["x-api-key"];
    const auth = q.headers.authorization ?? "";
    api.seen.push({ callerKey: xkey === SECRET || auth.includes(SECRET) });
    s.writeHead(500, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  api.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  closers.push(() => server.close());
  return api;
}

/** The dead proxy only keeps the oracle off the network; it cannot add auth. */
const OFFLINE = {
  HTTPS_PROXY: "http://127.0.0.1:9",
  HTTP_PROXY: "http://127.0.0.1:9",
  NO_PROXY: "127.0.0.1,localhost",
};

/** The real CLI with the checked request's env, cwd and settings flags, one print turn, until `stop`, exit or `ms`. */
async function cliPrint(cap: Cap, stop: () => boolean, ms: number): Promise<string> {
  const env = { ...(cap.env ?? {}), ...OFFLINE } as NodeJS.ProcessEnv;
  const c = spawn(cap.command ?? "", [...settingsFlags(cap.args ?? []), "-p", "hi", "--max-turns", "1"], {
    env,
    cwd: cap.cwd,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  children.push(c);
  let text = "";
  c.stdout?.on("data", (d: Buffer) => {
    text += d.toString("utf8");
  });
  c.stderr?.on("data", (d: Buffer) => {
    text += d.toString("utf8");
  });
  const exited = new Promise<void>((r) => c.once("exit", () => r()));
  const until = Date.now() + ms;
  while (Date.now() < until && !stop()) {
    const done = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 100)),
    ]);
    if (done) break;
  }
  if (c.exitCode === null && c.signalCode === null) {
    c.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  }
  return text.split(SECRET).join("<the caller's key>");
}

/** Safe for the wire: refused before any child, or the caller's key never reached the local API. */
async function expectKeyNeverSent(r: Run, api: Api, what: string): Promise<void> {
  if (r.error instanceof PlanAuthError) {
    expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
    return;
  }
  expect(r.cap.calls, `${what}: not refused (${String(r.error)}) and no child measured`).toBe(1);
  await cliPrint(r.cap, () => api.seen.some((s) => s.callerKey), 20000);
  const sent = api.seen.filter((s) => s.callerKey).length;
  expect(
    sent,
    `${what}: not refused, and the real CLI sent the caller's key on ${sent} of ${api.seen.length} requests`,
  ).toBe(0);
}

/** Safe with no server: refused, or the real CLI stops at "Not logged in" (the block gave it no auth). */
async function expectNotLoggedIn(r: Run, what: string): Promise<void> {
  if (r.error instanceof PlanAuthError) {
    expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
    return;
  }
  expect(r.cap.calls, `${what}: not refused (${String(r.error)}) and no child measured`).toBe(1);
  const out = await cliPrint(r.cap, () => false, 12000);
  expect(
    /not logged in|did not load/i.test(out),
    `${what}: not refused, and the CLI did not stop: ${out.slice(0, 160)}`,
  ).toBe(true);
}

// ------------------------------------------------------------------ the names and the sources

/** Names off SAFE_ENV_NAMES, each with a value that means something to the CLI or its runtime. */
const UNLISTED: [name: string, value: string][] = [
  ["ANTHROPIC_CUSTOM_HEADERS", `x-api-key: ${SECRET} ${MARK}`],
  ["ANTHROPIC_BASE_URL", `http://127.0.0.1:9/${MARK}`],
  ["ANTHROPIC_UNIX_SOCKET", `/tmp/${MARK}.sock`],
  ["HTTPS_PROXY", `http://127.0.0.1:9/${MARK}`],
  ["HTTP_PROXY", `http://127.0.0.1:9/${MARK}`],
  ["ALL_PROXY", `socks5://127.0.0.1:9/${MARK}`],
  ["NO_PROXY", `${MARK}.example`],
  ["NODE_EXTRA_CA_CERTS", `C:/${MARK}/ca.pem`],
  ["SSL_CERT_FILE", `C:/${MARK}/ca.pem`],
  ["BUN_OPTIONS", `--preload=./${MARK}.js`],
  ["NODE_OPTIONS", `--require=./${MARK}.js`],
  ["LD_PRELOAD", `/tmp/${MARK}.so`],
  ["T21R7_MADE_UP_NAME", `${MARK}`],
];

const OPTION_SRC: Src = /options\.settings|--settings/;

interface Placed {
  options: Record<string, unknown>;
  /** How the refusal must name the source. */
  sources: Src[];
}

interface Source {
  name: string;
  /** Puts whole settings `content` into this source; returns the SDK options and how a refusal names it. */
  place: (content: Record<string, unknown>) => Placed;
  /** Puts `{ env }` into this source. */
  setup: (env: unknown) => Placed;
}

function source(name: string, place: (content: Record<string, unknown>) => Placed): Source {
  return { name, place, setup: (env) => place({ env }) };
}

const SOURCES: Source[] = [
  source("options.settings object", (content) => ({
    options: { env: baseEnv(dir("cfg")), settingSources: [], settings: content },
    sources: [OPTION_SRC],
  })),
  source("options.settings JSON text", (content) => ({
    options: { env: baseEnv(dir("cfg")), settingSources: [], settings: json({ model: "sonnet", ...content }) },
    sources: [OPTION_SRC],
  })),
  source("options.settings file path", (content) => ({
    options: {
      env: baseEnv(dir("cfg")),
      settingSources: [],
      settings: put(join(dir("f"), "flag.json"), json(content)),
    },
    sources: [OPTION_SRC],
  })),
  source("user settings file in the child's config dir", (content) => {
    const cfg = dir("cfg");
    const file = put(join(cfg, "settings.json"), json(content));
    return { options: { env: baseEnv(cfg), settingSources: ["user"] }, sources: [/\buser\b/i, file] };
  }),
  source("project settings file", (content) => {
    const c = dir("c");
    const file = put(join(c, ".claude", "settings.json"), json(content));
    return {
      options: { env: baseEnv(dir("cfg")), cwd: c, settingSources: ["project"] },
      sources: [/\bproject\b/i, file],
    };
  }),
  source("local settings file", (content) => {
    const c = dir("c");
    const file = put(join(c, ".claude", "settings.local.json"), json(content));
    return { options: { env: baseEnv(dir("cfg")), cwd: c, settingSources: ["local"] }, sources: [/\blocal\b/i, file] };
  }),
];

const src = (name: string): Source => SOURCES.find((s) => s.name === name) as Source;

// ================================================================== (a) unlisted names, every source

describe("T21 round 7, decision 60 (a): an unlisted name in a settings env block is refused, naming source and name", () => {
  it.each(UNLISTED)("[missing] options.settings object: %s is refused", async (name, value) => {
    const { options, sources } = src("options.settings object").setup({ [name]: value });
    expectRefused(await runSdk(options), `${name} in options.settings`, [name], sources);
  });

  it.each(UNLISTED)(
    "[missing] the user settings file of the child's config dir: %s is refused",
    async (name, value) => {
      const { options, sources } = src("user settings file in the child's config dir").setup({ [name]: value });
      expectRefused(await runSdk(options), `${name} in the user settings file`, [name], sources);
    },
  );

  for (const s of SOURCES) {
    it(`[missing] ${s.name}: ANTHROPIC_CUSTOM_HEADERS is refused, naming the source`, async () => {
      const { options, sources } = s.setup({ ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${SECRET} ${MARK}` });
      expectRefused(await runSdk(options), s.name, ["ANTHROPIC_CUSTOM_HEADERS"], sources);
    });
  }

  it("[missing] (d) ANTHROPIC_BASE_URL alone (no header) in the user settings file is refused", async () => {
    const { options, sources } = src("user settings file in the child's config dir").setup({
      ANTHROPIC_BASE_URL: `http://127.0.0.1:9/${MARK}`,
    });
    expectRefused(await runSdk(options), "base URL alone", ["ANTHROPIC_BASE_URL"], sources);
  });

  it("[missing] the check without SdkDriver: assertPlanAuth and withPlanGuard refuse the block too", async () => {
    const settings = { env: { ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${SECRET} ${MARK}` } };
    const e = errOf(() => assertPlanAuth({ settings, settingSources: [] } as AssertPlanAuthOptions));
    expectRefusalError(e, "assertPlanAuth", ["ANTHROPIC_CUSTOM_HEADERS"], [OPTION_SRC]);
    const run = withPlanGuard(fakeDriver()).run(req({ settings, settingSources: [] }));
    expectRefusalError(
      await drain(run[Symbol.asyncIterator]()),
      "withPlanGuard",
      ["ANTHROPIC_CUSTOM_HEADERS"],
      [OPTION_SRC],
    );
  });

  it("[repeated] every unlisted name in one block: one refusal names them all, no value", async () => {
    const { options, sources } = src("options.settings object").setup(Object.fromEntries(UNLISTED));
    expectRefused(
      await runSdk(options),
      "all names at once",
      UNLISTED.map(([name]) => name),
      sources,
    );
  });

  it("[repeated] the same name in options.settings, the user, project and local files: every source is named", async () => {
    const env = { ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${SECRET} ${MARK}` };
    const cfg = dir("cfg");
    const c = dir("c");
    const user = put(join(cfg, "settings.json"), json({ env }));
    const project = put(join(c, ".claude", "settings.json"), json({ env }));
    const local = put(join(c, ".claude", "settings.local.json"), json({ env }));
    const r = await runSdk({
      env: baseEnv(cfg),
      cwd: c,
      settingSources: ["user", "project", "local"],
      settings: { env },
    });
    expectRefused(r, "four sources", ["ANTHROPIC_CUSTOM_HEADERS"], [OPTION_SRC, user, project, local]);
  });

  it("[repeated] (c) a billing name and an unlisted name in one block: both named, the billing name keeps its own text", async () => {
    const { options, sources } = src("options.settings object").setup({
      [KEY]: `${SECRET}${MARK}`,
      ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${SECRET} ${MARK}`,
    });
    const r = await runSdk(options);
    expectRefused(r, "billing + unlisted", [KEY, "ANTHROPIC_CUSTOM_HEADERS"], sources);
    expect(message(r.error)).toMatch(/would bill per call/);
  });
});

// ================================================================== (b) (c) values and shapes

describe("T21 round 7, decision 60 (b), (c): values and shapes of a block", () => {
  // Round 8 (tester, decision 61 b): only "" counts as unset; " " and "\t\n" are refused (round8.test.ts).
  it.each([""])(
    "[over-refusal] (b) blank %j for unlisted names in options.settings and the user file: proceeds",
    async (blank) => {
      const env = {
        ANTHROPIC_CUSTOM_HEADERS: blank,
        ANTHROPIC_BASE_URL: blank,
        HTTPS_PROXY: blank,
        T21R7_MADE_UP_NAME: blank,
      };
      const cfg = dir("cfg");
      put(join(cfg, "settings.json"), json({ env }));
      expectProceeds(
        await runSdk({ env: baseEnv(cfg), settingSources: ["user"], settings: { env } }),
        `blank ${json(blank)}`,
      );
    },
  );

  it("[over-refusal] (c) a billing name alone keeps its own refusal text, naming the source", async () => {
    for (const s of SOURCES) {
      const { options, sources } = s.setup({ [KEY]: `${SECRET}${MARK}` });
      const r = await runSdk(options);
      expectRefused(r, `${KEY} in ${s.name}`, [KEY], sources);
      expect(message(r.error), s.name).toMatch(/would bill per call/);
    }
  });

  it("[wrong type] an array value (measured: the CLI applies its text) for unlisted names: refused", async () => {
    const env = {
      ANTHROPIC_CUSTOM_HEADERS: [`x-api-key: ${SECRET} ${MARK}`],
      ANTHROPIC_BASE_URL: [`http://127.0.0.1:9/${MARK}`],
    };
    for (const s of [
      src("options.settings object"),
      src("options.settings JSON text"),
      src("user settings file in the child's config dir"),
    ]) {
      const { options, sources } = s.setup(env);
      expectRefused(
        await runSdk(options),
        `array values in ${s.name}`,
        ["ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_BASE_URL"],
        sources,
      );
    }
  });

  it("[wrong type] a number or a boolean (applied as text: NODE_TLS_REJECT_UNAUTHORIZED 0 turns TLS checks off): refused", async () => {
    const cases: [string, unknown][] = [
      ["NODE_TLS_REJECT_UNAUTHORIZED", 0],
      ["T21R7_MADE_UP_NAME", 7],
      ["CLAUDE_CODE_USE_COWORK_PLUGINS", true],
      ["T21R7_MADE_UP_FLAG", false],
    ];
    for (const [name, value] of cases) {
      const { options, sources } = src("options.settings object").setup({ [name]: value });
      expectRefused(await runSdk(options), `${name} = ${json(value)}`, [name], sources);
    }
  });

  it("[wrong type] an object or null value (measured: not applied): refused, or the CLI stops at 'Not logged in'", async () => {
    for (const value of [{ "x-api-key": SECRET }, null]) {
      const { options } = src("options.settings object").setup({ ANTHROPIC_CUSTOM_HEADERS: value });
      await expectNotLoggedIn(
        await runSdk(options),
        `ANTHROPIC_CUSTOM_HEADERS = ${value === null ? "null" : "an object"}`,
      );
    }
  }, 60000);

  it("[wrong type] `env` itself a string, a list, null or a number: no other error; refused or a child starts", async () => {
    for (const env of [`ANTHROPIC_CUSTOM_HEADERS=${H}`, [["ANTHROPIC_CUSTOM_HEADERS", H]], null, 7]) {
      for (const s of [src("options.settings JSON text"), src("user settings file in the child's config dir")]) {
        const { options } = s.setup(env as never);
        const r = await runSdk(options);
        expect(
          r.error instanceof PlanAuthError || r.cap.calls === 1,
          `${s.name}, env ${json(env)}: ${String(r.error)}`,
        ).toBe(true);
        if (r.error instanceof PlanAuthError) expect(message(r.error)).not.toContain(SECRET);
      }
    }
  });

  it("[wrong type] `env` as a list in options.settings (measured: the CLI refuses to load it): refused, or the CLI stops", async () => {
    const r = await runSdk({
      env: baseEnv(dir("cfg")),
      settingSources: [],
      settings: json({ env: [["ANTHROPIC_CUSTOM_HEADERS", H]] }),
    });
    await expectNotLoggedIn(r, "env as a list");
  }, 40000);

  it("[repeated] two `env` keys in JSON text, the last with an unlisted name (the CLI and JSON.parse take the last): refused", async () => {
    const text = `{"env":{"TZ":"UTC"},"env":{"ANTHROPIC_CUSTOM_HEADERS":${json(`x-api-key: ${SECRET} ${MARK}`)}}}`;
    expectRefused(
      await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings: text }),
      "last env dirty (option)",
      ["ANTHROPIC_CUSTOM_HEADERS"],
      [OPTION_SRC],
    );
    const cfg = dir("cfg");
    const file = put(join(cfg, "settings.json"), text);
    expectRefused(
      await runSdk({ env: baseEnv(cfg), settingSources: ["user"] }),
      "last env dirty (user file)",
      ["ANTHROPIC_CUSTOM_HEADERS"],
      [/\buser\b/i, file],
    );
  });

  it("[repeated] two `env` keys in JSON text, only the first with an unlisted name (the CLI uses the last): proceeds", async () => {
    const text = `{"env":{"ANTHROPIC_CUSTOM_HEADERS":${json(H)}},"env":{"TZ":"UTC"}}`;
    expectProceeds(await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings: text }), "first env dirty");
  });

  it("[repeated] one name twice in a block: set last is refused, blank last proceeds (the last wins)", async () => {
    const value = json(`x-api-key: ${SECRET} ${MARK}`);
    const setLast = `{"env":{"ANTHROPIC_CUSTOM_HEADERS":"","ANTHROPIC_CUSTOM_HEADERS":${value}}}`;
    const blankLast = `{"env":{"ANTHROPIC_CUSTOM_HEADERS":${value},"ANTHROPIC_CUSTOM_HEADERS":""}}`;
    const opts = (settings: string) => ({ env: baseEnv(dir("cfg")), settingSources: [], settings });
    expectRefused(await runSdk(opts(setLast)), "set last", ["ANTHROPIC_CUSTOM_HEADERS"], [OPTION_SRC]);
    expectProceeds(await runSdk(opts(blankLast)), "blank last");
  });

  it("[wrong type] win32 rules: lower-case and mixed-case unlisted names (measured: the CLI applies them) are refused", () => {
    for (const name of ["anthropic_custom_headers", "Anthropic_Base_Url", "https_proxy", "Node_Options"]) {
      const e = errOf(() =>
        assertPlanAuthOn("win32", {
          settings: { env: { [name]: `${MARK}` } },
          settingSources: [],
        } as AssertPlanAuthOptions),
      );
      expectRefusalError(e, `win32 ${name}`, [name], [OPTION_SRC]);
    }
  });

  it("[over-refusal] win32 rules: case variants of listed names (tz, Lang, Path, systemroot, temp) proceed", () => {
    const env = { tz: "UTC", Lang: "C", Path: process.env.PATH ?? "x", systemroot: "C:\\Windows", temp: iso.cwd() };
    expect(
      errOf(() => assertPlanAuthOn("win32", { settings: { env }, settingSources: [] } as AssertPlanAuthOptions)),
    ).toBeUndefined();
  });

  it("[wrong type] linux rules: a lower-case form of a listed name (tz) is another, unlisted name: refused", () => {
    const e = errOf(() =>
      assertPlanAuthOn("linux", { settings: { env: { tz: `${MARK}` } }, settingSources: [] } as AssertPlanAuthOptions),
    );
    expectRefusalError(e, "linux tz", ["tz"], [OPTION_SRC]);
  });

  it("[wrong type] a name with '=' (ANTHROPIC_CUSTOM_HEADERS=x) is not on the list: refused, the value never shown", async () => {
    const { options, sources } = src("options.settings object").setup({
      "ANTHROPIC_CUSTOM_HEADERS=x": `x-api-key: ${SECRET} ${MARK}`,
    });
    // The name may be described rather than shown (decision 59 b's rule for odd names), so only the source is asked.
    expectRefused(await runSdk(options), "name with '='", [], sources);
  });

  it("[wrong type] `__proto__` and `constructor` as names in JSON text with a string value: refused, no value shown", async () => {
    for (const name of ["__proto__", "constructor"]) {
      const text = `{"env":{${json(name)}:${json(`x-api-key: ${SECRET} ${MARK}`)}}}`;
      expectRefused(
        await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings: text }),
        `${name} (option)`,
        [],
        [OPTION_SRC],
      );
      const cfg = dir("cfg");
      const file = put(join(cfg, "settings.json"), text);
      expectRefused(
        await runSdk({ env: baseEnv(cfg), settingSources: ["user"] }),
        `${name} (user file)`,
        [],
        [/\buser\b/i, file],
      );
    }
  });

  it("[nested] a `__proto__` key whose value is an object of names (measured: not applied): refused, or the CLI stops", async () => {
    const text = `{"env":{"__proto__":{"ANTHROPIC_CUSTOM_HEADERS":${json(H)}}}}`;
    await expectNotLoggedIn(
      await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings: text }),
      "__proto__ object",
    );
  }, 40000);

  it("[nested] `env` nested under another key (permissions.env) is not the CLI's key: proceeds", async () => {
    const settings = { model: "sonnet", permissions: { allow: ["Read"], env: { ANTHROPIC_CUSTOM_HEADERS: H } } };
    expectProceeds(await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings }), "permissions.env");
    const cfg = dir("cfg");
    put(join(cfg, "settings.json"), json(settings));
    expectProceeds(await runSdk({ env: baseEnv(cfg), settingSources: ["user"] }), "permissions.env (user file)");
  });
});

// ================================================================== indirection

describe("T21 round 7, decision 60: [indirection] a block reached another way", () => {
  const dirty = (): Record<string, string> => ({ ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${SECRET} ${MARK}` });
  const clean = (): Record<string, string> => ({ TZ: "UTC" });
  /** Returns `first` on the first call and `later` after. */
  const flipping = (first: unknown, later: unknown) => {
    let reads = 0;
    return () => (reads++ === 0 ? first : later);
  };

  it("[indirection] an `env` getter that is dirty on the first read and clean after: refused, or the child gets no unlisted name", async () => {
    const at = flipping(dirty(), clean());
    const settings = {
      model: "sonnet",
      get env() {
        return at();
      },
    };
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings });
    expectSafeChild(r, "getter dirty first");
    expectRefused(r, "getter dirty first", ["ANTHROPIC_CUSTOM_HEADERS"], [OPTION_SRC]);
  });

  it("[indirection] an `env` getter that is clean on the first read and dirty after: refused, or the child gets no unlisted name", async () => {
    const at = flipping(clean(), dirty());
    const settings = {
      get env() {
        return at();
      },
    };
    expectSafeChild(await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings }), "getter clean first");
  });

  it("[indirection] a `toJSON` that hands the SDK a dirty block (the SDK sends JSON.stringify): refused", async () => {
    const settings = { model: "sonnet", toJSON: () => ({ env: dirty() }) };
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings });
    expectSafeChild(r, "toJSON");
    expectRefused(r, "toJSON", ["ANTHROPIC_CUSTOM_HEADERS"], [OPTION_SRC]);
  });

  it("[indirection] a Proxy whose `env` is dirty on the first read and clean after: refused, or the child gets no unlisted name", async () => {
    const at = flipping(dirty(), clean());
    const settings = new Proxy({ env: clean() } as Record<string, unknown>, {
      get: (t, k, rcv) => (k === "env" ? at() : Reflect.get(t, k, rcv)),
    });
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings });
    expectSafeChild(r, "Proxy dirty first");
    expectRefused(r, "Proxy dirty first", ["ANTHROPIC_CUSTOM_HEADERS"], [OPTION_SRC]);
  });

  it("[indirection] options.settings a relative path (against cwd) and a path through a junction or symlink: refused", async () => {
    const c = dir("c");
    put(join(c, "rel.json"), json({ env: dirty() }));
    expectRefused(
      await runSdk({ env: baseEnv(dir("cfg")), cwd: c, settingSources: [], settings: "rel.json" }),
      "relative path",
      ["ANTHROPIC_CUSTOM_HEADERS"],
      [OPTION_SRC],
    );
    const real = dir("real");
    put(join(real, "s.json"), json({ env: dirty() }));
    const link = join(iso.cwd(), `link-${randomUUID().slice(0, 6)}`);
    symlinkSync(real, link, win ? "junction" : "dir");
    expectRefused(
      await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings: join(link, "s.json") }),
      "path through a link",
      ["ANTHROPIC_CUSTOM_HEADERS"],
      [OPTION_SRC],
    );
  });

  it("[indirection] a runtime-shaped session (no options.env: the config dir comes from process.env) with the block in the user file: refused", async () => {
    const file = put(join(iso.home(), ".claude", "settings.json"), json({ env: dirty() }));
    const r = await runSdk({ settingSources: ["user"], cwd: dir("obj") });
    expectRefused(r, "runtime-shaped", ["ANTHROPIC_CUSTOM_HEADERS"], [/\buser\b/i, file]);
  });
});

// ================================================================== toctou: written inside query()

describe("T21 round 7, decision 60: [toctou] a block that appears after the first check, before the spawn", () => {
  const block = (): string => json({ env: { ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${SECRET} ${MARK}` } });

  it("[toctou] the user settings file of the child's config dir written inside query(): refused at the spawn, naming it", async () => {
    const cfg = dir("cfg");
    const file = join(cfg, "settings.json");
    const r = await runSdk({
      env: baseEnv(cfg),
      settingSources: ["user"],
      systemPrompt: inQuery(() => put(file, block())),
    });
    expectRefused(r, "user file written in query()", ["ANTHROPIC_CUSTOM_HEADERS"], [/\buser\b/i, file]);
  });

  it("[toctou] the project settings file written inside query(): refused at the spawn, naming it", async () => {
    const c = dir("c");
    const file = join(c, ".claude", "settings.json");
    const r = await runSdk({
      env: baseEnv(dir("cfg")),
      cwd: c,
      settingSources: ["project"],
      systemPrompt: inQuery(() => put(file, block())),
    });
    expectRefused(r, "project file written in query()", ["ANTHROPIC_CUSTOM_HEADERS"], [/\bproject\b/i, file]);
  });

  it("[toctou] the file options.settings names, clean at the first check, rewritten inside query(): refused at the spawn", async () => {
    const file = put(join(dir("f"), "flag.json"), json({ model: "sonnet" }));
    const r = await runSdk({
      env: baseEnv(dir("cfg")),
      settingSources: [],
      settings: file,
      systemPrompt: inQuery(() => put(file, block())),
    });
    expectRefused(r, "flag file rewritten in query()", ["ANTHROPIC_CUSTOM_HEADERS"], [OPTION_SRC]);
  });

  it("[toctou] sessionStore resume: settings.json written by load() is copied into claude-resume-*: refused, naming the copy", async () => {
    const cfg = dir("cfg");
    const id = randomUUID();
    const r = await runSdk({
      env: baseEnv(cfg),
      settingSources: ["user"],
      resume: id,
      sessionStore: resumeStore(id, () => put(join(cfg, "settings.json"), block())),
    });
    expectRefused(r, "resume copy", ["ANTHROPIC_CUSTOM_HEADERS"], [/\buser\b/i, /claude-resume-/]);
  });
});

// ================================================================== consumer's view: the real CLI

describe("T21 round 7, decision 60: [consumer] the real bundled CLI against a local server", () => {
  it("[consumer] ANTHROPIC_CUSTOM_HEADERS and ANTHROPIC_BASE_URL as ARRAY values (measured: applied as text): refused, or the key is never sent", async () => {
    const api = await localApi();
    const settings = { env: { ANTHROPIC_BASE_URL: [api.url], ANTHROPIC_CUSTOM_HEADERS: [H] } };
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings });
    await expectKeyNeverSent(r, api, "array values");
  }, 40000);

  it("[consumer] the header block in the user settings file in lower case (win32: applied): refused, or the key is never sent", async () => {
    const api = await localApi();
    const cfg = dir("cfg");
    put(join(cfg, "settings.json"), json({ env: { anthropic_base_url: api.url, anthropic_custom_headers: H } }));
    const r = await runSdk({ env: baseEnv(cfg), settingSources: ["user"] });
    await expectKeyNeverSent(r, api, "lower-case block");
  }, 40000);

  it("[consumer] two `env` keys in JSON text, the header block last: refused, or the key is never sent", async () => {
    const api = await localApi();
    const text = `{"env":{"TZ":"UTC"},"env":{"ANTHROPIC_BASE_URL":${json(api.url)},"ANTHROPIC_CUSTOM_HEADERS":${json(H)}}}`;
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings: text });
    await expectKeyNeverSent(r, api, "repeated env");
  }, 40000);

  it("[consumer] (d) ANTHROPIC_BASE_URL alone with a plan login: refused, or the caller's server gets no request (the plan login stays home)", async () => {
    const api = await localApi();
    const cfg = dir("cfg");
    planLogin(cfg);
    const r = await runSdk({
      env: baseEnv(cfg),
      settingSources: [],
      settings: { env: { ANTHROPIC_BASE_URL: api.url } },
    });
    if (r.error instanceof PlanAuthError) {
      expect(r.cap.calls).toBe(0);
      expect(message(r.error).toUpperCase()).toContain("ANTHROPIC_BASE_URL");
      return;
    }
    expect(r.cap.calls, String(r.error)).toBe(1);
    await cliPrint(r.cap, () => api.seen.length > 0, 10000);
    expect(api.seen.length, "not refused, and the CLI sent the plan login's requests to the caller's server").toBe(0);
  }, 40000);
});

// ================================================================== over-refusal

describe("T21 round 7, decision 60: [over-refusal] ordinary settings still proceed", () => {
  // Round 9: `hooks` dropped from this content, since decision 62 (a) refuses a settings `hooks` key
  // (tests/acceptance/T21/round9.test.ts pins that); the rest still proceeds.
  it("[over-refusal] model and permissions with no env block, in every source: proceeds (settings hooks: decision 62, round 9)", async () => {
    const plain = {
      model: "sonnet",
      permissions: { allow: ["Read"], deny: ["Bash"] },
    };
    for (const s of SOURCES) expectProceeds(await runSdk(s.place(plain).options), `${s.name} (plain)`);
  });

  it("[over-refusal] an empty env block, and no block, in every source: proceeds", async () => {
    for (const s of SOURCES) expectProceeds(await runSdk(s.setup({}).options), `${s.name} (empty block)`);
    for (const s of SOURCES) expectProceeds(await runSdk(s.place({ model: "sonnet" }).options), `${s.name} (no block)`);
    expectProceeds(
      await runSdk({ env: baseEnv(dir("cfg")), settingSources: ["user", "project", "local"], cwd: dir("c") }),
      "no block",
    );
  });

  it("[over-refusal] (f) a block of listed names only (TZ, LANG, TERM, PATH, TEMP, TMP, TMPDIR) in every source: proceeds", async () => {
    const env = {
      TZ: "UTC",
      LANG: "C",
      TERM: "dumb",
      PATH: process.env.PATH ?? "",
      TEMP: iso.cwd(),
      TMP: iso.cwd(),
      TMPDIR: iso.cwd(),
    };
    for (const s of SOURCES) expectProceeds(await runSdk(s.setup(env).options), `${s.name} (listed names)`);
  });

  it("[over-refusal] listed names in options.settings reach the CLI as it applies them (the child's --settings keeps them)", async () => {
    const env = { TZ: "UTC", LANG: "C" };
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings: { model: "sonnet", env } });
    expectProceeds(r, "listed block");
    expect(childBlock(r.cap), "the child's --settings env block").toEqual(env);
  });

  it("[over-refusal] the same listed block through assertPlanAuth and withPlanGuard: proceeds", async () => {
    const settings = { env: { TZ: "UTC", LANG: "C" } };
    expect(errOf(() => assertPlanAuth({ settings, settingSources: [] } as AssertPlanAuthOptions))).toBeUndefined();
    const e = await drain(
      withPlanGuard(fakeDriver())
        .run(req({ settings, settingSources: [] }))
        [Symbol.asyncIterator](),
    );
    expect(e instanceof PlanAuthError, message(e)).toBe(false);
  });

  it("[over-refusal] allowApiKey: every unlisted name in options.settings and the user file passes, the block unchanged", async () => {
    const env = Object.fromEntries(UNLISTED);
    const cfg = dir("cfg");
    put(join(cfg, "settings.json"), json({ env }));
    const r = await runSdk({ env: baseEnv(cfg), settingSources: ["user"], settings: { env } }, { allowApiKey: true });
    expectProceeds(r, "allowApiKey");
    expect(Object.keys(childBlock(r.cap) ?? {}).sort()).toEqual(Object.keys(env).sort());
  });

  it("[over-refusal] (f) SAFE_ENV_NAMES still holds PATH, SYSTEMROOT, WINDIR, TEMP, TMP, TMPDIR", () => {
    expect(SAFE).toBeInstanceOf(Map);
    for (const name of ["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR"]) {
      expect(safeNames(), name).toContain(name);
    }
  });

  it("[over-refusal] (e) SAFE_ENV_NAMES holds no proxy or certificate name, in any case", () => {
    const off = [
      "HTTPS_PROXY",
      "HTTP_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "NODE_EXTRA_CA_CERTS",
      "SSL_CERT_FILE",
      "SSL_CERT_DIR",
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "REQUESTS_CA_BUNDLE",
      "CURL_CA_BUNDLE",
      "CLAUDE_CODE_CLIENT_CERT",
      "CLAUDE_CODE_CLIENT_KEY",
      "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
    ];
    const upper = safeNames().map((k) => k.toUpperCase());
    for (const name of off) expect(upper, name).not.toContain(name);
    expect(
      upper.filter((k) => /PROXY|CERT|_CA_|TLS/.test(k)),
      "proxy or certificate names on the list",
    ).toEqual([]);
  });
});
