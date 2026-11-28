// T39 (tester, 2026-11-28): PRODUCT bug found in the Linux container. package.json says `engines.node: ">=20"`,
// INSTALL.md and README say "Node 20 or newer", and the T35 first-run check accepts Node 20, but the runtime
// dependency langium 4.4.2 needs Node `^22.22.2 || ^24.15.0 || >=26` and its parser (chevrotain 13, `>=22.0.0`)
// calls Object.groupBy, which Node 20 does not have. Measured on the node:20 image (Node 20.20.2):
//   npm run build                          -> langium generate: "TypeError: Object.groupBy is not a function"
//   node dist/cli/bin.js check hello.ult   -> "std/core.ult:1:1: error: Internal parser failure: Object.groupBy
//                                             is not a function", exit 2 (dist built on Node 22)
// So a user on Node 20 passes the Node check and then gets an internal error on every file. The contract pinned
// here: the Node versions ultron admits (engines, the first-run check, the guides) are versions its runtime
// dependencies support. Which minimum to choose (22.x, or keep 20 by other means) is the owner's call; any
// consistent choice passes. Developers never edit this folder.
// Round 1 (owner decision 2026-11-28): the minimum is Node 22.22.2 (engines `>=22.22.2`, MIN_NODE in setup.ts).
// The tester's range reader now also reads spaced operators (`>= 14.6`, as yaml declares it).
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as setup from "../../../src/cli/setup.js";

const { checkNodeVersion } = setup;

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const pkg = (dir: string) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PkgJson;

interface PkgJson {
  name: string;
  engines?: { node?: string };
  dependencies?: Record<string, string>;
}

type V = [number, number, number];

function parse(v: string): V {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(v.trim());
  if (!m) throw new Error(`not a version: ${v}`);
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}
const cmp = (a: V, b: V) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** The comparators of one `||` part: `>=x`, `>x`, `<x`, `<=x`, `^x`, `~x`, `x`, separated by spaces. */
function partHolds(v: V, part: string): boolean {
  const items = part.trim().split(/\s+/).filter(Boolean);
  if (items.length === 0) throw new Error("empty range part");
  return items.every((it) => {
    const m = /^(>=|<=|>|<|\^|~|=)?(v?\d+(?:\.\d+){0,2})$/.exec(it);
    if (!m) throw new Error(`range syntax this test does not read: ${it}`);
    const b = parse(m[2] as string);
    switch (m[1]) {
      case ">=":
        return cmp(v, b) >= 0;
      case ">":
        return cmp(v, b) > 0;
      case "<":
        return cmp(v, b) < 0;
      case "<=":
        return cmp(v, b) <= 0;
      case "^":
        return v[0] === b[0] && cmp(v, b) >= 0;
      case "~":
        return v[0] === b[0] && v[1] === b[1] && cmp(v, b) >= 0;
      default:
        return cmp(v, b) === 0;
    }
  });
}
/** `>= 14.6` and `>=14.6` are the same comparator (yaml declares the spaced form): join an operator to its version. */
const tight = (range: string) => range.replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1");
const satisfies = (v: string, range: string) =>
  tight(range)
    .split("||")
    .some((p) => partHolds(parse(v), p));

/** The lowest version a range admits (the smallest lower bound among its parts). */
function lowest(range: string): string {
  const lows = tight(range)
    .split("||")
    .map((p) => {
      const first = p.trim().split(/\s+/)[0] ?? "";
      const m = /^(>=|\^|~|=)?(v?\d+(?:\.\d+){0,2})$/.exec(first);
      if (!m) throw new Error(`no lower bound in range part: ${p}`);
      return parse(m[2] as string);
    });
  const low = lows.sort(cmp)[0] as V;
  return low.join(".");
}

/** Every runtime dependency (dependencies only, transitively) with an engines.node, as [name, range]. */
function runtimeEngines(): [string, string][] {
  const out = new Map<string, string>();
  const seen = new Set<string>();
  const visit = (fromDir: string, deps: Record<string, string> | undefined) => {
    for (const name of Object.keys(deps ?? {})) {
      const dir = [join(fromDir, "node_modules", name), join(REPO, "node_modules", name)].find((d) =>
        existsSync(join(d, "package.json")),
      );
      if (dir === undefined || seen.has(dir)) continue;
      seen.add(dir);
      const p = pkg(dir);
      if (typeof p.engines?.node === "string") out.set(`${p.name}`, p.engines.node);
      visit(dir, p.dependencies);
    }
  };
  visit(REPO, pkg(REPO).dependencies);
  return [...out.entries()].sort();
}

