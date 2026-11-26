// T19 acceptance, round 1 (tester): probes of the ANTHROPIC_AUTH_TOKEN check.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertPlanAuth, FakeDriver, PlanAuthError, withPlanGuard } from "../../../src/session/index.js";
import { isolateSettings } from "../settings-isolation.js";

const TOKEN = "ANTHROPIC_AUTH_TOKEN";
const KEY = "ANTHROPIC_API_KEY";
const SECRET = "tok-T19-r1-secret";
const KEYVAL = "sk-ant-T19-r1-key";
const VARS = [TOKEN, KEY, TOKEN.toLowerCase(), KEY.toLowerCase()];
const saved = new Map<string, { had: boolean; value: string | undefined }>();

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

describe("T19 round 1: edge cases", () => {
  it.runIf(process.platform === "win32")(
    "Windows: lowercase name in process.env is the same variable and is refused",
    () => {
      process.env[TOKEN.toLowerCase()] = SECRET;
      expect(errOf(() => assertPlanAuth())).toBeInstanceOf(PlanAuthError);
    },
  );

  it.runIf(process.platform === "win32")(
    "Windows: lowercase/mixed-case name in options.env is refused (the child env is case-insensitive)",
    () => {
      for (const name of ["anthropic_auth_token", "Anthropic_Auth_Token", "anthropic_api_key"]) {
        const err = errOf(() => assertPlanAuth({ env: { [name]: SECRET } }));
        expect(err, name).toBeInstanceOf(PlanAuthError);
        expect(err?.message ?? "").not.toContain(SECRET);
      }
    },
  );

  it.each(['""', "''", '"tok"'])("token with quotes %s is non-blank and refused", (v) => {
    process.env[TOKEN] = v;
    expect(errOf(() => assertPlanAuth())).toBeInstanceOf(PlanAuthError);
    delete process.env[TOKEN];
    expect(errOf(() => assertPlanAuth({ env: { [TOKEN]: v } }))).toBeInstanceOf(PlanAuthError);
  });

  it("options.env undefined, {} and null all still check process.env", () => {
    process.env[TOKEN] = SECRET;
    for (const env of [undefined, {}, null]) {
      expect(
        errOf(() => assertPlanAuth({ env })),
        String(env),
      ).toBeInstanceOf(PlanAuthError);
    }
  });

  it("options.env undefined / {} / null with nothing set proceeds", () => {
    for (const env of [undefined, {}, null]) expect(() => assertPlanAuth({ env })).not.toThrow();
  });

  it("both vars, one blank: refused naming only the non-blank one", () => {
    process.env[KEY] = ""; // T21 round 8 (decision 61 b): was "   ", which now counts as set
    process.env[TOKEN] = SECRET;
    const err = errOf(() => assertPlanAuth());
    expect(err).toBeInstanceOf(PlanAuthError);
    expect(err?.message).toContain(TOKEN);
    expect(err?.message).not.toContain(KEY);
  });

  it("both vars, token blank and key set (via options.env): refused naming the key only", () => {
    const err = errOf(() => assertPlanAuth({ env: { [TOKEN]: "", [KEY]: KEYVAL } }));
    expect(err).toBeInstanceOf(PlanAuthError);
    expect(err?.message).toContain(KEY);
    expect(err?.message).not.toContain(TOKEN);
  });

  it("both set: message names both and --allow-api-key, and never either value", () => {
    process.env[KEY] = KEYVAL;
    const err = errOf(() => assertPlanAuth({ env: { [TOKEN]: SECRET } }));
    expect(err).toBeInstanceOf(PlanAuthError);
    const text = `${err?.message}\n${err?.stack}\n${String(err)}\n${JSON.stringify(err)}`;
    expect(err?.message).toContain(KEY);
    expect(err?.message).toContain(TOKEN);
    expect(err?.message).toContain("--allow-api-key");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(KEYVAL);
  });

  it("withPlanGuard: a token-only refusal is a PlanAuthError and the fake gets zero requests", async () => {
    const fake = new FakeDriver({ fixtures: { "Hello.greet": [[{ structured: { text: "hi" } }]] } });
    const run = async () => {
      for await (const _ of withPlanGuard(fake).run({
        key: "Hello.greet",
        prompt: "x",
        options: { env: { [TOKEN]: SECRET } },
      }));
    };
    await expect(run()).rejects.toBeInstanceOf(PlanAuthError);
    expect(fake.requests).toHaveLength(0);
  });
});
