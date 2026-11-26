import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDriver } from "../../../src/session/fake-driver.js";
import {
  assertPlanAuth,
  assertPlanAuthOn,
  PLAN_AUTH_VARS,
  PlanAuthError,
  withPlanGuard,
} from "../../../src/session/plan-guard.js";
import { SdkDriver } from "../../../src/session/sdk-driver.js";
import { isolateSettings } from "./isolated-settings.js";

isolateSettings();

const KEY = "ANTHROPIC_API_KEY";
const TOKEN = "ANTHROPIC_AUTH_TOKEN";
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const v of [KEY, TOKEN]) {
    saved.set(v, process.env[v]);
    delete process.env[v];
  }
});
afterEach(() => {
  for (const v of [KEY, TOKEN]) {
    const s = saved.get(v);
    if (s === undefined) delete process.env[v];
    else process.env[v] = s;
  }
});

describe("assertPlanAuth", () => {
  it("uses the spec section 5.3 message", () => {
    process.env[KEY] = "x";
    expect(() => assertPlanAuth()).toThrow(
      "ANTHROPIC_API_KEY is set, so this session would bill per call. Unset it to use your Claude plan, or pass --allow-api-key.",
    );
  });

  it("PlanAuthError has its own name", () => {
    process.env[KEY] = "x";
    let caught: unknown;
    try {
      assertPlanAuth();
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(PlanAuthError);
    expect((caught as Error).name).toBe("PlanAuthError");
  });

  // T21 round 8 (decision 61 b): only "" is unset. The CLI applies white space as text, so it is refused.
  it("a whitespace-only key counts as set; an empty one is unset", () => {
    process.env[KEY] = "  ";
    expect(() => assertPlanAuth()).toThrow(PlanAuthError);
    process.env[KEY] = "";
    expect(() => assertPlanAuth()).not.toThrow();
  });

  it("names ANTHROPIC_AUTH_TOKEN alone when only the token is set (decision 24)", () => {
    expect(() => assertPlanAuth({ env: { [TOKEN]: "t" } })).toThrow(
      "ANTHROPIC_AUTH_TOKEN is set, so this session would bill per call. Unset it to use your Claude plan, or pass --allow-api-key.",
    );
  });

  it("names both variables when both are set", () => {
    process.env[KEY] = "k";
    process.env[TOKEN] = "t";
    expect(() => assertPlanAuth()).toThrow(
      "ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN are set, so this session would bill per call. Unset them to use your Claude plan, or pass --allow-api-key.",
    );
  });

  it("ignores a non-object options.env", () => {
    expect(() => assertPlanAuth({ env: "ANTHROPIC_AUTH_TOKEN=t" })).not.toThrow();
  });

  it("win32: case variants of either name in options.env are refused, naming the canonical variable", () => {
    for (const [name, canon] of [
      ["anthropic_auth_token", TOKEN],
      ["Anthropic_Auth_Token", TOKEN],
      ["anthropic_api_key", KEY],
    ] as const) {
      expect(() => assertPlanAuthOn("win32", { env: { [name]: "secret-v" } }), name).toThrow(
        `${canon} is set, so this session would bill per call.`,
      );
    }
  });

  it("win32: a blank exact name does not hide a non-blank case variant", () => {
    expect(() => assertPlanAuthOn("win32", { env: { [TOKEN]: " ", anthropic_auth_token: "secret-v" } })).toThrow(
      PlanAuthError,
    );
  });

  // T21 round 8 (decision 61 b): blank is "" alone; the variant of one space is refused now.
  it("win32: all case variants empty proceeds; one of white space does not", () => {
    expect(() => assertPlanAuthOn("win32", { env: { [TOKEN]: "", anthropic_auth_token: "" } })).not.toThrow();
    expect(() => assertPlanAuthOn("win32", { env: { [TOKEN]: "", anthropic_auth_token: " " } })).toThrow(PlanAuthError);
  });

  it("non-Windows: a lowercase name is a different variable and is not refused", () => {
    expect(() => assertPlanAuthOn("linux", { env: { anthropic_auth_token: "secret-v" } })).not.toThrow();
  });
});

describe("platform cannot be overridden through a public entry point (round 3)", () => {
  const other: NodeJS.Platform = process.platform === "win32" ? "linux" : "win32";
  const env = { anthropic_auth_token: "secret-v" };
  const refused = (fn: () => void): boolean => {
    try {
      fn();
      return false;
    } catch (e) {
      return e instanceof PlanAuthError;
    }
  };
  // Runs at collection time, before isolateSettings: settingSources [] keeps it off the real settings files.
  const expected = refused(() => assertPlanAuth({ env, settingSources: [] }));

  async function driverRefused(run: () => AsyncIterable<unknown>): Promise<boolean> {
    try {
      for await (const _ of run());
      return false;
    } catch (e) {
      return e instanceof PlanAuthError;
    }
  }

  it("the host rule applies: win32 refuses a lowercase name, others do not", () => {
    expect(expected).toBe(process.platform === "win32");
  });

  it("assertPlanAuth ignores a smuggled platform option", () => {
    expect(refused(() => assertPlanAuth({ env, platform: other } as never))).toBe(expected);
  });

  it("withPlanGuard ignores a smuggled platform option", async () => {
    const fake = new FakeDriver({ fixtures: { "Hello.greet": [[{ structured: { text: "hi" } }]] } });
    const guarded = withPlanGuard(fake, { platform: other } as never);
    const got = await driverRefused(() => guarded.run({ key: "Hello.greet", prompt: "x", options: { env } }));
    expect(got).toBe(expected);
  });

  it("SdkDriver ignores a smuggled platform option", async () => {
    const query = vi.fn(() =>
      (async function* () {
        yield { type: "result", subtype: "success", session_id: "s", num_turns: 1, total_cost_usd: 0, is_error: false };
      })(),
    );
    const sdk = new SdkDriver({ query: query as never, platform: other } as never);
    const got = await driverRefused(() => sdk.run({ key: "Hello.greet", prompt: "x", options: { env } }));
    expect(got).toBe(expected);
  });
});

describe("round 4: the check reads one effective child env", () => {
  const refusedOn = (platform: NodeJS.Platform, env: unknown): boolean => {
    try {
      assertPlanAuthOn(platform, { env });
      return false;
    } catch (e) {
      if (e instanceof PlanAuthError) return true;
      throw e;
    }
  };

  it("PLAN_AUTH_VARS is the one list of names", () => {
    expect(PLAN_AUTH_VARS).toEqual([
      KEY,
      TOKEN,
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "ANTHROPIC_PROFILE",
      "CLAUDE_CODE_USE_GATEWAY",
      "CLAUDE_CODE_USE_ANTHROPIC_AWS",
      "CLAUDE_CODE_USE_MANTLE",
      "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
      "ANTHROPIC_AWS_API_KEY",
      "ANTHROPIC_FOUNDRY_API_KEY",
      "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
      "ANTHROPIC_IDENTITY_TOKEN",
      "ANTHROPIC_IDENTITY_TOKEN_FILE",
      "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
      "CLAUDE_CODE_HOST_CREDS_FILE",
    ]);
  });

  it("win32: inherited keys in options.env are refused, in any case", () => {
    for (const name of [TOKEN, "anthropic_auth_token", "Anthropic_Api_Key"]) {
      expect(refusedOn("win32", Object.create({ [name]: "secret-v" })), name).toBe(true);
    }
  });

  it("linux: an inherited exact name is refused; an inherited lowercase name is another variable", () => {
    expect(refusedOn("linux", Object.create({ [TOKEN]: "secret-v" }))).toBe(true);
    expect(refusedOn("linux", Object.create({ anthropic_auth_token: "secret-v" }))).toBe(false);
  });

  it("a blank name in options.env never hides a set one in process.env (both sources count)", () => {
    process.env[TOKEN] = "secret-v";
    expect(refusedOn("linux", { [TOKEN]: "" })).toBe(true);
    expect(refusedOn("win32", { anthropic_auth_token: " " })).toBe(true);
    expect(refusedOn("win32", Object.create({ [TOKEN]: "" }))).toBe(true);
    expect(refusedOn("linux", {})).toBe(true);
  });

  // T21 round 8 (decision 61 b): blank is "" alone; the space and the tab this test used are refused now.
  it("all variants empty in both sources proceeds; white space in either source does not", () => {
    process.env[TOKEN] = "";
    expect(refusedOn("win32", Object.assign(Object.create({ anthropic_auth_token: "" }), { [TOKEN]: "" }))).toBe(false);
    const tab = String.fromCodePoint(0x09);
    expect(refusedOn("win32", Object.assign(Object.create({ anthropic_auth_token: "" }), { [TOKEN]: tab }))).toBe(true);
    process.env[TOKEN] = " ";
    expect(refusedOn("win32", { [TOKEN]: "" })).toBe(true);
  });

  it("values convert like Node spawn: undefined dropped, null and numbers are text", () => {
    expect(refusedOn("linux", { [TOKEN]: undefined })).toBe(false);
    expect(refusedOn("linux", { [TOKEN]: null })).toBe(true);
    expect(refusedOn("linux", { [TOKEN]: 7 })).toBe(true);
  });

  it("a value whose text conversion throws counts as set", () => {
    const bad = {
      toString() {
        throw new Error("no");
      },
    };
    expect(refusedOn("linux", { [TOKEN]: bad })).toBe(true);
  });

  it("withPlanGuard and SdkDriver send zero requests for an inherited token", async () => {
    const env = Object.create({ [TOKEN]: "secret-v" });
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

describe("round 5: a name containing '=' (the child splits name=value at the first '=')", () => {
  const refusedOn = (platform: NodeJS.Platform, env: unknown): boolean => {
    try {
      assertPlanAuthOn(platform, { env });
      return false;
    } catch (e) {
      if (e instanceof PlanAuthError) return true;
      throw e;
    }
  };

  it("'NAME=' with a value sets NAME in the child: refused on every platform", () => {
    for (const platform of ["linux", "win32"] as const) {
      expect(refusedOn(platform, { [`${TOKEN}=`]: "secret-v" })).toBe(true);
      expect(refusedOn(platform, { [`${KEY}=`]: "secret-v" })).toBe(true);
    }
  });

  it("'NAME=<secret>' with a blank value still sets NAME: refused", () => {
    expect(refusedOn("linux", { [`${KEY}=secret-v`]: "" })).toBe(true);
    expect(refusedOn("linux", { [`${TOKEN}=`]: "" })).toBe(true); // the child gets "="
    expect(refusedOn("linux", { [`${TOKEN}=a=b`]: " " })).toBe(true);
  });

  it("win32: the part before the first '=' folds case; linux: it does not", () => {
    expect(refusedOn("win32", { "anthropic_auth_token=": "secret-v" })).toBe(true);
    expect(refusedOn("win32", Object.create({ "Anthropic_Api_Key=x": "" }))).toBe(true);
    expect(refusedOn("linux", { "anthropic_auth_token=": "secret-v" })).toBe(false);
  });

  it("an undefined value is dropped by Node, so a '=' name with undefined sets nothing", () => {
    expect(refusedOn("linux", { [`${TOKEN}=secret-v`]: undefined })).toBe(false);
  });

  it("other names are not refused: '=' first, a different prefix, or the name only after the '='", () => {
    for (const platform of ["linux", "win32"] as const) {
      expect(refusedOn(platform, { [`=${TOKEN}`]: "secret-v" })).toBe(false);
      expect(refusedOn(platform, { [`X${TOKEN}=`]: "secret-v" })).toBe(false);
      expect(refusedOn(platform, { [`FOO=${TOKEN}`]: "secret-v" })).toBe(false);
      expect(refusedOn(platform, { FOO: `${TOKEN}=secret-v` })).toBe(false);
    }
  });

  it("the message names the variable, never the secret part of the name", () => {
    let err: unknown;
    try {
      assertPlanAuth({ env: { [`${KEY}=secret-v`]: "" } });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PlanAuthError);
    expect((err as Error).message).toContain(`${KEY} is set`);
    expect((err as Error).message).not.toContain("secret-v");
  });

  it("withPlanGuard and SdkDriver send zero requests for 'ANTHROPIC_AUTH_TOKEN='", async () => {
    const env = { [`${TOKEN}=`]: "secret-v" };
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