const ENGINES = pkg(REPO).engines?.node ?? "";
const SAMPLES = [
  "18.19.0",
  "20.0.0",
  "20.20.2",
  "21.7.3",
  "22.0.0",
  "22.11.0",
  "22.21.9",
  "22.22.1",
  "22.22.2",
  "22.22.3",
  "22.23.0",
  "23.11.0",
  "24.15.0",
  "25.2.0",
  "26.0.0",
];

describe("T39: the Node versions ultron admits are ones its runtime dependencies support", () => {
  it("the reader has teeth (langium's real range)", () => {
    const langium = "^22.22.2 || ^24.15.0 || >=26";
    expect(satisfies("20.20.2", langium)).toBe(false);
    expect(satisfies("22.22.2", langium)).toBe(true);
    expect(satisfies("23.1.0", langium)).toBe(false);
    expect(lowest(langium)).toBe("22.22.2");
    expect(lowest(">=20")).toBe("20.0.0");
    // spaced operators (yaml declares ">= 14.6")
    expect(satisfies("14.6.0", ">= 14.6")).toBe(true);
    expect(satisfies("14.5.9", ">= 14.6")).toBe(false);
    expect(lowest(">= 14.6")).toBe("14.6.0");
    expect(satisfies("22.22.2", "^ 22.22.2 || >= 26")).toBe(true);
  });

  it("the first-run check's minimum is the lowest Node package.json engines admits (one number, two places)", () => {
    const min = (setup as Record<string, unknown>).MIN_NODE;
    expect(Array.isArray(min), "src/cli/setup.ts exports MIN_NODE as [major, minor, patch]").toBe(true);
    expect((min as number[]).join(".")).toBe(lowest(pkg(REPO).engines?.node ?? ""));
  });

  it("the check's message names the found and the required version; odd spellings fail closed or read as the release", () => {
    const min = lowest(pkg(REPO).engines?.node ?? "");
    const msg = checkNodeVersion("v22.22.1") ?? "";
    expect(msg).toContain(`Node ${min} or newer`);
    expect(msg).toContain("Node 22.22.1");
    expect(msg.split("\n")).toHaveLength(2);
    for (const v of ["v22", "", "garbage", "v20.20.2", "v22.21.99", "v21.99.99"])
      expect(checkNodeVersion(v), v).toBeDefined();
    for (const v of ["v22.22.2", "22.22.2", "V22.22.2", " v22.22.2 ", "v24.0.0", "v100.0.0"]) {
      expect(checkNodeVersion(v), v).toBeUndefined();
    }
  });

  it("the lowest Node in package.json engines satisfies every runtime dependency's engines", () => {
    expect(ENGINES, "package.json has engines.node").not.toBe("");
    const low = lowest(ENGINES);
    const deps = runtimeEngines();
    expect(deps.map(([n]) => n)).toContain("langium");
    const refused = deps.filter(([, range]) => !satisfies(low, range)).map(([n, range]) => `${n} needs ${range}`);
    expect(refused, `ultron admits Node ${low} (engines ${ENGINES})`).toEqual([]);
  });

  it("the first-run Node check accepts exactly the versions package.json engines admits", () => {
    const disagree = SAMPLES.filter((v) => (checkNodeVersion(`v${v}`) === undefined) !== satisfies(v, ENGINES)).map(
      (v) => `${v}: check ${checkNodeVersion(`v${v}`) === undefined ? "accepts" : "refuses"}, engines ${ENGINES}`,
    );
    expect(disagree).toEqual([]);
  });

  it("[consumer] INSTALL.md: a Homebrew node@22 install also says how to put it on PATH (it is keg-only)", () => {
    // Homebrew installs versioned formulae such as node@22 keg-only: `node` is not on PATH until it is linked or
    // its bin folder is added, so a Mac user following `brew install node@22` alone still runs the old Node (or
    // none). Plain `brew install node` (the current release) needs no link.
    const text = readFileSync(join(REPO, "INSTALL.md"), "utf8");
    if (!/brew install node@\d+/.test(text)) return;
    expect(text, "INSTALL.md names `brew link` or the node@22 bin folder on PATH").toMatch(
      /brew link[^\n]*node@\d+|opt\/node@\d+\/bin/,
    );
  });

  it("INSTALL.md and README.md name the same minimum Node major as package.json", () => {
    const major = Number(lowest(ENGINES).split(".")[0]);
    for (const doc of ["INSTALL.md", "README.md"]) {
      const text = readFileSync(join(REPO, doc), "utf8");
      const said = [...text.matchAll(/Node (\d+) or newer/g)].map((m) => Number(m[1]));
      expect(said.length, `${doc} says which Node it needs`).toBeGreaterThan(0);
      expect(
        said.filter((n) => n !== major),
        `${doc}: every "Node N or newer" names ${major}`,
      ).toEqual([]);
    }
  });
});
