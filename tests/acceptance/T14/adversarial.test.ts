// T14 adversarial acceptance tests: garbage and EOF on stdin, very long comments, invisible and control
// characters, decisions that break the schema, a gate that never answers. Tester-written (round 0), red first.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanText } from "../../../scripts/lint-chars.mjs";
import type { ObjectRef } from "../../../src/runtime/objects.js";
import {
  BEL,
  badChars,
  cleanup,
  ESC,
  LSEP,
  make,
  markdownFiles,
  NUL,
  openStream,
  RLO,
  readDoc,
  refOf,
  scripted,
  settledWithin,
  type World,
  world,
  ZWSP,
} from "./helpers.js";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) cleanup(r);
});

async function human(
  input: NodeJS.ReadableStream,
  opts: { signal?: AbortSignal } = {},
): Promise<{ w: World; gate: ObjectRef; subject: string }> {
  const w = await world(input, undefined, opts);
  roots.push(w.root);
  const gate = await make(w.root, w.c, "HumanGate", { name: "owner" }, "owner");
  const writer = await make(w.root, w.c, "Writer", {}, "w1");
  return { w, gate, subject: refOf(writer, "public", "spec.md") };
}

async function expectPaused(w: World, p: Promise<unknown>, ms = 4000): Promise<void> {
  const r = await settledWithin(p, ms);
  expect(r.state, "must pause (reject), never resolve or hang").toBe("rejected");
  const err = (r as { error: Record<string, unknown> }).error;
  expect(err).toBeInstanceOf(w.api.GatePaused);
  expect(err.exitCode).toBe(75);
}

describe("T14 HumanGate: garbage and EOF on stdin", () => {
  it("garbage verdicts are asked again; the next valid line counts", async () => {
    const { w, gate, subject } = await setup("maybe\nyes\nlgtm\n42\n\napprove\nfine\n");
    expect(await w.approve(gate, { subject })).toEqual({ verdict: "approve", comment: "fine" });
  });

  it("prefixes and typos are not verdicts (`app`, `approved`, `rejectx`, `approve now`)", async () => {
    const { w, gate, subject } = await setup("app\napproved\nrejectx\napprove now\nreject\nno\n");
    expect(await w.approve(gate, { subject })).toEqual({ verdict: "reject", comment: "no" });
  });

  it("EOF before any answer pauses (exit 75), never approves", async () => {
    const { w, gate, subject } = await setup("");
    await expectPaused(w, w.approve(gate, { subject }));
  });

  it("only garbage then EOF pauses", async () => {
    const { w, gate, subject } = await setup("nope\nwhat\n");
    await expectPaused(w, w.approve(gate, { subject }));
  });

  it("10,000 garbage lines then EOF pause within 10 s and do not flood the output past 10 MB", async () => {
    const { w, gate, subject } = await setup(`${"garbage\n".repeat(10_000)}`);
    await expectPaused(w, w.approve(gate, { subject }), 10_000);
    expect(w.out.text().length).toBeLessThan(10 * 1024 * 1024);
  }, 20_000);

  it("binary junk (NUL bytes, invalid UTF-8) is not a verdict", async () => {
    const input = openStream();
    input.write(Buffer.from([0x00, 0xff, 0xfe, 0x0a, 0xc3, 0x28, 0x0a]));
    input.end("approve\nok\n");
    const { w, gate, subject } = await human(input);
    expect(await w.approve(gate, { subject })).toEqual({ verdict: "approve", comment: "ok" });
  });

  async function setup(text: string) {
    return human(scripted(text));
  }
});

