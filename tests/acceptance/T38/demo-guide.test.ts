// T38 criterion 3: examples/demo/DEMO.md, and every command in it run by the test (criterion 2's live run only on
// opt-in). Written by the independent tester before any T38 code exists; developers never edit this folder.
// The block conventions are pinned in the header of helpers.ts (part C): they reuse T36's INSTALL.md convention
// and helpers (tests/acceptance/T36/helpers.ts) with one more tag, `setup`, and the placeholders <demo>, <run-id>.
// Titles carry the round-1 attack kind.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BILLING_VARS } from "../../../src/session/plan-guard.js";
import { BIN } from "../T16/helpers.js";
import {
  type Block,
  commandLines,
  type Doc,
  isShell,
  killAll,
  liveEnv,
  outputMatches,
  parseDoc,
  runProc,
  sectionOf,
  splitWords,
} from "../T36/helpers.js";
import {
  type Copy,
  demoSrc,
  denyLines,
  makeCopy,
  nodeTest,
  REPO,
  requestOf,
  runLog,
  SETS,
  type SetName,
  srcRoot,
} from "./helpers.js";

const LIVE = process.env.ULTRON_LIVE === "1" && process.env.T38_DEMO_LIVE === "1";
const TAGS = ["run", "live", "setup"] as const;
type Tag = (typeof TAGS)[number];
const T = 400_000;

const DEMO_MD = () => join(demoSrc(), "DEMO.md");
function doc(): Doc {
  if (!existsSync(DEMO_MD())) throw new Error(`${DEMO_MD()} does not exist: T38 not implemented yet`);
  return parseDoc(readFileSync(DEMO_MD(), "utf8"));
}
const tagsOf = (b: Block) => b.tags.filter((t): t is Tag => (TAGS as readonly string[]).includes(t));
function section(re: RegExp): string {
  const s = sectionOf(doc(), re);
  if (s === undefined) throw new Error(`DEMO.md has no "## " section matching ${re}`);
  return s.text;
}

let copies: Copy[] = [];
afterAll(() => {
  killAll();
  for (const c of copies) c.cleanup();
  copies = [];
});
function copy(): Copy {
  const c = makeCopy();
  copies.push(c);
  return c;
}

interface BlockRun {
  block: Block;
  problem?: string;
  output: string;
  ok: boolean;
  commands: { argv: string[]; code: number | null }[];
}

/** The fixture set a live command answers: the set whose request.txt equals its request, else pass. */
function setFor(words: string[]): SetName {
  const i = words.indexOf("--arg");
  const arg = words.slice(i + 1).find((w) => w.startsWith("request="));
  const req = arg?.slice("request=".length).trim();
  return SETS.find((s) => requestOf(s) === req) ?? "pass";
}

/**
 * Runs the blocks of `tag` top to bottom in the copy `c` (cwd). With `asFake`, each `ultron run` line of a live
 * block gets `--driver fake --fixtures fixtures/<set>` added; `env` is the child env.
 */
