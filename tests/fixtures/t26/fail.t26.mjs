// T26 helper-proof fixture (not part of the main suite: the main config only includes *.test.ts).
import { expect, it } from "vitest";

it("t26 fixture passes", () => {
  expect(1).toBe(1);
});

it("t26 fixture fails on purpose", () => {
  expect(1).toBe(2);
});
