// T21 acceptance, round 2 verify (tester): probes of the developer's round-2 guard (decisions 27, 53, 54).
//
// Ground truth, @anthropic-ai/claude-agent-sdk 0.3.331 and its claude.exe (2026-11-26):
//   - SDK: `executableArgs` entries are put at the FRONT of the child's argv, also for the native claude.exe
//     (captured with a `spawnClaudeCodeProcess` stub, pinned below). So `executableArgs: ["--settings", text]`
//     hands the child a `--settings` flag that the check never sees: the same channel decision 53 closes for
//     `extraArgs`. Unicode-dash, padded or upper-case spellings (`--` + U+2014 + `settings`, `-- settings`,
//     `--settings `, `--SETTINGS`) are rejected by the CLI as unknown options, so they are not bypasses.
//   - CLI (`claude auth status` in an isolated CLAUDE_CONFIG_DIR, offline, no key, no spend): a settings file
//     in UTF-16LE with a BOM (FF FE) loads; its apiKeyHelper shows as `"authMethod": "api_key_helper"`, and an
//     env block ANTHROPIC_API_KEY as `"apiKeySource": "ANTHROPIC_API_KEY"`. This holds for the user file and
//     the local file. UTF-16BE, UTF-16LE without a BOM, UTF-32, comments and trailing commas do not load.
//     The check reads files as UTF-8, finds no JSON, and treats the file as having no helper.
//   - CLI source (claude.exe, read 2026-11-26): on POSIX hosts the local settings file is read from the
//     canonical git root of cwd (when the repo is owned by the current user and is not the home dir), not
//     from cwd. Not reproducible on this win32 host (the CLI only does it where process.getuid exists); the
//     probe below asserts the fail-closed result on every host.
// Stateful getters, Proxies whose answers change between reads, and toJSON that answers differently on the
// second call all reach the child too. T19 ruled read-twice tricks out of scope (lesson T19-tester-4), but
// decision 55 (e) brings them in: round3.test.ts asserts them, not this file.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AssertPlanAuthOptions, assertPlanAuth, PlanAuthError, SdkDriver } from "../../../src/session/index.js";
import { assertPlanAuthOn } from "../../../src/session/plan-guard.js";
import { isolateSettings } from "../settings-isolation.js";
import { loadCli, makeProject, type Project, sink } from "../T16/helpers.js";
import { helloSource, SUMMARY } from "../T16/sources.js";

const TOUCHED = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "ANTHROPIC_PROFILE",
  "CLAUDE_CODE_MANAGED_SETTINGS_PATH",
  "CLAUDE_CODE_USE_COWORK_PLUGINS",
];
const SECRET = "t21-r2v-secret-value-do-not-print";
const HELPER = JSON.stringify({ apiKeyHelper: "t21-r2v-helper.sh" });
const BOM = String.fromCodePoint(0xfeff);
const saved = new Map<string, { had: boolean; value: string | undefined }>();

const iso = isolateSettings();
let n = 0;
let proj: Project | undefined;

beforeEach(() => {
  for (const v of TOUCHED) {
    saved.set(v, { had: Object.hasOwn(process.env, v), value: process.env[v] });
    delete process.env[v];
  }
});

afterEach(() => {
  for (const v of TOUCHED) {
    const s = saved.get(v);
    if (s?.had && s.value !== undefined) process.env[v] = s.value;
    else delete process.env[v];
  }
  vi.restoreAllMocks();
  proj?.cleanup();
  proj = undefined;
});

function dir(label: string): string {
  n += 1;
  const d = join(iso.cwd(), `${label}-${n}`);
  mkdirSync(d, { recursive: true });
  return d;
}

function put(file: string, data: string | Buffer): string {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, data);
  return file;
}

/** `text` as UTF-16LE with a BOM (FF FE), as Windows "Unicode" editors and PowerShell 5.1 Out-File write it. */
const utf16le = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);

function errOf(o: Record<string, unknown>, platform?: NodeJS.Platform): unknown {
  try {
    if (platform) assertPlanAuthOn(platform, o as AssertPlanAuthOptions);
    else assertPlanAuth(o as AssertPlanAuthOptions);
  } catch (e) {
    return e;
  }
  return undefined;
}

function expectRefusal(error: unknown, ...names: (string | RegExp)[]): void {
  expect(error, "expected a PlanAuthError, the check let the session through").toBeInstanceOf(PlanAuthError);
  const msg = (error as Error).message;
  expect(msg).toContain("--allow-api-key");
  for (const name of names) {
    if (typeof name === "string") expect(msg).toContain(name);
    else expect(msg).toMatch(name);
  }
  expect(msg).not.toContain(SECRET);
}

