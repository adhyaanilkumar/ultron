import { describe, expect, it } from "vitest";
import { couldMatchUnder, globMayClimb, globToRegExp, staticPrefix } from "../../src/guard/glob.js";

describe("globToRegExp", () => {
  const m = (g: string, s: string) => globToRegExp(g, false).test(s);

  it("** matches everything, including the empty root", () => {
    expect(m("**", "")).toBe(true);
    expect(m("**", "a/b/c.ts")).toBe(true);
  });

  it("x/** matches x itself and everything under it, but not x-prefixed siblings", () => {
    expect(m("tests/acceptance/**", "tests/acceptance")).toBe(true);
    expect(m("tests/acceptance/**", "tests/acceptance/T01/x.test.ts")).toBe(true);
    expect(m("tests/acceptance/**", "tests/acceptance2/x")).toBe(false);
    expect(m("tests/acceptance/**", "tests")).toBe(false);
  });

  it("* and ? stay inside one segment; regex chars are literal", () => {
    expect(m("src/*.ts", "src/a.ts")).toBe(true);
    expect(m("src/*.ts", "src/d/a.ts")).toBe(false);
    expect(m("a?.md", "ab.md")).toBe(true);
    expect(m("a.md", "aXmd")).toBe(false);
    expect(m("**/*.md", "x.md")).toBe(true);
    expect(m("**/*.md", "d/e/x.md")).toBe(true);
  });

  it("folds case when asked", () => {
    expect(globToRegExp("Tests/**", true).test("tests/a")).toBe(true);
    expect(globToRegExp("Tests/**", false).test("tests/a")).toBe(false);
  });
});

describe("staticPrefix", () => {
  it("returns the segments before the first wildcard", () => {
    expect(staticPrefix("tests/acceptance/**")).toBe("tests/acceptance");
    expect(staticPrefix("**/*.ts")).toBe("");
    expect(staticPrefix("C:\\a b\\priv/**/*.md")).toBe("C:\\a b\\priv");
    expect(staticPrefix("src/a.ts")).toBe("src/a.ts");
  });
});

describe("couldMatchUnder", () => {
  it("is true when the glob can match the dir or anything below it", () => {
    expect(couldMatchUnder("tests/acceptance/**", "", false)).toBe(true);
    expect(couldMatchUnder("tests/acceptance/**", "tests", false)).toBe(true);
    expect(couldMatchUnder("tests/acceptance/**", "tests/acceptance/T01", false)).toBe(true);
    expect(couldMatchUnder("tests/acceptance/**", "src", false)).toBe(false);
    expect(couldMatchUnder("tests/acceptance/**", "tests/unit", false)).toBe(false);
    expect(couldMatchUnder("**/secret.md", "src", false)).toBe(true);
  });
});

describe("globMayClimb", () => {
  it("catches `..` in every form a glob engine could expand it from", () => {
    for (const g of [
      "../x/*",
      "{..,x}/y/*",
      "{x,{y,..}}/*",
      "{.,x}{.,x}/*",
      "[.][.]/*",
      ".[.]/*",
      "?./*",
      "@(..|x)/*",
      "+(.)/*",
      "a/{..}/b",
    ]) {
      expect(globMayClimb(g), g).toBe(true);
    }
  });

  it("allows ordinary patterns", () => {
    for (const g of ["**/*.ts", "*.{ts,tsx}", "src/**/*.test.ts", "*.md", "[a-z]*.md", "{src,docs}/**", ".hidden/*"]) {
      expect(globMayClimb(g), g).toBe(false);
    }
  });

  it("fails closed on huge brace expansions", () => {
    expect(globMayClimb("{a,b,c,d}{a,b,c,d}{a,b,c,d}{a,b,c,d}{a,b,c,d}")).toBe(true);
  });
});
