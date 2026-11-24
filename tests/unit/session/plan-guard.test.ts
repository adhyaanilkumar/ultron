import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertPlanAuth, PlanAuthError } from "../../../src/session/plan-guard.js";

const KEY = "ANTHROPIC_API_KEY";
let saved: string | undefined;

beforeEach(() => {
  saved = process.env[KEY];
  delete process.env[KEY];
});
afterEach(() => {
  if (saved === undefined) delete process.env[KEY];
  else process.env[KEY] = saved;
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
});
