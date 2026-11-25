// T03 acceptance, tester round-4 verification (ESC-11): a setting written two or three times, tools rules on
// every `tools:` line, inheritance from a parent with several `tools:` lines, qualified `match` labels
// (decision 38), and the examples against the real std/.
// Written by the independent tester after round 4. Developers never edit this file.
// API and conventions: see check.test.ts.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const stubStd = join(root, "tests", "fixtures", "check", "std");
const realStd = join(root, "std");

type Diag = { code: string; message: string; line: number; column: number; severity: string; file?: string };
type CheckerModule = { checkFile: (file: string, options?: { stdDir?: string }) => Promise<Diag[]> };
const CHECKER = join(root, "src", "checker", "index.ts");
const checker = async () => (await import(/* @vite-ignore */ CHECKER)) as CheckerModule;

const show = (ds: Diag[]) => ds.map((d) => `${d.line}:${d.column} ${d.code} ${d.message}`).join("\n");
/** "line:column code" for each diagnostic, sorted, so a test states the exact set it expects. */
const at = (ds: Diag[]) => ds.map((d) => `${d.line}:${d.column} ${d.code}`).sort();

const tmpRoot = mkdtempSync(join(tmpdir(), "T03 verify4 "));
let n = 0;
async function checkSource(src: string, stdDir = stubStd): Promise<Diag[]> {
  const dir = join(tmpRoot, `case ${n++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "main.vis"), src);
  return (await checker()).checkFile(join(dir, "main.vis"), { stdDir });
}

// Every Bash form earlier rounds covered: plain, other case, padded, a permission rule, a rule with a colon.
const BASH_FORMS: [string, string][] = [
  ["plain", `"Bash"`],
  ["lower case", `"bash"`],
  ["upper case", `"BASH"`],
  ["padded", `" Bash "`],
  ["permission rule", `"Bash(npm test)"`],
  ["colon rule", `"Bash:*"`],
];

describe("T03 verify 4: Bash in a second or third `tools:` line", () => {
  it.each(BASH_FORMS)("%s Bash in the 2nd of 2 lines: duplicate-setting and bash-forbidden", async (_n, v) => {
    const ds = await checkSource(`agent A {\n  model: "sonnet"\n  tools: ["Read"]\n  tools: ["Read", ${v}]\n}\n`);
    expect(at(ds), show(ds)).toEqual(["4:19 bash-forbidden", "4:3 duplicate-setting"].sort());
  });

  it.each(BASH_FORMS)("%s Bash in the 3rd of 3 lines", async (_n, v) => {
    const ds = await checkSource(
      `agent A {\n  model: "sonnet"\n  tools: ["Read"]\n  tools: ["Grep"]\n  tools: [${v}]\n}\n`,
    );
    expect(at(ds), show(ds)).toEqual(["4:3 duplicate-setting", "5:3 duplicate-setting", "5:11 bash-forbidden"].sort());
  });

  it.each(BASH_FORMS)("%s Bash in the middle of 3 lines of an abstract class", async (_n, v) => {
    const ds = await checkSource(
      `abstract agent A {\n  model: "sonnet"\n  tools: ["Read"]\n  tools: [${v}]\n  tools: ["Read"]\n}\n`,
    );
    expect(at(ds), show(ds)).toEqual(["4:11 bash-forbidden", "4:3 duplicate-setting", "5:3 duplicate-setting"].sort());
  });

  it.each([
    ["a bare string", `"Bash"`, ["4:10 bad-setting", "4:10 bash-forbidden"]],
    ["a nested list", `[["Bash"]]`, ["4:10 bad-setting", "4:12 bash-forbidden"]],
    ["an object", `{ a: "Bash" }`, ["4:10 bad-setting", "4:15 bash-forbidden"]],
  ])("Bash as %s in a later line is bad-setting and bash-forbidden", async (_n, v, want) => {
    const ds = await checkSource(`agent A {\n  model: "sonnet"\n  tools: ["Read"]\n  tools: ${v}\n}\n`);
    expect(at(ds), show(ds)).toEqual([...want, "4:3 duplicate-setting"].sort());
  });

  it("Bash in a child's 2nd line is caught even when the parent never lists it", async () => {
    const ds = await checkSource(`agent P {
  model: "sonnet"
  tools: ["Read"]
}
agent C extends P {
  tools: ["Read"]
  tools: ["Bash"]
}
`);
    expect(at(ds), show(ds)).toEqual(["7:11 bash-forbidden", "7:3 duplicate-setting", "7:3 tools-widened"].sort());
  });
});

describe("T03 verify 4: every setting is single-valued in one class body", () => {
  const KEYS: [string, string][] = [
    ["model", `"sonnet"`],
    ["tools", `["Read"]`],
    ["skills", `["s"]`],
    ["mcps", `["m"]`],
    ["hooks", `[]`],
    ["workspace", `"read"`],
    ["commands", `{ t: "npm test" }`],
    ["maxTurns", `3`],
    ["budget", `1`],
    ["prompt", `"""p"""`],
  ];

  it.each(KEYS)("`%s` written 3 times: duplicate-setting at the 2nd and 3rd key", async (k, v) => {
    const ds = await checkSource(`agent A {\n  ${k}: ${v}\n  ${k}: ${v}\n  ${k}: ${v}\n}\n`);
    expect(at(ds), show(ds)).toEqual(["3:3 duplicate-setting", "4:3 duplicate-setting"]);
  });

  it.each(KEYS)("`%s` set once in a parent and once in its child stays legal", async (k, v) => {
    const ds = await checkSource(`agent P {\n  ${k}: ${v}\n}\nagent C extends P {\n  ${k}: ${v}\n}\n`);
    expect(ds, show(ds)).toEqual([]);
  });
});

describe("T03 verify 4: tools inherited from a parent with several `tools:` lines", () => {
  it("a child using a tool only the parent's 2nd line allows is tools-widened", async () => {
    const ds = await checkSource(`agent P {
  model: "sonnet"
  tools: ["Read"]
  tools: ["Read", "Write"]
}
agent C extends P {
  tools: ["Write"]
}
`);
    expect(at(ds), show(ds)).toEqual(["4:3 duplicate-setting", "7:3 tools-widened"]);
  });

  it("the same through a middle class with no tools", async () => {
    const ds = await checkSource(`agent G {
  model: "sonnet"
  tools: ["Read"]
  tools: ["Read", "Write"]
}
agent M extends G {
}
agent C extends M {
  tools: ["Write"]
}
`);
    expect(at(ds), show(ds)).toEqual(["4:3 duplicate-setting", "9:3 tools-widened"]);
  });

  it("a non-flat later line of the parent cannot grant a tool to the child", async () => {
    const ds = await checkSource(`agent P {
  model: "sonnet"
  tools: ["Read"]
  tools: "Write"
}
agent C extends P {
  tools: ["Write"]
}
`);
    expect(at(ds), show(ds)).toEqual(["4:10 bad-setting", "4:3 duplicate-setting", "7:3 tools-widened"].sort());
  });

  it("a child within every parent line, or with no tools, adds nothing past the parent's duplicate", async () => {
    const parent = `agent P {\n  model: "sonnet"\n  tools: ["Read", "Grep"]\n  tools: ["Read", "Write"]\n}\n`;
    for (const child of [`agent C extends P {\n  tools: ["Read"]\n}\n`, `agent C extends P {\n}\n`]) {
      const ds = await checkSource(parent + child);
      expect(at(ds), show(ds)).toEqual(["4:3 duplicate-setting"]);
    }
  });

  it("a child widening only in its 2nd or 3rd line is tools-widened at that line's key", async () => {
    const parent = `agent P {\n  model: "sonnet"\n  tools: ["Read", "Grep"]\n}\n`;
    const two = await checkSource(`${parent}agent C extends P {\n  tools: ["Read"]\n  tools: ["Read", "Write"]\n}\n`);
    expect(at(two), show(two)).toEqual(["7:3 duplicate-setting", "7:3 tools-widened"]);
    const three = await checkSource(
      `${parent}agent C extends P {\n  tools: ["Read"]\n  tools: ["Grep"]\n  tools: ["Edit"]\n}\n`,
    );
    expect(at(three), show(three)).toEqual(["7:3 duplicate-setting", "8:3 duplicate-setting", "8:3 tools-widened"]);
  });
});

describe("T03 verify 4: qualified match labels (decision 38)", () => {
  const prog = (enums: string, subject: string, cases: string) =>
    `${enums}\nprogram Q(v: ${subject}) {\n  match v {\n${cases}\n  }\n}\n`;

  it("all four std Verdict values, qualified or mixed with bare labels, check clean", async () => {
    const q = await checkSource(
      prog(
        "",
        "Verdict",
        "    Verdict.approve => { }\n    Verdict.changes => { }\n    Verdict.reject => { }\n    Verdict.sendBack => { }",
      ),
    );
    expect(q, show(q)).toEqual([]);
    const mixed = await checkSource(
      prog(
        "",
        "Verdict",
        "    Verdict.approve => { }\n    changes => { }\n    Verdict.reject => { }\n    sendBack => { }",
      ),
    );
    expect(mixed, show(mixed)).toEqual([]);
  });

  it("Verdict.nope is unknown-name, with or without `_`", async () => {
    const withDefault = await checkSource(prog("", "Verdict", "    Verdict.nope => { }\n    _ => { }"));
    expect(at(withDefault), show(withDefault)).toEqual(["4:5 unknown-name"]);
    const full = await checkSource(
      prog(
        "",
        "Verdict",
        "    Verdict.approve => { }\n    Verdict.changes => { }\n    Verdict.reject => { }\n    Verdict.sendBack => { }\n    Verdict.nope => { }",
      ),
    );
    expect(at(full), show(full)).toEqual(["8:5 unknown-name"]);
  });

  it("a value of another enum (ErrorKind.Budget on a Verdict) is unknown-name", async () => {
    const ds = await checkSource(prog("", "Verdict", "    ErrorKind.Budget => { }\n    _ => { }"));
    expect(at(ds), show(ds)).toEqual(["4:5 unknown-name"]);
  });

  it("another enum with the same value names does not cover the subject's enum", async () => {
    const ds = await checkSource(prog("enum A { x, y }\nenum B { x, y }", "A", "    B.x => { }\n    B.y => { }"));
    expect(at(ds), show(ds)).toEqual(["4:3 match-not-exhaustive", "5:5 unknown-name", "6:5 unknown-name"]);
  });

  it.each([
    ["a class", "HumanGate.approve"],
    ["the subject variable", "v.approve"],
    ["a lower-case enum name", "verdict.approve"],
  ])("a label qualified by %s is unknown-name", async (_n, label) => {
    const ds = await checkSource(prog("", "Verdict", `    ${label} => { }\n    _ => { }`));
    expect(at(ds), show(ds)).toEqual(["4:5 unknown-name"]);
  });

  it("qualified labels missing a value are match-not-exhaustive", async () => {
    const ds = await checkSource(prog("", "Verdict", "    Verdict.approve => { }\n    Verdict.changes => { }"));
    expect(at(ds), show(ds)).toEqual(["3:3 match-not-exhaustive"]);
  });
});

describe("T03 verify 4: no regression against the real std/", () => {
  it.each(["core.vis", "sdlc.vis"])("std/%s checks clean against itself", async (f) => {
    const ds = await (await checker()).checkFile(join(realStd, f), { stdDir: realStd });
    expect(ds, show(ds)).toEqual([]);
  });

  it.each(["hello.vis", join("sdlc", "sdlc.vis")])("examples/%s checks clean against the real std/", async (f) => {
    const ds = await (await checker()).checkFile(join(root, "examples", f), { stdDir: realStd });
    expect(ds, show(ds)).toEqual([]);
  });

  // examples/reviewers.vis:26 declares `approve(subject, ask: text)` while the real std Gate has `ask?: text`.
  // Spec 4 (`implements`: identical signature) makes that a signature-mismatch: the example, not the checker,
  // is out of date. This pins the checker's side only, so fixing the example does not break it.
  it("implementing the real std Gate with `ask: text` (not `ask?: text`) is signature-mismatch", async () => {
    const cls = (ask: string) => `agent G implements Gate {
  model: "haiku"
  approve(subject: ref<Doc>, ${ask}) -> Decision """{{subject}}"""
}
`;
    const bad = await checkSource(cls("ask: text"), realStd);
    expect(at(bad), show(bad)).toEqual(["3:3 signature-mismatch"]);
    const ok = await checkSource(cls("ask?: text"), realStd);
    expect(ok, show(ok)).toEqual([]);
  });

  it("the std stub's WaveLog matches the real one: a program using it checks clean against both", async () => {
    const src = `import "std/sdlc.vis"
program P(tasks: ref<TaskList>, w: Wave) {
  let log = new WaveLog(wave: w, tasks: tasks)
  for t in w.tasks {
    if log.due(task: t.id) { log.passed(task: t.id) }
    log.escalated(task: t.id, escalation: "E1", kind: Budget, doc: "x.md")
  }
  let r: ref<WaveReport> = log.report()
  let m = log.limit(max: 3)
}
`;
    for (const std of [stubStd, realStd]) {
      const ds = await checkSource(src, std);
      expect(ds, `${std}\n${show(ds)}`).toEqual([]);
    }
  });
});
