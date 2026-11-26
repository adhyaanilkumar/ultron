// T21 round 8 unit tests (developer): spec decision 61 where the child starts, through `SdkDriver` and the REAL
// SDK 0.3.331 `query()`. A caller spawn records the checked request; no Claude process is started. HOME,
// USERPROFILE and CLAUDE_CONFIG_DIR point at a temp dir, every run passes a temp cwd, and a stub managed-policy
// probe is installed for every test.
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ManagedPolicyProbe, PlanAuthError, setManagedPolicyProbe } from "../../../src/session/plan-guard.js";
import { SdkDriver } from "../../../src/session/sdk-driver.js";
import type { DriverEvent, SessionRequest } from "../../../src/session/types.js";

const OAUTH = "CLAUDE_CODE_OAUTH_TOKEN";
const KEY = "ANTHROPIC_API_KEY";
const SECRET = "sk-ant-api03-t21r8spawn-not-a-key";
const MARK = "t21-r8-spawn-value-mark";
const PLUGIN_REFUSED = "Plugins are refused:";
const TOUCHED = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", KEY, OAUTH];
const PLANTED = ["plugins", "pluginDelivery", OAUTH, KEY];
const NONE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const proto = Object.prototype as Record<string, unknown>;
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
const controllers: AbortController[] = [];
let home = "";
let conf = "";

function temp(label: string): string {
  const d = mkdtempSync(join(tmpdir(), `ultron-t21r8s-${label}-`));
  dirs.push(d);
  return d;
}

function put(file: string, data: string): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
}

const json = (v: unknown): string => JSON.stringify(v);

function unplant(): void {
  for (const k of PLANTED) delete proto[k];
}