async function runBlocks(
  d: Doc,
  c: Copy,
  pick: (b: Block) => boolean,
  o: { asFake: boolean; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<BlockRun[]> {
  const out: BlockRun[] = [];
  const bs = d.blocks;
  let lastRun = "";
  for (let i = 0; i < bs.length; i++) {
    const b = bs[i] as Block;
    if (!isShell(b) || !pick(b)) continue;
    let j = i + 1;
    const stdin = bs[j]?.lang === "text" && bs[j]?.tags.includes("stdin") ? bs[j] : undefined;
    if (stdin) j++;
    const expectB = bs[j]?.lang === "text" && bs[j]?.tags.includes("expect") ? bs[j] : undefined;
    const r: BlockRun = { block: b, output: "", ok: false, commands: [] };
    out.push(r);
    if (expectB === undefined) {
      r.problem = `line ${b.line}: no \`\`\`text expect block after it`;
      continue;
    }
    const lines = commandLines(b);
    let codesOk = true;
    for (const [n, line] of lines.entries()) {
      let words = splitWords(line).map((w) =>
        w.replaceAll("<package>", REPO).replaceAll("<demo>", c.demo).replaceAll("<run-id>", lastRun),
      );
      if (words[0] !== "ultron") {
        r.problem = `line ${b.line}: not an ultron command: ${line}`;
        codesOk = false;
        break;
      }
      if (o.asFake && words[1] === "run") {
        words = [...words, "--driver", "fake", "--fixtures", `fixtures/${setFor(words)}`];
      }
      const isLast = n === lines.length - 1;
      const p = await runProc(process.execPath, [BIN, ...words.slice(1)], {
        cwd: c.demo,
        env: o.env,
        timeoutMs: o.timeoutMs,
        ...(isLast && stdin ? { input: stdin.body.endsWith("\n") ? stdin.body : `${stdin.body}\n` } : {}),
      });
      const text = p.stdout + p.stderr;
      lastRun = /^run: (\S+)\s*$/m.exec(p.stdout)?.[1] ?? lastRun;
      r.commands.push({ argv: words, code: p.code });
      r.output += text.endsWith("\n") || text === "" ? text : `${text}\n`;
      const want = isLast ? Number(expectB.attrs.exit ?? "0") : 0;
      if (p.code !== want) {
        codesOk = false;
        r.problem = `line ${b.line}: \`${line}\` exited ${p.code}, DEMO.md says ${want}`;
      }
    }
    r.ok = codesOk && r.problem === undefined && outputMatches(expectB.body, r.output);
    if (r.problem === undefined && !r.ok) r.problem = `line ${b.line}: output differs from the expect block`;
  }
  return out;
}

const report = (runs: BlockRun[]) =>
  runs
    .filter((x) => !x.ok)
    .map((x) => `${x.problem}\n--- output\n${x.output}`)
    .join("\n\n");

describe("T38 DEMO.md: shape", () => {
  it("[missing] examples/demo/DEMO.md exists and README.md links it", () => {
    expect(existsSync(DEMO_MD()), DEMO_MD()).toBe(true);
    if (srcRoot() === REPO) expect(readFileSync(join(REPO, "README.md"), "utf8")).toContain("examples/demo/DEMO.md");
  });

  it("[wrong type] every shell block carries exactly one of run, live, setup", () => {
    for (const b of doc().blocks.filter(isShell)) {
      expect(tagsOf(b), `line ${b.line}: \`\`\`${b.lang} ${b.tags.join(" ")}`).toHaveLength(1);
    }
  });

  it("[consumer] prerequisites: Node 20 or newer, Claude Code logged in on the viewer's own plan, no ANTHROPIC_API_KEY", () => {
    const s = section(/before you start|prerequisites|what you need/i);
    expect(s).toMatch(/node(\.js)?\s*20/i);
    expect(s).toMatch(/claude code/i);
    expect(s).toMatch(/log(ged)?[ -]?in/i);
    expect(s).toMatch(/\bplan\b/i);
    expect(s).toContain("ANTHROPIC_API_KEY");
  });

  it("[consumer] a rehearsal checklist with at least 4 items, naming the usage limit", () => {
    const s = section(/rehears/i);
    expect((s.match(/^\s*[-*] \[ \] /gm) ?? []).length).toBeGreaterThanOrEqual(4);
    expect(s).toMatch(/limit/i);
  });

  it("[consumer] what to do when a call fails or the plan limit is reached: the offline fallback and resume", () => {
    const s = section(/fail|limit|fallback|offline/i);
    expect(s).toMatch(/(plan|usage) limit/i);
    expect(s).toContain("--driver fake");
    expect(doc().text).toContain("ultron resume");
  });

  it("[consumer] expected output with timings (at least 3)", () => {
    const n = (doc().text.match(/\b\d+(\.\d+)?\s?(s|sec|seconds?|min|minutes?)\b/g) ?? []).length;
    expect(n).toBeGreaterThanOrEqual(3);
  });

  it("[missing] a setup block copies <package>/examples/demo; a live block runs mini-build.ult with no --driver", () => {
    const d = doc();
    const setup = d.blocks.filter((b) => isShell(b) && tagsOf(b)[0] === "setup");
    expect(setup.length).toBeGreaterThanOrEqual(1);
    expect(setup.some((b) => b.body.includes("examples/demo"))).toBe(true);
    const live = d.blocks.filter((b) => isShell(b) && tagsOf(b)[0] === "live");
    expect(live.length).toBeGreaterThanOrEqual(1);
    for (const b of live) {
      for (const l of commandLines(b)) {
        const w = splitWords(l);
        expect(w[0], l).toBe("ultron");
        expect(w, l).not.toContain("--driver");
        expect(w, l).not.toContain("--allow-api-key");
      }
    }
    expect(live.some((b) => commandLines(b).some((l) => /\bultron run mini-build\.ult\b/.test(l)))).toBe(true);
  });

  it("[consumer] a run block runs the offline fallback (fixtures/pass) with an approve answer, exit 0", () => {
    const d = doc();
    const at = d.blocks.findIndex(
      (b) =>
        isShell(b) &&
        tagsOf(b)[0] === "run" &&
        commandLines(b).some((l) => l.includes("--driver fake") && l.includes("fixtures/pass")),
    );
    expect(at, "no run block with --driver fake --fixtures fixtures/pass").toBeGreaterThanOrEqual(0);
    const stdin = d.blocks[at + 1];
    expect(stdin?.tags, "a ```text stdin block with the gate answers").toContain("stdin");
    expect(stdin?.body).toMatch(/^approve\s*$/m);
    const exp = d.blocks[at + 2];
    expect(exp?.tags).toContain("expect");
    expect(exp?.attrs.exit ?? "0").toBe("0");
  });
});

describe("T38 DEMO.md: every command runs", () => {
  it(
    "[consumer] the run blocks, top to bottom in one copy of the demo, give the documented output and exit codes",
    async () => {
      const c = copy();
      const runs = await runBlocks(doc(), c, (b) => tagsOf(b)[0] === "run", {
        asFake: false,
        env: c.env({ NO_COLOR: "1" }),
        timeoutMs: 180_000,
      });
      expect(runs.length).toBeGreaterThanOrEqual(2);
      expect(report(runs)).toBe("");
    },
    T,
  );

  it(
    "[indirection] each live block, run offline with --driver fake --fixtures fixtures/<its set>, fits its expect block",
    async () => {
      const d = doc();
      const live = d.blocks.filter((b) => isShell(b) && tagsOf(b)[0] === "live");
      expect(live.length).toBeGreaterThanOrEqual(1);
      for (const lb of live) {
        const c = copy();
        const runs = await runBlocks(d, c, (b) => b === lb, {
          asFake: true,
          env: c.env({ NO_COLOR: "1" }),
          timeoutMs: 180_000,
        });
        expect(report(runs)).toBe("");
      }
    },
    T,
  );

  it("[consumer] LIVE (ULTRON_LIVE=1 and T38_DEMO_LIVE=1 only; counts against the 6-run rehearsal cap): live blocks", async () => {
    // Opt-in: without both variables this test returns at once (T26 forbids conditional-run tokens).
    if (!LIVE) return;
    const env = liveEnv(BILLING_VARS);
    const d = doc();
    for (const lb of d.blocks.filter((b) => isShell(b) && tagsOf(b)[0] === "live")) {
      const c = copy();
      const runs = await runBlocks(d, c, (b) => b === lb, { asFake: false, env, timeoutMs: 900_000 });
      expect(report(runs)).toBe("");
      // criterion 2: the tests the Tester wrote pass against the Developer's code; run.log has no deny line
      expect(nodeTest(join(c.demo, "project")).code).toBe(0);
      const runs2 = join(c.demo, ".ultron", "runs");
      for (const id of existsSync(runs2) ? readdirSync(runs2) : []) {
        expect(denyLines(runLog(c, id)), `run ${id}`).toEqual([]);
      }
    }
  }, 1_800_000);
});
