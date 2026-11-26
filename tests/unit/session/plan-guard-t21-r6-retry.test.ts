// T21 round 6 unit tests (developer): a config file caught while the CLI rewrites it. Ultron runs sessions in
// parallel and every CLI child rewrites the same `.claude.json`; when the CLI's rename fails it writes in place,
// so a reader can see half a file. The spawn check reads a config file that does not parse again before it
// refuses. `readFileSync` as plan-guard imports it is hooked here, so a test can hand it a half-written first read.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as guard from "../../../src/session/plan-guard.js";
import { type ManagedPolicyProbe, PlanAuthError, setManagedPolicyProbe } from "../../../src/session/plan-guard.js";

type Read = (file: unknown, ...rest: unknown[]) => unknown;

const readHook = vi.hoisted(() => ({ fn: undefined as ((real: Read, file: unknown) => unknown) | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const realRead = real.readFileSync as unknown as Read;
  const readFileSync = (file: unknown, ...rest: unknown[]) =>
    readHook.fn ? readHook.fn((f, ...r) => realRead(f, ...r, ...rest), file) : realRead(file, ...rest);
  return { ...real, readFileSync, default: { ...real, readFileSync } };
});

const SECRET = "t21-r6-retry-secret-value";
const TOUCHED = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR"];
const NONE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
let home = "";

type SpawnCheck = (platform: NodeJS.Platform, request: unknown, context: unknown) => Record<string, unknown>;
const spawnCheck = (guard as unknown as Record<string, unknown>).assertSpawnPlanAuthOn as SpawnCheck;

function temp(label: string): string {
  const d = mkdtempSync(join(tmpdir(), `ultron-t21r6r-${label}-`));
  dirs.push(d);
  return d;
}

function put(file: string, data: string): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
}

/** The spawn check's error for a child whose config dir is `conf`, or undefined. */
function check(conf: string): unknown {
  const request = {
    command: "claude",
    args: ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--setting-sources="],
    cwd: temp("cwd"),
    env: { PATH: "/bin", HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: conf },
  };
  try {
    spawnCheck(process.platform, request, { sdkOptions: { extraArgs: {}, executableArgs: [] }, program: undefined });
    return undefined;
  } catch (e) {
    return e;
  }
}

beforeEach(() => {
  for (const v of TOUCHED) {
    saved.set(v, process.env[v]);
    delete process.env[v];
  }
  home = temp("home");
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, ".claude");
  setManagedPolicyProbe(NONE);
});

afterEach(() => {
  readHook.fn = undefined;
  setManagedPolicyProbe(undefined);
  for (const v of TOUCHED) {
    const s = saved.get(v);
    if (s === undefined) delete process.env[v];
    else process.env[v] = s;
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("round 6: a config file that does not parse is read again before it is refused", () => {
  it("half a file on the first read, the whole file on the next: no refusal", () => {
    const conf = temp("conf");
    const file = put(join(conf, ".claude.json"), JSON.stringify({ numStartups: 4, projects: {} }));
    let reads = 0;
    readHook.fn = (real, f) => {
      if (f !== file) return real(f);
      reads += 1;
      return reads === 1 ? Buffer.from('{"numStartups":4,"proj') : real(f);
    };
    expect(check(conf)).toBeUndefined();
    expect(reads).toBe(2);
  });

  it("half a file first, then a file with a key: refused for the key", () => {
    const conf = temp("conf");
    const file = put(join(conf, ".claude.json"), JSON.stringify({ primaryApiKey: SECRET }));
    let reads = 0;
    readHook.fn = (real, f) => {
      if (f !== file) return real(f);
      reads += 1;
      return reads === 1 ? Buffer.from('{"primaryApi') : real(f);
    };
    const e = check(conf);
    expect(e).toBeInstanceOf(PlanAuthError);
    expect((e as Error).message).toContain("primaryApiKey");
    expect((e as Error).message).not.toContain(SECRET);
  });

  it("a file that stays unparseable is refused after three reads, naming the file", () => {
    const conf = temp("conf");
    const file = put(join(conf, ".claude.json"), "{not json");
    let reads = 0;
    readHook.fn = (real, f) => {
      if (f === file) reads += 1;
      return real(f);
    };
    const e = check(conf);
    expect(e).toBeInstanceOf(PlanAuthError);
    expect((e as Error).message).toContain(".claude.json");
    expect((e as Error).message).toContain("not UTF-8 JSON");
    expect(reads).toBe(3);
  });

  it("a file that parses is read once", () => {
    const conf = temp("conf");
    const file = put(join(conf, ".claude.json"), "{}");
    let reads = 0;
    readHook.fn = (real, f) => {
      if (f === file) reads += 1;
      return real(f);
    };
    expect(check(conf)).toBeUndefined();
    expect(reads).toBe(1);
  });
});
