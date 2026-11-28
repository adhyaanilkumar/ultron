// T16 ultron sources and FakeDriver fixtures for the CLI tests (not a test file). Proven in helpers-proof.test.ts.
// Written by the independent tester. Developers never edit this folder.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FakeStep } from "../../../src/session/index.js";
import { REPO } from "./helpers.js";

export type Fixtures = Record<string, FakeStep[][]>;

/** examples/hello.ult, unchanged. */
export function helloSource(): string {
  return readFileSync(join(REPO, "examples", "hello.ult"), "utf8");
}

export const SUMMARY = { title: "A short doc", bullets: ["one", "two"], tone: "plain" };

export const HELLO_FIXTURES: Fixtures = {
  "Summarizer.init": [[]],
  "Summarizer.summarize": [[{ structured: SUMMARY }]],
};

/** The plan's usage limit stops `summarize`: the run pauses (exit 75). */
export const HELLO_USAGE_LIMIT: Fixtures = {
  "Summarizer.init": [[]],
  "Summarizer.summarize": [[{ usageLimit: true }]],
};

/** examples/reviewers.ult, unchanged, plus `extra`. No std stub: std/core.ult is implicit (spec 3.1). */
export function reviewersSource(extra = ""): string {
  return `${readFileSync(join(REPO, "examples", "reviewers.ult"), "utf8")}\n${extra}`;
}

/** A second Reviewer for the `--bind Reviewer=LenientCritic` override. */
export const LENIENT = `
agent LenientCritic extends Critic {
  constructor fromFile(rulesFile: uri) """Lenient rules in {{rulesFile}}."""
  override review(subject: ref<Doc>) -> Decision
    """Be lenient with {{subject}}."""
}
`;

/** reviewers.ult fixtures; `verdict` is what CriticGate.approve returns; `critic` is the bound Reviewer. */
export function reviewFixtures(verdict: string, critic = "StyleCritic"): Fixtures {
  return {
    [`${critic}.init`]: [[]],
    [`${critic}.review`]: [
      [
        { tool: "Write", input: { file_path: "protected/findings.md", content: "# Findings\n\n- fine\n" } },
        { structured: { verdict: "approve", comment: "style ok" } },
      ],
    ],
    "CriticGate.approve": [[{ structured: { verdict, comment: verdict === "approve" ? "ready" : "not ready yet" } }]],
  };
}

/** The doc that reviewers.ult and GATED review: `--arg doc=<DOC_REF>`, written by `writeDoc`. */
export const DOC_REF = "ult://Author/a1/public/draft.md";

/** No agents: returns its one text arg, so `--arg` values can be read back from the `result:` line. */
export const ECHO = `program Echo(x: text) {
  return x
}
`;

/** Two text args. */
export const ECHO2 = `program Echo2(a: text, b: text) {
  return { a: a, b: b }
}
`;

/** An uncaught raise: a runtime error, exit 1. */
export const BOOM = `program Boom() {
  raise CommandFailed("boom on purpose")
}
`;

/** Two programs in one module: a compile error (T05 code multiple-programs), exit 2. */
export const TWO_PROGRAMS = `program A() {
  return 1
}
program B() {
  return 2
}
`;

/** True when std/core.ult declares `agent <name>` (T16 or a later task may add the escalator classes there). */
export function coreDeclares(name: string): boolean {
  const core = readFileSync(join(REPO, "std", "core.ult"), "utf8");
  return new RegExp(`^\\s*agent\\s+${name}\\b`, "m").test(core);
}

/**
 * `try (rounds: 2)` that always fails, escalated to a FileEscalator: the run finishes with one escalation
 * (exit 3). Spec 5.1 puts `Escalator` and `FileEscalator` in std/core.ult; until they are there, this source
 * declares them itself (T15's FileEscalator is the native behind the class name).
 */
export function escalatingSource(): string {
  const decls: string[] = [];
  if (!/^\s*interface\s+Escalator\b/m.test(readFileSync(join(REPO, "std", "core.ult"), "utf8"))) {
    decls.push("interface Escalator { }");
  }
  if (!coreDeclares("FileEscalator")) decls.push("agent FileEscalator implements Escalator { }");
  return `${decls.join("\n")}
program Esc() {
  let esc = new FileEscalator()
  try (rounds: 2) {
    raise CommandFailed("still failing")
  } escalate (e) to esc
  return "finished"
}
`;
}

/** A HumanGate from std/core.ult asks on stdin: quit or EOF pauses (exit 75); an answer finishes (exit 0). */
export const GATED = `program Gated(doc: ref<Doc>) {
  let g = new HumanGate()
  let d = await approval(doc, by: g, ask: "Ship it?")
  return d
}
`;

/** An agent with `commands:`; its `go` is served by the tests' own driver, which calls mcp__ultron__run. */
export const COMMANDS = `type Ran {
  code: number
}
agent Runner {
  model: "haiku"
  tools: ["Read"]
  commands: { mark: "node mark.cjs" }
  prompt: """You run declared commands."""
  go() -> Ran """Run the mark command and report its exit code."""
}
program Cmd() {
  let r = new Runner()
  let out = r.go()
  return out
}
`;

/** The command behind `mark`: writes marker.txt (with its cwd) next to itself, exits 0. */
export const MARK_SCRIPT = `require("node:fs").writeFileSync("marker.txt", "ran in " + process.cwd() + "\\n");
`;

/** Loops forever: only `--max-steps` (or the 1M default) ends it, with LimitExceeded (exit 1). */
export const LOOP_FOREVER = `program Spin() {
  while true { let x = 1 }
  return "never"
}
`;

/** A finite loop of 30 iterations: passes with the defaults, fails under a tiny `--max-steps`. */
export const LOOP_30 = `program Thirty() {
  let last = "none"
  let xs = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z", "aa", "bb", "cc", "dd"]
  for x in xs {
    last = x
  }
  return last
}
`;

/** Six nested fn calls (call depth 6): passes with the defaults, fails under `--max-depth 3`. */
export const DEPTH_6 = `program Deep() {
  fn f6() -> text { return "bottom" }
  fn f5() -> text { return f6() }
  fn f4() -> text { return f5() }
  fn f3() -> text { return f4() }
  fn f2() -> text { return f3() }
  fn f1() -> text { return f2() }
  return f1()
}
`;
