// T13 developer unit tests: the write-claim table (spec 4.1 write claims).
import { describe, expect, it } from "vitest";
import { WriteClaims, WriteConflict } from "../../src/guard/index.js";

describe("WriteClaims", () => {
  it("the first path claims a key; a sibling conflicts and is told the holder", () => {
    const c = new WriteClaims();
    expect(c.claim("k", [0])).toBeNull();
    expect(c.claim("k", [1])).toEqual([0]);
    expect(c.size).toBe(1);
  });

  it("the same path, an ancestor or a descendant may write; the longer path becomes the holder", () => {
    const c = new WriteClaims();
    expect(c.claim("k", [0])).toBeNull();
    expect(c.claim("k", [0])).toBeNull();
    expect(c.claim("k", [0, 2])).toBeNull();
    expect(c.claim("k", [0, 3]), "[0, 2] holds it now").toEqual([0, 2]);
    expect(c.claim("k", [0])).toBeNull();
    expect(c.holder("k")).toEqual([0, 2]);
  });

  it("an empty path never claims", () => {
    const c = new WriteClaims();
    expect(c.claim("k", [])).toBeNull();
    expect(c.size).toBe(0);
  });

  it("endLoop lifts claims below the parent to the parent and leaves others alone; [] drops", () => {
    const c = new WriteClaims();
    c.claim("a", [0, 1]);
    c.claim("b", [1, 0]);
    c.claim("c", [0]);
    c.endLoop([0]);
    expect(c.holder("a")).toEqual([0]);
    expect(c.holder("b")).toEqual([1, 0]);
    expect(c.holder("c")).toEqual([0]);
    c.endLoop([]);
    expect(c.size).toBe(0);
  });

  it("holder paths are copies (a caller changing its array changes nothing)", () => {
    const c = new WriteClaims();
    const p = [0];
    c.claim("k", p);
    p[0] = 5;
    expect(c.holder("k")).toEqual([0]);
  });

  it("WriteConflict has its kind", () => {
    const e = new WriteConflict("x");
    expect(e.kind).toBe("WriteConflict");
    expect(e.message).toContain("WriteConflict");
    expect(e).toBeInstanceOf(Error);
  });
});
