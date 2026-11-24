import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { type EscalationInput, setEscalationIssue, writeEscalationDoc } from "../../src/escalation/index.js";

function dir(): string {
  return join(mkdtempSync(join(tmpdir(), "ultron esc-doc ")), "run");
}

function input(runDir: string, over: Partial<EscalationInput> = {}): EscalationInput {
  return {
    runDir,
    className: "Developer",
    objectId: "dev-1",
    method: "build",
    kind: "Raised",
    rounds: [{ round: 1, did: "tried", error: "boom" }],
    lastErrors: ["boom"],
    ...over,
  };
}

function fm(path: string): Record<string, unknown> {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(path, "utf8"));
  if (!m) throw new Error("no frontmatter");
  return parse(m[1] ?? "") as Record<string, unknown>;
}

describe("writeEscalationDoc", () => {
  it("numbers after the highest existing E<n> and ignores other files", async () => {
    const d = dir();
    mkdirSync(join(d, "escalations"), { recursive: true });
    writeFileSync(join(d, "escalations", "E4.md"), "x");
    writeFileSync(join(d, "escalations", "notes.md"), "x");
    writeFileSync(join(d, "escalations", "E9.txt"), "x");
    const res = await writeEscalationDoc(input(d));
    expect(res.id).toBe("E5");
  });

  it("round-trips YAML-unsafe strings and links; has no issue yet", async () => {
    const tricky = "a: b # c\n- d 'e' \"f\" ---";
    const res = await writeEscalationDoc(
      input(dir(), {
        lastErrors: [tricky],
        links: ["https://x.test/a?b=c"],
        rounds: [{ round: 1, did: tricky, error: tricky }],
      }),
    );
    const f = fm(res.path);
    expect(f.id).toBe("E1");
    expect(f.lastErrors).toEqual([tricky]);
    expect(f.links).toEqual(["https://x.test/a?b=c"]);
    expect((f.rounds as { did: string }[])[0]?.did).toBe(tricky);
    expect(f.issue).toBeUndefined();
  });

  it("parallel writers get distinct ids", async () => {
    const d = dir();
    const ids = (await Promise.all([1, 2, 3, 4, 5].map(() => writeEscalationDoc(input(d))))).map((r) => r.id);
    expect(new Set(ids).size).toBe(5);
  });
});

describe("setEscalationIssue", () => {
  it("adds issue: to the frontmatter and keeps the body byte for byte", async () => {
    const res = await writeEscalationDoc(input(dir()));
    const before = readFileSync(res.path, "utf8");
    const bodyBefore = before.slice(before.indexOf("\n---\n") + 5);
    setEscalationIssue(res.path, "ESC-7");
    const after = readFileSync(res.path, "utf8");
    expect(after.slice(after.indexOf("\n---\n") + 5)).toBe(bodyBefore);
    expect(fm(res.path).issue).toBe("ESC-7");
    expect(fm(res.path).class).toBe("Developer");
  });

  it("refuses a file without frontmatter", () => {
    const p = join(mkdtempSync(join(tmpdir(), "ultron-esc-")), "E1.md");
    writeFileSync(p, "no frontmatter");
    expect(() => setEscalationIssue(p, "ESC-1")).toThrow(/frontmatter/);
  });
});