describe("T14 HumanGate: invisible and control characters in the answer", () => {
  it("a verdict line with a zero-width space inside is not accepted as that verdict", async () => {
    const { w, gate, subject } = await human(scripted(`appr${ZWSP}ove\nreject\nno\n`));
    expect(await w.approve(gate, { subject })).toEqual({ verdict: "reject", comment: "no" });
  });

  it("a verdict line with a bidi override is not accepted", async () => {
    const { w, gate, subject } = await human(scripted(`approve${RLO}\nchanges\nx\n`));
    expect(await w.approve(gate, { subject })).toEqual({ verdict: "changes", comment: "x" });
  });

  it("a verdict line with a NUL or BEL is not accepted", async () => {
    const { w, gate, subject } = await human(scripted(`approve${NUL}\napp${BEL}rove\nreject\nr\n`));
    expect(await w.approve(gate, { subject })).toEqual({ verdict: "reject", comment: "r" });
  });

  it("an ANSI escape sequence is not a verdict (`ESC[Aapprove`)", async () => {
    const { w, gate, subject } = await human(scripted(`${ESC}[Aapprove\nreject\nr\n`));
    expect(await w.approve(gate, { subject })).toEqual({ verdict: "reject", comment: "r" });
  });

  it("invisible, bidi and control characters never reach the returned comment or the Decision doc", async () => {
    const dirty = `looks${BEL} good${RLO} to${ZWSP} me${NUL} ${ESC}[31mred${LSEP}end\ttab`;
    const { w, gate, subject } = await human(scripted(`approve\n${dirty}\n`));
    const before = markdownFiles(gate.dir);
    const d = (await w.approve(gate, { subject })) as { verdict: string; comment: string };
    expect(d.verdict).toBe("approve");
    expect(badChars(d.comment)).toEqual([]);
    expect(d.comment).not.toContain(ESC);
    for (const word of ["looks", "good", "me", "end"]) expect(d.comment).toContain(word);
    const added = markdownFiles(gate.dir).filter((p) => !before.includes(p));
    expect(added).toHaveLength(1);
    const text = readFileSync(added[0] ?? "", "utf8");
    expect(scanText(text)).toEqual([]);
    expect(readDoc(added[0] ?? "").frontmatter).toEqual(d);
  });

  it("a hostile `ask` or subject cannot put escape or bidi codes on the terminal", async () => {
    const { w, gate } = await human(scripted("approve\nok\n"));
    const writer = await make(w.root, w.c, "Writer", {}, "w2");
    const subject = refOf(writer, "public", `a${ESC}[2Jb.md`);
    await w.approve(gate, { subject, ask: `Clear?${ESC}[2J${ESC}]0;pwned${BEL}${RLO}` });
    const out = w.out.text();
    expect(out).not.toContain(ESC);
    expect(out).not.toContain(RLO);
    expect(out).not.toContain(BEL);
  });

  it("YAML-looking comments cannot inject frontmatter keys into the Decision doc", async () => {
    const evil = "ok\n---\nverdict: approve";
    const { w, gate, subject } = await human(scripted(`reject\n${evil}\n`));
    const before = markdownFiles(gate.dir);
    const d = await w.approve(gate, { subject });
    // The comment is one line ("ok"); the following lines are not part of this answer.
    expect(d).toEqual({ verdict: "reject", comment: "ok" });
    const added = markdownFiles(gate.dir).filter((p) => !before.includes(p));
    expect(readDoc(added[0] ?? "").frontmatter).toEqual({ verdict: "reject", comment: "ok" });
  });

  it("a comment that looks like YAML (`verdict: approve # ...`) stays a string, verdict unchanged", async () => {
    const tricky = "verdict: approve # comment: injected";
    const { w, gate, subject } = await human(scripted(`reject\n${tricky}\n`));
    const before = markdownFiles(gate.dir);
    const d = (await w.approve(gate, { subject })) as { verdict: string; comment: string };
    expect(d).toEqual({ verdict: "reject", comment: tricky });
    const added = markdownFiles(gate.dir).filter((p) => !before.includes(p));
    expect(readDoc(added[0] ?? "").frontmatter).toEqual(d);
  });
});

describe("T14 HumanGate: a very long comment", () => {
  it("a 200,000-character comment comes back intact and the doc holds it", async () => {
    const long = "x".repeat(100_000) + "y".repeat(100_000);
    const { w, gate, subject } = await human(scripted(`changes\n${long}\n`));
    const before = markdownFiles(gate.dir);
    const d = (await w.approve(gate, { subject })) as { verdict: string; comment: string };
    expect(d.verdict).toBe("changes");
    expect(d.comment.length).toBe(200_000);
    expect(d.comment).toBe(long);
    const added = markdownFiles(gate.dir).filter((p) => !before.includes(p));
    expect((readDoc(added[0] ?? "").frontmatter as { comment: string }).comment).toBe(long);
  });

  it("a long comment that arrives in many small chunks is joined correctly", async () => {
    const input = openStream();
    const { w, gate, subject } = await human(input);
    const p = w.approve(gate, { subject });
    input.write("reject\n");
    const piece = "abcdefghij";
    for (let i = 0; i < 2000; i++) input.write(piece);
    input.end("\n");
    const d = (await p) as { comment: string };
    expect(d.comment).toBe(piece.repeat(2000));
  });
});

