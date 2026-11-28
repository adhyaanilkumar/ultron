// T08 round-1 verification tests (independent tester). Developers never edit this file.
import { describe, expect, it } from "vitest";
import { expectDenied, makeWorld, run, validator, write } from "./helpers.js";

describe("T08 round 1: the hook answers quickly", () => {
  // yaml 2.x `uniqueKeys: true` checks keys pairwise: 40k keys took 9 s, 200k keys over 2 min, all synchronous
  // (the event loop is blocked, so no SDK hook timeout can fire). 60k keys is about 1.5 MB of frontmatter.
  it("frontmatter with 60k keys is decided in under 5 s", async () => {
    const w = makeWorld();
    const v = validator(w);
    const keys = Array.from({ length: 60_000 }, (_, i) => `k${i}: v`).join("\n");
    const t0 = Date.now();
    const d = await run(v, "Write", write(w.spec, `---\ntitle: T\nstatus: draft\nowners: [a]\n${keys}\n---\n`), w.dir);
    const ms = Date.now() - t0;
    expectDenied(d, "additional properties");
    expect(ms).toBeLessThan(5000);
  }, 120_000);
});

describe("T08 round 1: values must be JSON data", () => {
  // NaN and Infinity are not JSON numbers (JSON.stringify writes null); Ajv's default lets them pass `number`.
  for (const [name, v] of [
    [".nan", ".nan"],
    [".inf", ".inf"],
    ["-.inf", "-.inf"],
  ]) {
    it(`frontmatter number ${name} -> denied`, async () => {
      const w = makeWorld();
      const d = await run(
        validator(w),
        "Write",
        write(w.spec, `---\ntitle: T\nstatus: draft\nversion: ${v}\nowners: [a]\n---\n`),
        w.dir,
      );
      expectDenied(d, "/version");
    });
  }

  it("JSON number that overflows to Infinity (1e400) -> denied", async () => {
    const w = makeWorld();
    expectDenied(await run(validator(w), "Write", write(w.counter, '{"n": 1e400, "label": "x"}'), w.dir), "/n");
  });
});