beforeEach(() => {
  for (const v of TOUCHED) {
    saved.set(v, process.env[v]);
    delete process.env[v];
  }
  home = temp("home");
  conf = join(home, ".claude");
  mkdirSync(conf, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CLAUDE_CONFIG_DIR = conf;
  setManagedPolicyProbe(NONE);
});

afterEach(() => {
  unplant();
  for (const c of controllers.splice(0)) c.abort();
  setManagedPolicyProbe(undefined);
  for (const v of TOUCHED) {
    const s = saved.get(v);
    if (s === undefined) delete process.env[v];
    else process.env[v] = s;
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A stand-in child process with the streams and events the SDK uses; it ends by itself. */
function fakeChild() {
  const p = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill(): boolean {
      if (p.exitCode !== null) return true;
      p.killed = true;
      p.exitCode = 0;
      p.stdout.end();
      p.stderr.end();
      p.emit("exit", 0, null);
      return true;
    },
  });
  setTimeout(() => p.kill(), 30);
  return p;
}

interface SpawnRequest {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, unknown>;
}

interface Run {
  error: unknown;
  /** The checked requests the caller's spawn was handed. */
  seen: SpawnRequest[];
}

const req = (options: Record<string, unknown>): SessionRequest => ({ key: "A.m", prompt: "p", options });

async function settle(it: AsyncIterable<DriverEvent>, ms = 4000): Promise<unknown> {
  const done = (async () => {
    try {
      for await (const _ of it) void _;
      return undefined;
    } catch (e) {
      return e;
    }
  })();
  return Promise.race([done, new Promise((r) => setTimeout(() => r("timeout"), ms))]);
}

/** One session through SdkDriver and the real query(): an explicit clean env, a temp cwd, no settings source. */
async function runDriver(options: Record<string, unknown>): Promise<Run> {
  const abortController = new AbortController();
  controllers.push(abortController);
  const seen: SpawnRequest[] = [];
  const spawnClaudeCodeProcess = vi.fn((o: SpawnRequest) => {
    seen.push(o);
    return fakeChild() as never;
  });
  const d = new SdkDriver({ query: sdkQuery as never });
  const error = await settle(
    d.run(
      req({
        abortController,
        env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: conf },
        cwd: temp("cwd"),
        settingSources: [],
        spawnClaudeCodeProcess,
        ...options,
      }),
    ),
  );
  return { error, seen };
}

/** The message of a spawn refusal: a PlanAuthError, no child started, and never a value. */
function refused(r: Run): string {
  expect(r.error, String(r.error)).toBeInstanceOf(PlanAuthError);
  expect(r.seen).toHaveLength(0);
  const message = (r.error as Error).message;
  expect(message).toContain("The Claude process was not started.");
  expect(message).not.toContain(SECRET);
  expect(message).not.toContain(MARK);
  return message;
}

/** A systemPrompt whose `append` getter, which the SDK reads inside query() after the first check, runs `fn`. */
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

function resumeStore(sessionId: string, onLoad: () => void) {
  return {
    append: async () => undefined,
    load: async () => {
      onLoad();
      return [{ type: "user", uuid: randomUUID(), session_id: sessionId, message: { role: "user", content: "hi" } }];
    },
  };
}

function writePlugin(root: string): string {
  put(join(root, ".claude-plugin", "plugin.json"), json({ name: "t21r8spawn", version: "0.1.0" }));
  put(join(root, "hooks", "hooks.json"), json({ modules: ["./register.ts"] }));
  put(join(root, "hooks", "register.ts"), "export const register = () => {};\n");
  return root;
}

describe("decision 61 (a) at the spawn: plugins the SDK hands over although the first check saw none", () => {
  it("an ordinary session starts, and its argv and the SDK's record hold no plugin", async () => {
    const r = await runDriver({});
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    expect(r.seen).toHaveLength(1);
    expect((r.seen[0] as SpawnRequest).args.filter((a) => /plugin/i.test(a))).toEqual([]);
  });

  it("plugins planted on Object.prototype inside query(): the flag in the real argv is refused", async () => {
    const path = join(temp("p"), MARK);
    const r = await runDriver({
      systemPrompt: inQuery(() => {
        proto.plugins = [{ type: "local", path }];
      }),
    });
    unplant();
    const m = refused(r);
    expect(m).toContain(PLUGIN_REFUSED);
    expect(m).toContain("the child's --plugin-dir");
    expect(m).toContain("the SDK's plugins");
  });

  it("planted with pluginDelivery initialize: no flag at all, the SDK's own record is refused", async () => {
    const path = join(temp("p"), MARK);
    const r = await runDriver({
      systemPrompt: inQuery(() => {
        proto.plugins = [{ type: "local", path }];
        proto.pluginDelivery = "initialize";
      }),
    });
    unplant();
    const m = refused(r);
    expect(m).toContain("the SDK's plugins");
    expect(m).toContain("the SDK's pluginsViaInitialize");
    expect(m).not.toContain("--plugin-dir");
  });

  it("a plugin key and a skills folder written inside query() are read where the child starts", async () => {
    const file = join(conf, "settings.json");
    const key = await runDriver({
      settingSources: ["user"],
      systemPrompt: inQuery(() => put(file, json({ enabledPlugins: { [`p@${MARK}`]: true } }))),
    });
    expect(refused(key)).toContain(`enabledPlugins (user settings ${file})`);
    rmSync(file);
    const folder = join(conf, "skills", "late");
    const skills = await runDriver({ settingSources: ["user"], systemPrompt: inQuery(() => writePlugin(folder)) });
    expect(refused(skills)).toContain(`skills folder ${folder}`);
  });
});

describe("decision 61 (a): the SDK's resume copy of the config dir", () => {
  // SDK 0.3.331 (`bX` in sdk.mjs) deletes `enabledPlugins`, `extraKnownMarketplaces` and `additionalMarketplaces`
  // from settings.json when it copies the file into `claude-resume-*`. The child reads the copy, and so does
  // the check: a key the SDK removed is not there to refuse, and one it kept is refused under the copy's path.
  it("a marketplace key the SDK keeps in its copy is refused, naming the copy; the copy is deleted", async () => {
    const id = randomUUID();
    const settings = { enabledPlugins: { [`p@${MARK}`]: true }, strictKnownMarketplaces: [{ source: MARK }] };
    const r = await runDriver({
      settingSources: ["user"],
      resume: id,
      sessionStore: resumeStore(id, () => put(join(conf, "settings.json"), json(settings))),
    });
    const m = refused(r);
    const copy = /strictKnownMarketplaces \(user settings (.*claude-resume-[^\\/]+)[\\/]settings\.json\)/.exec(m)?.[1];
    expect(copy, m).toBeDefined();
    expect(m).not.toContain("enabledPlugins");
    for (let i = 0; i < 40 && existsSync(copy as string); i++) await new Promise((res) => setTimeout(res, 50));
    expect(existsSync(copy as string), "the SDK's copy (it holds credentials) must not be left behind").toBe(false);
  });

  it("enabledPlugins alone: the SDK strips it from its copy, so the child that reads the copy gets no plugin key", async () => {
    const id = randomUUID();
    const r = await runDriver({
      settingSources: ["user"],
      resume: id,
      sessionStore: resumeStore(id, () =>
        put(join(conf, "settings.json"), json({ model: "sonnet", enabledPlugins: { [`p@${MARK}`]: true } })),
      ),
    });
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    expect(r.seen).toHaveLength(1);
    const copy = (r.seen[0] as SpawnRequest).env.CLAUDE_CONFIG_DIR as string;
    expect(copy).toMatch(/claude-resume-/);
    // the copy the child was pointed at, as the check read it
    if (existsSync(join(copy, "settings.json"))) {
      expect(JSON.parse(readFileSync(join(copy, "settings.json"), "utf8"))).toEqual({ model: "sonnet" });
    }
  });
});

describe("decision 61 (b), (c) at the spawn: values planted on Object.prototype inside query()", () => {
  it("a billing name of white space, and an API key as the OAuth token: refused, no child", async () => {
    const white = await runDriver({
      systemPrompt: inQuery(() => {
        proto[KEY] = " ";
      }),
    });
    unplant();
    expect(refused(white)).toContain(`${KEY} is set`);
    const token = await runDriver({
      systemPrompt: inQuery(() => {
        proto[OAUTH] = SECRET;
      }),
    });
    unplant();
    expect(refused(token)).toContain(
      `${OAUTH} holds a value that does not have the shape of a Claude plan OAuth token`,
    );
  });

  it("a token-shaped value in options.env reaches the child as written", async () => {
    const value = "sk-ant-oat01-t21r8spawn-not-a-token";
    const r = await runDriver({
      env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: conf, [OAUTH]: value },
    });
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    expect((r.seen[0] as SpawnRequest).env[OAUTH]).toBe(value);
  });
});
