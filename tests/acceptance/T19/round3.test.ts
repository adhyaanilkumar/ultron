// T19 acceptance, round 3 (tester): seam exposure and inherited env keys.
// The SDK hands `options.env` (the caller's own object) to child_process.spawn, and Node
// copies env with `for...in`, so inherited enumerable keys reach the child.
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as barrel from "../../../src/session/index.js";
import { assertPlanAuth, FakeDriver, PlanAuthError, SdkDriver, withPlanGuard } from "../../../src/session/index.js";
import { isolateSettings } from "../settings-isolation.js";

const TOKEN = "ANTHROPIC_AUTH_TOKEN";
const KEY = "ANTHROPIC_API_KEY";
const SECRET = "tok-T19-r3-secret";
const win = process.platform === "win32";
const saved = new Map<string, { had: boolean; value: string | undefined }>();

// Never read the owner's real ~/.claude or the repo's .claude/ (the guard reads settings since T21).
isolateSettings();

beforeEach(() => {
  for (const v of [TOKEN, KEY]) {
    saved.set(v, { had: Object.hasOwn(process.env, v), value: process.env[v] });
    delete process.env[v];
  }
});

afterEach(() => {
  for (const v of [TOKEN, KEY]) {
    const s = saved.get(v);
    if (s?.had && s.value !== undefined) process.env[v] = s.value;
    else delete process.env[v];
  }
});

function errOf(fn: () => void): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
}

describe("T19 round 3: the platform seam is not public", () => {
  it("the session barrel does not export assertPlanAuthOn", () => {
    expect(Object.keys(barrel)).not.toContain("assertPlanAuthOn");
  });

  it.runIf(win)("assertPlanAuth ignores a smuggled platform option", () => {
    expect(
      errOf(() => assertPlanAuth({ platform: "linux", env: { anthropic_auth_token: SECRET } } as never)),
    ).toBeInstanceOf(PlanAuthError);
  });
});

describe("T19 round 3: inherited env keys reach the child, so they must be refused", () => {
  const sr = { SystemRoot: process.env.SystemRoot };

  it.each([TOKEN, "anthropic_auth_token"].filter((n) => win || n === TOKEN))(
    "inherited %s: the child sees it, and assertPlanAuth refuses it",
    (name) => {
      const env = Object.assign(Object.create({ [name]: SECRET }), sr) as Record<string, string>;
      const r = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.env.ANTHROPIC_AUTH_TOKEN))"], {
        env,
      });
      expect(r.stdout.toString()).toBe(SECRET); // precondition: the token does reach the child
      expect(errOf(() => assertPlanAuth({ env }))).toBeInstanceOf(PlanAuthError);
    },
  );

  it("inherited token: withPlanGuard and SdkDriver send zero requests", async () => {
    const env = Object.create({ [TOKEN]: SECRET });
    const fake = new FakeDriver({ fixtures: { "Hello.greet": [[{ structured: { text: "hi" } }]] } });
    const query = vi.fn();
    for (const d of [withPlanGuard(fake), new SdkDriver({ query: query as never })]) {
      let err: unknown;
      try {
        for await (const _ of d.run({ key: "Hello.greet", prompt: "x", options: { env } }));
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(PlanAuthError);
    }
    expect(fake.requests).toHaveLength(0);
    expect(query).not.toHaveBeenCalled();
  });
});
