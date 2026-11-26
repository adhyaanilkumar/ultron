// T19 acceptance, round 2 (tester): probes of the win32 case-insensitive check and the `platform` option.
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentDriver,
  assertPlanAuth,
  FakeDriver,
  PlanAuthError,
  SdkDriver,
  withPlanGuard,
} from "../../../src/session/index.js";
import { isolateSettings } from "../settings-isolation.js";

const TOKEN = "ANTHROPIC_AUTH_TOKEN";
const KEY = "ANTHROPIC_API_KEY";
const SECRET = "tok-T19-r2-secret";
const VARS = [TOKEN, KEY];
const saved = new Map<string, { had: boolean; value: string | undefined }>();
const win = process.platform === "win32";

// Never read the owner's real ~/.claude or the repo's .claude/ (the guard reads settings since T21).
isolateSettings();

beforeEach(() => {
  for (const v of VARS) saved.set(v, { had: Object.hasOwn(process.env, v), value: process.env[v] });
  for (const v of VARS) delete process.env[v];
});

afterEach(() => {
  for (const v of VARS) delete process.env[v];
  for (const v of VARS) {
    const s = saved.get(v);
    if (s?.had && s.value !== undefined) process.env[v] = s.value;
  }
});

function errOf(fn: () => void): Error | undefined {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  return undefined;
}

async function settle(driver: AgentDriver, options: Record<string, unknown>): Promise<unknown> {
  try {
    for await (const _ of driver.run({ key: "Hello.greet", prompt: "x", options }));
    return undefined;
  } catch (e) {
    return e;
  }
}

const fixtures = () => ({ "Hello.greet": [[{ structured: { text: "hi" } }]] });

describe("T19 round 2: the platform option cannot be used to bypass the check through drivers", () => {
  it.runIf(win)("withPlanGuard ignores a smuggled platform: 'linux' (lowercase token in options.env)", async () => {
    const fake = new FakeDriver({ fixtures: fixtures() });
    const guarded = withPlanGuard(fake, { platform: "linux" } as never);
    const err = await settle(guarded, { env: { anthropic_auth_token: SECRET } });
    expect(err).toBeInstanceOf(PlanAuthError);
    expect(fake.requests).toHaveLength(0);
  });

  it.runIf(win)("SdkDriver ignores a smuggled platform: 'linux'", async () => {
    const query = vi.fn();
    const sdk = new SdkDriver({ query: query as never, platform: "linux" } as never);
    const err = await settle(sdk, { env: { anthropic_auth_token: SECRET } });
    expect(err).toBeInstanceOf(PlanAuthError);
    expect(query).not.toHaveBeenCalled();
  });

  it.runIf(win)("a platform key inside options.env does not change the rule", () => {
    expect(errOf(() => assertPlanAuth({ env: { platform: "linux", anthropic_auth_token: SECRET } }))).toBeInstanceOf(
      PlanAuthError,
    );
  });
});

describe.runIf(win)("T19 round 2: win32 case variants mixing blank and non-blank", () => {
  it.each([
    [{ ANTHROPIC_AUTH_TOKEN: "", anthropic_auth_token: SECRET }],
    [{ anthropic_auth_token: " ", Anthropic_Auth_Token: SECRET }],
    [{ ANTHROPIC_API_KEY: "\t", anthropic_api_key: SECRET }],
  ])("options.env %j is refused", (env) => {
    const err = errOf(() => assertPlanAuth({ env }));
    expect(err).toBeInstanceOf(PlanAuthError);
    expect(err?.message ?? "").not.toContain(SECRET);
  });

  // T21 round 8 (tester, decision 61 b): only "" is blank; the " " and "\n" variants count as set now.
  it("all variants blank: proceeds", () => {
    expect(() =>
      assertPlanAuth({ env: { ANTHROPIC_AUTH_TOKEN: "", anthropic_auth_token: "", anthropic_api_key: "" } }),
    ).not.toThrow();
    expect(
      errOf(() => assertPlanAuth({ env: { ANTHROPIC_AUTH_TOKEN: "", anthropic_auth_token: " " } })),
    ).toBeInstanceOf(PlanAuthError);
    expect(errOf(() => assertPlanAuth({ env: { anthropic_api_key: "\n" } }))).toBeInstanceOf(PlanAuthError);
  });

  it("lowercase in process.env plus blank uppercase in options.env: refused", () => {
    process.env.anthropic_auth_token = SECRET;
    expect(errOf(() => assertPlanAuth({ env: { ANTHROPIC_AUTH_TOKEN: "" } }))).toBeInstanceOf(PlanAuthError);
  });
});

describe.runIf(win)("T19 round 2: Unicode look-alike names", () => {
  const lookAlikes = [
    "ANTHROPıC_AUTH_TOKEN", // dotless i
    "ANTHROPİC_AUTH_TOKEN", // dotted capital I
    "ANTHROPIC_API_KEY", // Kelvin sign
    "ＡNTHROPIC_AUTH_TOKEN", // fullwidth A
    "ANTHROPIC_AUTH_TOKEN ", // trailing space
  ];

  it.each(lookAlikes)("%j: if a Windows child sees it as a billing var, the guard refuses it", (name) => {
    const r = spawnSync(
      process.execPath,
      ["-e", "process.stdout.write(String(!!(process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY)))"],
      { env: { [name]: "x", SystemRoot: process.env.SystemRoot } },
    );
    const childSees = r.stdout.toString() === "true";
    const refused = errOf(() => assertPlanAuth({ env: { [name]: "x" } })) instanceof PlanAuthError;
    if (childSees) expect(refused).toBe(true);
  });
});
