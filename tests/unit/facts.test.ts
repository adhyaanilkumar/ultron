import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FactsSchema, loadFacts } from "../../src/facts.js";

describe("loadFacts", () => {
  it("loads reference/facts.yaml with a date and model aliases", () => {
    const facts = loadFacts();
    expect(facts.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(facts.models.opus).toMatch(/^claude-/);
    expect(facts.models.sonnet).toMatch(/^claude-/);
    expect(facts.models.haiku).toMatch(/^claude-/);
    expect(facts.inr.usd_rate).toBeGreaterThan(0);
    expect(facts.jira.project).toBe("ESC");
    expect(facts.jira.epic).toBe("ESC-1");
  });

  it("rejects dates that are not real calendar dates", () => {
    for (const bad of ["2026-13-01", "2026-02-30", "2026-11-00", "2025-02-29"]) {
      expect(FactsSchema.shape.date.safeParse(bad).success, bad).toBe(false);
    }
    for (const good of ["2026-11-24", "2024-02-29", "2026-12-31"]) {
      expect(FactsSchema.shape.date.safeParse(good).success, good).toBe(true);
    }
  });

  it("rejects a facts file without date:", () => {
    const dir = mkdtempSync(join(tmpdir(), "ultron-facts-"));
    const file = join(dir, "facts.yaml");
    writeFileSync(
      file,
      [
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
      ].join("\n"),
    );
    expect(() => loadFacts(file)).toThrow(/date/);
  });
});
