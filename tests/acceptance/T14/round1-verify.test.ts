// T14 round 1 verification (tester). Probes past the round-0 tests. Each `describe` says whether it is a
// passing probe (the check holds) or a gap: REAL (fails until fixed) or ADVISORY (documented, passes).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanText } from "../../../scripts/lint-chars.mjs";
import { ERROR_KINDS } from "../../../src/escalation/index.js";
import type { ObjectRef } from "../../../src/runtime/objects.js";
import {
  cleanup,
  compileOk,
  make,
  markdownFiles,
  openStream,
  REPO,
  readCore,
  readDoc,
  refOf,
  scripted,
  settledWithin,
  type World,
  world,
} from "./helpers.js";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) cleanup(r);
});

async function human(
  input: NodeJS.ReadableStream,
  opts: { signal?: AbortSignal } = {},
  gateArgs: Record<string, unknown> = { name: "owner" },
): Promise<{ w: World; gate: ObjectRef; subject: string }> {
  const w = await world(input, undefined, opts);
  roots.push(w.root);
  const gate = await make(w.root, w.c, "HumanGate", gateArgs, "owner");
  const writer = await make(w.root, w.c, "Writer", {}, "w1");
  return { w, gate, subject: refOf(writer, "public", "spec.md") };
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

describe("GAP (REAL): concurrent HumanGate calls on one stdin (sdlc.vis gates inside `parallel for`)", () => {
  // spec 3.6: `gated(stage: dev, out: dev.planWork(), by: owner)` runs inside `parallel for t in wave.tasks
  // (max: 3)`, so two HumanGate questions can be open at once on the one terminal. Each must get its own
  // whole answer (verdict + comment), in question order, and neither may hang.
  it("two concurrent approvals each get their own answer, and both finish", async () => {
    const input = openStream();
    const { w, gate, subject } = await human(input);
    const a = w.approve(gate, { subject, ask: "First?" });
    const b = w.approve(gate, { subject, ask: "Second?" });
    await tick();
    input.write("approve\nA comment\n");
    await tick();
    input.write("reject\nB comment\n");
    const ra = await settledWithin(a, 3000);
    const rb = await settledWithin(b, 3000);
    input.end();
    expect(ra).toEqual({ state: "fulfilled", value: { verdict: "approve", comment: "A comment" } });
    expect(rb).toEqual({ state: "fulfilled", value: { verdict: "reject", comment: "B comment" } });
  });

  it("with the answers already typed ahead, each concurrent call still gets its own verdict and comment", async () => {
    const { w, gate, subject } = await human(scripted("approve\nA comment\nreject\nB comment\n"));
    const a = w.approve(gate, { subject, ask: "First?" });
    const b = w.approve(gate, { subject, ask: "Second?" });
    expect(await settledWithin(a, 3000)).toEqual({
      state: "fulfilled",
      value: { verdict: "approve", comment: "A comment" },
    });
    expect(await settledWithin(b, 3000)).toEqual({
      state: "fulfilled",
      value: { verdict: "reject", comment: "B comment" },
    });
  });

  it("the second question is printed only after the first is answered (no interleaved prompts)", async () => {
    const input = openStream();
    const { w, gate, subject } = await human(input);
    const a = w.approve(gate, { subject, ask: "First?" });
    const b = w.approve(gate, { subject, ask: "Second?" });
    await tick();
    expect(w.out.text()).toContain("First?");
    expect(w.out.text(), "Second? must wait until First? is answered").not.toContain("Second?");
    input.end("approve\nx\nreject\ny\n");
    await settledWithin(Promise.allSettled([a, b]), 3000);
  });
});

describe("ADVISORY: one stdin line has no size cap", () => {
  // The spec sets no limit; the reader joins parts only at LF, so it is linear. 8 MB without a newline is
  // read and kept whole. A cap (with a clear message) would bound memory on a runaway pipe; not required.
  it("an 8 MB comment with no trailing newline is accepted whole within 10 s", async () => {
    const big = "z".repeat(8 * 1024 * 1024);
    const { w, gate, subject } = await human(scripted(`approve\n${big}`));
    const r = await settledWithin(w.approve(gate, { subject }), 10_000);
    expect(r.state).toBe("fulfilled");
    expect(((r as { value: { comment: string } }).value.comment ?? "").length).toBe(big.length);
  }, 20_000);
});

describe("ADVISORY: sendBack with no `to`", () => {
  // spec 4 Gates row: Decision {verdict, to?: text, comment}; `to` is optional, so AutoGate(verdict: sendBack)
  // returning no `to` meets the contract. Note: sdlc.ult's `gated` handles only `changes` and `reject`, so a
  // sendBack there falls through as if approved; that is a T11/T17 concern, not T14's.
  it("AutoGate(verdict: sendBack) returns a valid Decision", async () => {
    const w = await world(scripted(""));
    roots.push(w.root);
    const gate = await make(w.root, w.c, "AutoGate", { verdict: "sendBack" }, "auto");
    const writer = await make(w.root, w.c, "Writer", {}, "w1");
    const d = (await w.approve(gate, { subject: refOf(writer, "public", "spec.md") })) as Record<string, unknown>;
    expect(d.verdict).toBe("sendBack");
  });

  it("HumanGate sendBack never returns without a non-empty `to`", async () => {
    const { w, gate, subject } = await human(scripted("sendBack\n   \n\t\nPlanner\nc\n"));
    const d = (await w.approve(gate, { subject })) as Record<string, unknown>;
    expect(d.to).toBe("Planner");
  });
});

describe("PROBE: Decision doc writes stay in the gate's own folder", () => {
  it("a hostile gate name or subject does not move the doc; it lands under <gate>/public/decisions/", async () => {
    const { w, gate } = await human(scripted("approve\nok\n"), {}, { name: "../../../escape" });
    const writer = await make(w.root, w.c, "Writer", {}, "w9");
    const before = markdownFiles(w.root);
    await w.approve(gate, { subject: refOf(writer, "public", "x/y/..z.md"), ask: "../../q" });
    const added = markdownFiles(w.root).filter((p) => !before.includes(p));
    expect(added).toHaveLength(1);
    expect((added[0] ?? "").startsWith(join(gate.dir, "public", "decisions"))).toBe(true);
    expect(scanText(readFileSync(added[0] ?? "", "utf8"))).toEqual([]);
  });

  it("comments with backslash-u, quotes, colons and `---` round-trip through the doc and pass lint-chars", async () => {
    const tricky = `a ${String.fromCodePoint(0x5c)}u0041 "q" : --- # x 'y'`;
    const { w, gate, subject } = await human(scripted(`changes\n${tricky}\n`));
    const d = await w.approve(gate, { subject });
    const doc = markdownFiles(gate.dir).find((p) => p.includes("decisions"));
    const text = readFileSync(doc ?? "", "utf8");
    expect(scanText(text)).toEqual([]);
    expect(readDoc(doc ?? "").frontmatter).toEqual(d);
    expect((d as { comment: string }).comment).toBe(tricky);
  });
});

describe("PROBE: ErrorKind parity and core.vis with the examples", () => {
  it("ErrorKind equals T15's ERROR_KINDS (which T10's session errors use)", () => {
    const values = compileOk(readCore()).schemas.types.ErrorKind?.enum;
    expect(values).toEqual([...ERROR_KINDS]);
  });

  it("core.vis + hello.vis and core.vis + reviewers.vis compile with zero errors", () => {
    for (const ex of ["hello.ult", "reviewers.ult"]) {
      compileOk(`${readCore()}\n${readFileSync(join(REPO, "examples", ex), "utf8")}`);
    }
  });
});

describe("PROBE: pausing mid-comment, then resume", () => {
  it("abort after the verdict but before the comment pauses, writes no doc; resume asks the whole question", async () => {
    const ac = new AbortController();
    const input = openStream("approve\n");
    const { w, gate, subject } = await human(input, { signal: ac.signal });
    const before = markdownFiles(gate.dir);
    const p = w.approve(gate, { subject, ask: "Mid?" });
    await tick();
    ac.abort();
    const r = await settledWithin(p, 3000);
    expect(r.state).toBe("rejected");
    expect((r as { error: { exitCode?: number } }).error.exitCode).toBe(75);
    expect(markdownFiles(gate.dir)).toEqual(before);
    const again = await human(scripted("reject\nno\n"));
    expect(await again.w.approve(again.gate, { subject: again.subject, ask: "Mid?" })).toEqual({
      verdict: "reject",
      comment: "no",
    });
    expect(again.w.out.text()).toContain("Mid?");
  });
});

describe("PROBE: CRLF input and Unicode lookalikes", () => {
  it("CRLF throughout, including a CR-only blank line, works for sendBack", async () => {
    const { w, gate, subject } = await human(scripted("\r\nsendBack\r\n\r\nPlanner\r\nredo it\r\n"));
    expect(await w.approve(gate, { subject })).toEqual({ verdict: "sendBack", to: "Planner", comment: "redo it" });
  });

  it("lookalike verdicts (Cyrillic a, fullwidth letters, combining accent) are not verdicts", async () => {
    const cyr = `${String.fromCodePoint(0x0430)}pprove`;
    const full = [..."approve"].map((c) => String.fromCodePoint((c.codePointAt(0) ?? 0) + 0xfee0)).join("");
    const comb = `approve${String.fromCodePoint(0x0301)}`;
    const { w, gate, subject } = await human(scripted(`${cyr}\n${full}\n${comb}\nchanges\nc\n`));
    expect(await w.approve(gate, { subject })).toEqual({ verdict: "changes", comment: "c" });
  });
});
