import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertPlanAuth, PlanAuthError } from "../../../src/session/plan-guard.js";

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

  it("a whitespace-only key cannot bill, so it is treated as unset", () => {
    process.env[KEY] = "  ";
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
      expect(() => assertPlanAuth({ platform: "win32", env: { [name]: "secret-v" } }), name).toThrow(
        `${canon} is set, so this session would bill per call.`,
      );
    }
  });

  it("win32: a blank exact name does not hide a non-blank case variant", () => {
    expect(() =>
      assertPlanAuth({ platform: "win32", env: { [TOKEN]: " ", anthropic_auth_token: "secret-v" } }),
    ).toThrow(PlanAuthError);
  });

  it("win32: all case variants blank proceeds", () => {
    expect(() => assertPlanAuth({ platform: "win32", env: { [TOKEN]: "", anthropic_auth_token: " " } })).not.toThrow();
  });

  it("non-Windows: a lowercase name is a different variable and is not refused", () => {
    expect(() => assertPlanAuth({ platform: "linux", env: { anthropic_auth_token: "secret-v" } })).not.toThrow();
  });
});