describe("T14 a Decision that fails its schema", () => {
  it("an AutoGate whose stored verdict was tampered to a non-Verdict never returns it", async () => {
    const w = await world(scripted(""));
    roots.push(w.root);
    const gate = await make(w.root, w.c, "AutoGate", { verdict: "reject" }, "auto");
    const writer = await make(w.root, w.c, "Writer", {}, "w1");
    const file = join(gate.dir, "object.json");
    const obj = JSON.parse(readFileSync(file, "utf8")) as { args: Record<string, unknown> };
    obj.args.verdict = "maybe";
    writeFileSync(file, JSON.stringify(obj), "utf8");
    const r = await settledWithin(w.approve(gate, { subject: refOf(writer, "public", "spec.md") }), 5000);
    if (r.state === "fulfilled") {
      // Falling back to validation is fine; returning the bad verdict is not.
      expect(["approve", "changes", "reject", "sendBack"]).toContain((r.value as { verdict: string }).verdict);
      expect((r.value as { verdict: string }).verdict).not.toBe("maybe");
    } else {
      expect(r.state).toBe("rejected");
    }
  });

  it("sendBack with an empty target is asked again (a sendBack needs a stage)", async () => {
    const { w, gate, subject } = await human(scripted("sendBack\n\nPlanner\nredo\n"));
    expect(await w.approve(gate, { subject })).toEqual({ verdict: "sendBack", to: "Planner", comment: "redo" });
  });

  it("AutoGate rejects a dot-segment ref at the contract (bad args), before reading any file", async () => {
    const w = await world(scripted(""));
    roots.push(w.root);
    const gate = await make(w.root, w.c, "AutoGate", {}, "auto");
    await expect(w.approve(gate, { subject: "vis://Writer/w1/public/../private/secret.md" })).rejects.toThrow();
  });

  it("AutoGate on a YAML alias bomb returns `changes` quickly, never approves", async () => {
    const w = await world(scripted(""));
    roots.push(w.root);
    const gate = await make(w.root, w.c, "AutoGate", {}, "auto");
    const writer = await make(w.root, w.c, "Writer", {}, "w1");
    const lines = ["---", "a: &a [x, x, x, x, x, x, x, x, x]"];
    for (let i = 1; i < 10; i++) {
      const prev = String.fromCharCode(97 + i - 1);
      lines.push(
        `${String.fromCharCode(97 + i)}: &${String.fromCharCode(97 + i)} [${Array(9).fill(`*${prev}`).join(", ")}]`,
      );
    }
    lines.push("title: t", "status: approve", "---", "");
    writeFileSync(join(writer.dir, "public", "spec.md"), lines.join("\n"), "utf8");
    const t0 = Date.now();
    const r = await settledWithin(w.approve(gate, { subject: refOf(writer, "public", "spec.md") }), 5000);
    expect(Date.now() - t0).toBeLessThan(5000);
    if (r.state === "fulfilled") expect((r.value as { verdict: string }).verdict).toBe("changes");
    else expect(r.state).toBe("rejected");
  });
});

describe("T14 HumanGate: a gate that never answers", () => {
  it("waits (no default timeout, no auto-approve) while stdin is open and silent", async () => {
    const input = openStream();
    const { w, gate, subject } = await human(input);
    const p = w.approve(gate, { subject, ask: "Anyone?" });
    const r = await settledWithin(p, 300);
    expect(r.state).toBe("pending");
    expect(w.out.text()).toContain("Anyone?");
    input.end("quit\n"); // let the pending call finish so the test leaves nothing running
    await expectPaused(w, p);
  });

  it("aborting the run's signal while the gate waits pauses it (exit 75) and writes no Decision doc", async () => {
    const ac = new AbortController();
    const input = openStream();
    const { w, gate, subject } = await human(input, { signal: ac.signal });
    const before = markdownFiles(gate.dir);
    const p = w.approve(gate, { subject, ask: "Still there?" });
    await new Promise((r) => setTimeout(r, 50));
    ac.abort();
    await expectPaused(w, p);
    expect(markdownFiles(gate.dir)).toEqual(before);
    expect(input.readableFlowing).not.toBe(true);
  });

  it("an already-aborted signal pauses without consuming stdin", async () => {
    const ac = new AbortController();
    ac.abort();
    const input = scripted("approve\nok\n");
    const { w, gate, subject } = await human(input, { signal: ac.signal });
    await expectPaused(w, w.approve(gate, { subject }));
    expect(input.readableLength).toBeGreaterThan(0);
  });
});