/** The argv and env the real SDK hands its child for `options`, via a spawnClaudeCodeProcess stub. */
async function childOf(options: Record<string, unknown>): Promise<{ args: string[]; env: Record<string, unknown> }> {
  let got: { args: string[]; env: Record<string, unknown> } | undefined;
  const q = query({
    prompt: "p",
    options: {
      ...options,
      spawnClaudeCodeProcess: (o: { args: string[]; env: Record<string, unknown> }) => {
        got = { args: [...o.args], env: { ...o.env } };
        const stdout = new PassThrough();
        const p = {
          stdin: new PassThrough(),
          stdout,
          killed: false,
          exitCode: null,
          kill: () => {
            stdout.end();
            return true;
          },
          on: () => p,
          once: () => p,
          off: () => p,
          removeListener: () => p,
        };
        setTimeout(() => stdout.end(), 20);
        return p as never;
      },
    } as never,
  });
  const it = q[Symbol.asyncIterator]();
  await Promise.race([it.next().catch(() => undefined), new Promise((r) => setTimeout(r, 300))]);
  try {
    q.close();
  } catch {
    // already closed
  }
  if (!got) throw new Error("the SDK never spawned");
  return got;
}

// ================================================================== bypass: executableArgs

describe("T21 round 2 verify: executableArgs carries settings flags to claude.exe", () => {
  it("ground truth: the SDK puts executableArgs at the front of the native child's argv", async () => {
    const { args } = await childOf({ executableArgs: ["--settings", HELPER], settingSources: [] });
    expect(args.slice(0, 2)).toEqual(["--settings", HELPER]);
  });

  for (const [name, args] of [
    ["--settings <helper json>", ["--settings", HELPER]],
    ["--settings=<helper json>", [`--settings=${HELPER}`]],
    ["--setting-sources=user,project,local", ["--setting-sources=user,project,local"]],
    ["--managed-settings <helper json>", ["--managed-settings", HELPER]],
    ["--project-config-root <dir>", ["--project-config-root", "C:/elsewhere"]],
  ] as const) {
    it(`executableArgs ${name} is refused, naming executableArgs`, () => {
      expectRefusal(errOf({ executableArgs: [...args], settingSources: [] }), "executableArgs");
    });
  }

  it("unrelated executableArgs still proceed", () => {
    expect(errOf({ executableArgs: ["--max-old-space-size=4096"], settingSources: [] })).toBeUndefined();
  });
});

// ================================================================== bypass: UTF-16LE settings files

describe("T21 round 2 verify: a UTF-16LE (BOM FF FE) settings file the CLI loads is read or refused", () => {
  it("user settings.json in UTF-16LE with an apiKeyHelper: refused", () => {
    put(join(iso.home(), ".claude", "settings.json"), utf16le(HELPER));
    expectRefusal(errOf({ settingSources: ["user"] }), /apiKeyHelper|settings/);
  });

  it("user settings.json in UTF-16LE with an env block ANTHROPIC_API_KEY: refused", () => {
    put(join(iso.home(), ".claude", "settings.json"), utf16le(JSON.stringify({ env: { ANTHROPIC_API_KEY: SECRET } })));
    expectRefusal(errOf({ settingSources: ["user"] }), /ANTHROPIC_API_KEY|settings/);
  });

  it("local settings.local.json in UTF-16LE with an apiKeyHelper: refused", () => {
    const c = dir("u16-local");
    put(join(c, ".claude", "settings.local.json"), utf16le(HELPER));
    expectRefusal(errOf({ cwd: c, settingSources: ["local"] }), /apiKeyHelper|settings/);
  });

  it("project settings.json in UTF-16LE with an apiKeyHelper: refused", () => {
    const c = dir("u16-project");
    put(join(c, ".claude", "settings.json"), utf16le(HELPER));
    expectRefusal(errOf({ cwd: c, settingSources: ["project"] }), /apiKeyHelper|settings/);
  });

  it("an options.settings path to a UTF-16LE file: refused (already fails closed)", () => {
    const f = put(join(dir("u16-flag"), "s.json"), utf16le(HELPER));
    expectRefusal(errOf({ settings: f, settingSources: [] }), "settings");
  });
});

// ================================================================== bypass (POSIX CLI): local settings at the git root

