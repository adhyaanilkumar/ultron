// T01 acceptance: typed loadFacts() (Zod) reads reference/facts.yaml, which has a date:.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, expectTypeOf, it } from "vitest";
import { type Facts, loadFacts } from "../../../src/facts.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const BODY = [
  "models:",
  "  opus: claude-opus-5-5",
  "  sonnet: claude-sonnet-5-5",
  "  haiku: claude-haiku-5-5",
  "inr:",
  "  usd_rate: 85",
  "  estimate: true",
  "  as_of: 2026-11-24",
  "jira:",
  "  site: example.atlassian.net",
  "  project: ESC",
  "  epic: ESC-1",
  "",
].join("\n");

function factsFile(dateLine: string | null, body = BODY): string {
  const dir = mkdtempSync(join(tmpdir(), "ultron t01 facts "));
  const file = join(dir, "facts.yaml");
  writeFileSync(file, dateLine === null ? body : `${dateLine}\n${body}`);
  return file;
}

describe("T01 criterion 3: loadFacts reads the real facts.yaml", () => {
  it("reference/facts.yaml has a top-level date: line", () => {
    const text = readFileSync(join(root, "reference", "facts.yaml"), "utf8");
    expect(text).toMatch(/^date:\s*\d{4}-\d{2}-\d{2}\s*$/m);
  });

  it("loadFacts() with no args returns a typed object with date, models, INR rate and Jira", () => {
    const f = loadFacts();
    expectTypeOf(f).toEqualTypeOf<Facts>();
    expectTypeOf(f.date).toBeString();
    expect(typeof f.date).toBe("string");
    expect(Number.isNaN(Date.parse(f.date))).toBe(false);
    expect(Object.keys(f.models).length).toBeGreaterThan(0);
    expect(f.inr.usd_rate).toBeGreaterThan(0);
    expect(f.jira.site).toMatch(/atlassian\.net$/);
    expect(f.jira.project).toBe("ESC");
    expect(f.jira.epic).toBe("ESC-1");
  });

  it("a valid temp file in a path with spaces loads", () => {
    expect(loadFacts(factsFile("date: 2026-11-24")).date).toBe("2026-11-24");
  });
});

describe("T01 loadFacts rejects bad files", () => {
  it("rejects a file with no date:", () => {
    expect(() => loadFacts(factsFile(null))).toThrow(/date/);
  });

  it("rejects an empty date:", () => {
    expect(() => loadFacts(factsFile("date:"))).toThrow(/date/);
  });

  const malformed = [
    "date: yesterday",
    "date: 24-11-2026",
    "date: 2026/11/24",
    "date: 20261124",
    'date: "2026-11-24 extra"',
    "date: 2026-13-01",
    "date: 2026-02-30",
    "date: 2026-11-00",
  ];
  for (const line of malformed) {
    it(`rejects malformed ${line}`, () => {
      expect(() => loadFacts(factsFile(line))).toThrow(/date/);
    });
  }

  it("rejects a missing models block", () => {
    const body = BODY.split("\n")
      .filter((l) => !/^\s{2}(opus|sonnet|haiku):|^models:/.test(l))
      .join("\n");
    expect(() => loadFacts(factsFile("date: 2026-11-24", body))).toThrow(/models/);
  });

  it("throws on a missing file", () => {
    expect(() => loadFacts(join(tmpdir(), "no-such-dir-ultron", "facts.yaml"))).toThrow();
  });

  it("throws on an empty file", () => {
    expect(() => loadFacts(factsFile(null, ""))).toThrow();
  });
});
