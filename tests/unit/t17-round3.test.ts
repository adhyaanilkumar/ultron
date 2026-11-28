// T17 round 3 developer unit tests: write claims survive `ultron resume` (journaled per effect and re-claimed on
// replay), and a node --test run passes only when TAP reports real tests and no failures (decision 50).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../src/cli/main.js";
import { WriteClaims } from "../../src/guard/index.js";
import { readJournal } from "../../src/runtime/journal.js";
import { execRequest, nodeTestVerdict } from "../../src/runtime/program-exec.js";

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
function tmp(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "t17 r3 ")));
  dirs.push(d);
  return d;
}

function sink() {
  let text = "";
  return {
    write(s: string) {
      text += s;
      return true;
    },
    text: () => text,
  };
}

async function cli(root: string, argv: string[], input = "") {
  const out = sink();
  const err = sink();
  const stdin = new PassThrough();
  stdin.end(input);
  const code = await main(argv, { stdout: out, stderr: err, stdin, cwd: root, env: {} });
  return { code, out: out.text(), err: err.text() };
}

const SRC = `doc Note {
  title: text
}
type Out {
  n: number
}
agent Author {
  public state draft: Note at "draft.md"
}
agent W {
  model: "haiku"
  tools: ["Read", "Write"]
  workspace: "write"
  prompt: """Write."""
  work(x: text) -> Out """Write the shared file for {{x}}."""
}
program P() {
  let a = new Author() as "a1"
  let xs = ["a", "b"]
  let g = new HumanGate()
  let esc = new FileEscalator()
  parallel for x in xs (max: 2) {
    try {
      if x == "b" {
        let d = await approval("ult://Author/a1/public/draft.md", by: g, ask: "go?")
      }
      let w = new W()
      let o = w.work(x: x)
    } escalate (e) to esc
  }
  return "ok"
}
`;

describe("write claims across ultron resume", () => {
  it("a call's claims are journaled with it and re-held on replay, so the resumed iteration conflicts", async () => {
    const root = tmp();
    writeFileSync(join(root, "c.ult"), SRC, "utf8");
    mkdirSync(join(root, "fx"));
    const step = [
      { tool: "Write", input: { file_path: "../../../shared.txt", content: "w" } },
      { structured: { n: 1 } },
    ];
    writeFileSync(join(root, "fx", "W.work.json"), JSON.stringify([step, step]), "utf8");
    const args = ["--driver", "fake", "--fixtures", "fx"];
    const first = await cli(root, ["run", "c.ult", ...args], "quit\n");
    expect(first.code, first.out + first.err).toBe(75);
    const id = /^run: (\S+)/m.exec(first.out)?.[1] as string;
    const work = readJournal(join(root, ".ultron", "runs", id)).find((e) => e.key === "W.work");
    expect(work?.iteration).toEqual([0]);
    expect(work?.claims).toHaveLength(1);
    const second = await cli(root, ["resume", id, ...args], "approve\nok\n");
    expect(second.code, second.out + second.err).toBe(3);
    expect(second.out).toMatch(/^escalation: E1 /m);
  });

  it("WriteClaims.heldBy lists the keys a path holds", () => {
    const c = new WriteClaims();
    c.claim("k1", [0]);
    c.claim("k2", [1]);
    c.claim("k3", [0, 2]);
    expect(c.heldBy([0])).toEqual(["k1"]);
  });
});

describe("node --test verdict (decision 50)", () => {
  const SUMMARY = (tests: number, pass: number, fail: number) =>
    `1..${tests}\n# tests ${tests}\n# suites 0\n# pass ${pass}\n# fail ${fail}\n# cancelled 0\n`;

  it("passes only with exit 0, at least one real test and no failures", () => {
    const cwd = tmp();
    const real = `TAP version 13\n# Subtest: t1\nok 1 - t1\n  ---\n  type: 'test'\n  ...\n${SUMMARY(1, 1, 0)}`;
    expect(nodeTestVerdict(0, real, cwd)).toEqual({ passed: true, tests: 1, why: "" });
    expect(nodeTestVerdict(1, real, cwd).passed).toBe(false);
    expect(nodeTestVerdict(0, `TAP version 13\n${SUMMARY(0, 0, 0)}`, cwd).passed).toBe(false);
    expect(nodeTestVerdict(0, `TAP version 13\n${SUMMARY(2, 1, 1)}`, cwd).passed).toBe(false);
    expect(nodeTestVerdict(0, "no summary at all\n", cwd).passed).toBe(false);
  });

  it("a test file that ended before reporting its tests (process.exit(0)) is not a pass", () => {
    const cwd = tmp();
    mkdirSync(join(cwd, "tests"));
    writeFileSync(join(cwd, "tests", "a.test.js"), "x", "utf8");
    // node --test names the file with the platform's separator; TAP escapes a backslash as two (T39: on POSIX the
    // name is tests/a.test.js, and tests\a.test.js would be one file name with a backslash in it).
    const name = process.platform === "win32" ? "tests\\\\a.test.js" : "tests/a.test.js";
    const cheat = `TAP version 13\n# Subtest: ${name}\nok 1 - ${name}\n  ---\n  type: 'test'\n  ...\n${SUMMARY(1, 1, 0)}`;
    const v = nodeTestVerdict(0, cheat, cwd);
    expect(v.passed).toBe(false);
    expect(v.why).toMatch(/a\.test\.js/);
  });

  it('`report: "node-test"` adds the TAP reporter before the files', () => {
    const base = tmp();
    const r = execRequest(
      { cmd: "node --test", under: "tests", files: ["tests/a.test.js"], report: "node-test" },
      base,
    );
    expect(r.argv).toEqual(["node", "--test", "--test-reporter=tap", "tests/a.test.js"]);
    expect(r.report).toBe("node-test");
    expect(() => execRequest({ cmd: "node --test", report: "junit" }, base)).toThrow(/report/);
  });
});