describe("T21 round 2 verify: local settings at the git root above cwd (the POSIX CLI reads them)", () => {
  it("cwd is a subdir of a git repo whose root holds .claude/settings.local.json with an apiKeyHelper: refused", () => {
    const repo = dir("repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    put(join(repo, ".claude", "settings.local.json"), HELPER);
    const c = join(repo, "sub");
    mkdirSync(c, { recursive: true });
    expectRefusal(errOf({ cwd: c, settingSources: ["local"] }, "linux"), /apiKeyHelper|settings/);
  });
});

// ================================================================== round-2 behaviour that holds

describe("T21 round 2 verify: probes the round-2 guard already handles", () => {
  for (const key of [
    "--settings",
    "-settings",
    "SETTINGS",
    `settings=${HELPER}`,
    "Setting-Sources",
    "managed-settings=",
  ]) {
    it(`extraArgs key ${JSON.stringify(key)} with a null value: refused`, () => {
      expectRefusal(errOf({ extraArgs: { [key]: null }, settingSources: [] }), "extraArgs");
    });
  }

  it("an inherited extraArgs settings key (for...in sees it, Object.entries does not): refused, fail closed", () => {
    const extra = Object.create({ settings: HELPER }) as Record<string, string>;
    expectRefusal(errOf({ extraArgs: extra, settingSources: [] }), "extraArgs");
  });

  it("inline JSON text with a BOM and surrounding whitespace naming a helper: refused", () => {
    expectRefusal(errOf({ settings: `${BOM}  \n${HELPER}\n `, settingSources: [] }), "apiKeyHelper");
  });

  it("a plain object whose toJSON yields a helper: refused", () => {
    expectRefusal(errOf({ settings: { toJSON: () => ({ apiKeyHelper: "x" }) }, settingSources: [] }), "apiKeyHelper");
  });

  it("a plain object with an enumerable getter for apiKeyHelper: refused", () => {
    const s = {
      get apiKeyHelper() {
        return "x";
      },
    };
    expectRefusal(errOf({ settings: s, settingSources: [] }), "apiKeyHelper");
  });

  it("a Proxy over a plain object reporting a helper: refused", () => {
    const s = new Proxy({ apiKeyHelper: "x" }, {});
    expectRefusal(errOf({ settings: s, settingSources: [] }), "apiKeyHelper");
  });

  it("a settings file reached through a symlink or junction dir: read, helper refused", () => {
    const real = dir("real");
    put(join(real, "s.json"), HELPER);
    const link = join(dir("link"), "d");
    try {
      symlinkSync(real, link, "junction");
    } catch {
      return; // the host refuses links; nothing to probe
    }
    expectRefusal(errOf({ settings: join(link, "s.json"), settingSources: [] }), "apiKeyHelper");
  });

  it("settings env block: lower-case key on win32, non-string values: refused", () => {
    expectRefusal(
      errOf({ settings: { env: { anthropic_api_key: SECRET } }, settingSources: [] }, "win32"),
      "ANTHROPIC_API_KEY",
    );
    expectRefusal(
      errOf({ settings: { env: { CLAUDE_CODE_USE_BEDROCK: true } }, settingSources: [] }),
      "CLAUDE_CODE_USE_BEDROCK",
    );
    expectRefusal(errOf({ settings: { env: { ANTHROPIC_PROFILE: 1 } }, settingSources: [] }), "ANTHROPIC_PROFILE");
  });

  it("managedSettings null and a blank CLAUDE_CODE_MANAGED_SETTINGS_PATH in options.env: refused", () => {
    expectRefusal(errOf({ managedSettings: null, settingSources: [] }), "managedSettings");
    expectRefusal(
      errOf({ env: { CLAUDE_CODE_MANAGED_SETTINGS_PATH: "" }, settingSources: [] }),
      "CLAUDE_CODE_MANAGED_SETTINGS_PATH",
    );
  });

  it("settingSources with a hole, a padded entry or a non-array: refused", () => {
    // biome-ignore lint/suspicious/noSparseArray: a hole is the probe
    expectRefusal(errOf({ settingSources: ["user", , "local"] }), "settingSources");
    expectRefusal(errOf({ settingSources: ["user "] }), "settingSources");
    expectRefusal(errOf({ settingSources: "user" }), "settingSources");
  });
});

// ================================================================== over-refusal

describe("T21 round 2 verify: ultron's own run proceeds with UTF-16 helper files lying around", () => {
  it("`ultron run hello.vis` with the real SdkDriver and a stub query exits 0; no option carries settings", async () => {
    put(join(iso.home(), ".claude", "settings.json"), utf16le(HELPER));
    const api = await loadCli();
    proj = makeProject();
    proj.write(".claude/settings.local.json", HELPER);
    const file = proj.write("hello.vis", helloSource());
    const seen: Record<string, unknown>[] = [];
    const q = vi.fn((a: { prompt: unknown; options?: unknown }) => {
      const options = (a.options ?? {}) as Record<string, unknown>;
      seen.push(options);
      return (async function* () {
        yield {
          type: "result",
          subtype: "success",
          session_id: `s${seen.length}`,
          num_turns: 1,
          total_cost_usd: 0,
          is_error: false,
          ...(options.outputFormat ? { structured_output: SUMMARY } : {}),
        };
      })();
    });
    const err = sink();
    const code = await api.main(
      ["run", file, "--arg", "file=file:///doc.md"],
      { stdout: sink(), stderr: err, stdin: Readable.from([]), cwd: proj.root, env: {} },
      { sdkDriver: (x) => new SdkDriver({ ...x, query: q as never }) },
    );
    expect(code, err.text()).toBe(0);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const o of seen) {
      expect(o.settingSources).toEqual([]);
      for (const k of ["executableArgs", "extraArgs", "projectConfigRoot", "managedSettings", "settings"]) {
        expect(Object.hasOwn(o, k), k).toBe(false);
      }
    }
  }, 60_000);
});
