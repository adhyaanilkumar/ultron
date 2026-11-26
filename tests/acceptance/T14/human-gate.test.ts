// T14 acceptance: HumanGate (spec 4 Gates row, 5.5 exit 75, 6.2 Gates row, decision 16). stdin is always an
// injected stream, never a TTY. Tester-written (round 0), red first: src/std/natives.ts does not exist yet.
import { afterEach, describe, expect, it } from "vitest";
import type { ObjectRef } from "../../../src/runtime/objects.js";
import {
  cleanup,
  ESC,
  make,
  markdownFiles,
  noSession,
  openStream,
  readDoc,
  refOf,
  scripted,
  settledWithin,
  validator,
  type World,
  world,
} from "./helpers.js";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) cleanup(r);
});

/** A world with a HumanGate "owner" and a Writer whose spec.md is the subject. */
async function setup(
  input: NodeJS.ReadableStream,
  opts: { signal?: AbortSignal } = {},
): Promise<{ w: World; gate: ObjectRef; subject: string }> {
  const w = await world(input, undefined, opts);
  roots.push(w.root);
  const gate = await make(w.root, w.c, "HumanGate", { name: "owner" }, "owner");
  const writer = await make(w.root, w.c, "Writer", {}, "w1");
  return { w, gate, subject: refOf(writer, "public", "spec.md") };
}

async function pausedError(p: Promise<unknown>): Promise<Record<string, unknown>> {
  const r = await settledWithin(p, 5000);
  expect(r.state, "the gate must reject with a pause, not resolve or hang").toBe("rejected");
  return (r as { error: Record<string, unknown> }).error;
}

describe("T14 HumanGate: approve and reject come back as a Decision (spec 4, 6.2 Gates row)", () => {
  it("prints the subject path and the question, then reads `approve` and a comment", async () => {
    const { w, gate, subject } = await setup(scripted("approve\nlooks good\n"));
    const d = await w.approve(gate, { subject, ask: "Is the spec ready?" });
    expect(d).toEqual({ verdict: "approve", comment: "looks good" });
    const out = w.out.text();
    expect(out).toContain("Is the spec ready?");
    expect(out).toContain("public/spec.md"); // the ref, or the resolved path (forward or back slashes)
    for (const word of ["approve", "changes", "reject", "sendBack"]) expect(out).toContain(word);
  });

  it("reject with a comment", async () => {
    const { w, gate, subject } = await setup(scripted("reject\nwrong problem\n"));
    expect(await w.approve(gate, { subject, ask: "Ok?" })).toEqual({ verdict: "reject", comment: "wrong problem" });
  });

  it("changes with a comment", async () => {
    const { w, gate, subject } = await setup(scripted("changes\nadd a constraints section\n"));
    expect(await w.approve(gate, { subject, ask: "Ok?" })).toEqual({
      verdict: "changes",
      comment: "add a constraints section",
    });
  });

  it("sendBack reads the target stage, then the comment", async () => {
    const { w, gate, subject } = await setup(scripted("sendBack\nPlanner\nthe intent is wrong\n"));
    expect(await w.approve(gate, { subject, ask: "Ok?" })).toEqual({
      verdict: "sendBack",
      to: "Planner",
      comment: "the intent is wrong",
    });
  });

  it("`ask` is optional (sdlc.vis calls `await approval(out, by: by)` with no ask)", async () => {
    const { w, gate, subject } = await setup(scripted("approve\n\n"));
    expect(await w.approve(gate, { subject })).toEqual({ verdict: "approve", comment: "" });
    expect(w.out.text()).toContain("public/spec.md");
  });

  it("verdict words are matched ignoring case and surrounding spaces; CRLF line ends work", async () => {
    const { w, gate, subject } = await setup(scripted("  APPROVE \r\nfine\r\n"));
    expect(await w.approve(gate, { subject })).toEqual({ verdict: "approve", comment: "fine" });
    const s2 = await setup(scripted("sendback\r\nSpecWriter\r\nagain\r\n"));
    expect(await s2.w.approve(s2.gate, { subject: s2.subject })).toEqual({
      verdict: "sendBack",
      to: "SpecWriter",
      comment: "again",
    });
  });

  it("a verdict followed by EOF (no comment line) gives an empty comment", async () => {
    const { w, gate, subject } = await setup(scripted("approve"));
    expect(await w.approve(gate, { subject })).toEqual({ verdict: "approve", comment: "" });
  });

  it("writes one Decision doc under the gate's object dir: frontmatter = the decision, body names the subject", async () => {
    const { w, gate, subject } = await setup(scripted("changes\nshorter please\n"));
    const before = markdownFiles(gate.dir);
    const d = await w.approve(gate, { subject, ask: "Ok?" });
    const added = markdownFiles(gate.dir).filter((p) => !before.includes(p));
    expect(added, "exactly one new .md file under the HumanGate object dir").toHaveLength(1);
    const doc = readDoc(added[0] ?? "");
    expect(doc.frontmatter).toEqual(d);
    expect(validator(w.c.schemas.types.Decision ?? {})(doc.frontmatter)).toBe(true);
    expect(doc.body).toContain("public/spec.md");
  });

  it("needs no Agent SDK session (native) and never writes ANSI escapes (spec 5.5)", async () => {
    const calls = noSession.calls;
    const { w, gate, subject } = await setup(scripted("approve\nok\n"));
    await w.approve(gate, { subject, ask: "Ok?" });
    expect(noSession.calls).toBe(calls);
    expect(w.out.text()).not.toContain(ESC);
  });

  it("two gate calls in a row on one stream each get their own answer (no lines lost or swallowed)", async () => {
    const { w, gate, subject } = await setup(scripted("approve\nfirst\nreject\nsecond\n"));
    expect(await w.approve(gate, { subject, ask: "One?" })).toEqual({ verdict: "approve", comment: "first" });
    expect(await w.approve(gate, { subject, ask: "Two?" })).toEqual({ verdict: "reject", comment: "second" });
  });

  it("answers typed later (after the question is printed) are read", async () => {
    const input = openStream();
    const { w, gate, subject } = await setup(input);
    const p = w.approve(gate, { subject, ask: "Later?" });
    await new Promise((r) => setTimeout(r, 50));
    input.write("approve\n");
    await new Promise((r) => setTimeout(r, 20));
    input.write("ok now\n");
    expect(await p).toEqual({ verdict: "approve", comment: "ok now" });
  });

  it("after answering, the gate stops reading: the stream is not left flowing (the CLI can exit)", async () => {
    const input = openStream("approve\nok\nleftover line\n");
    const { w, gate, subject } = await setup(input);
    await w.approve(gate, { subject });
    expect(input.readableFlowing).not.toBe(true);
  });

  it("bad args are refused by the contract before the gate asks anything", async () => {
    const { w, gate } = await setup(scripted("approve\nok\n"));
    await expect(w.approve(gate, { subject: "not a ref" })).rejects.toThrow();
    await expect(w.approve(gate, {})).rejects.toThrow();
    expect(w.out.text()).toBe("");
  });
});

describe("T14 HumanGate: quitting pauses the run with exit 75; resume asks again (decision 16, spec 5.5)", () => {
  it("`quit` rejects with GatePaused (exitCode 75) carrying the subject and question; no Decision doc", async () => {
    const { w, gate, subject } = await setup(scripted("quit\n"));
    const before = markdownFiles(gate.dir);
    const err = await pausedError(w.approve(gate, { subject, ask: "Ready?" }));
    expect(err).toBeInstanceOf(w.api.GatePaused);
    expect(err.name).toBe("GatePaused");
    expect(err.exitCode).toBe(75);
    expect(w.api.EXIT_PAUSED).toBe(75);
    expect(err.subject).toBe(subject);
    expect(err.ask).toBe("Ready?");
    expect(markdownFiles(gate.dir)).toEqual(before);
  });

  it("`q` also quits", async () => {
    const { w, gate, subject } = await setup(scripted("q\n"));
    const err = await pausedError(w.approve(gate, { subject }));
    expect(err.exitCode).toBe(75);
  });

  it("resume asks the same question again and takes the new answer", async () => {
    const first = await setup(scripted("quit\n"));
    await pausedError(first.w.approve(first.gate, { subject: first.subject, ask: "Ship it?" }));
    // `ultron resume` re-runs the gate call (journal, T12) in a new process with a fresh stdin.
    const second = await setup(scripted("approve\nyes\n"));
    const d = await second.w.approve(second.gate, { subject: second.subject, ask: "Ship it?" });
    expect(d).toEqual({ verdict: "approve", comment: "yes" });
    const out1 = first.w.out.text();
    const out2 = second.w.out.text();
    expect(out1).toContain("Ship it?");
    expect(out2).toContain("Ship it?");
    expect(out2).toContain("public/spec.md");
  });

  it("the same gate object can be asked again after a pause (same registry, new answer on the stream)", async () => {
    const input = openStream("quit\n");
    const { w, gate, subject } = await setup(input);
    await pausedError(w.approve(gate, { subject, ask: "Again?" }));
    input.end("reject\nno\n");
    expect(await w.approve(gate, { subject, ask: "Again?" })).toEqual({ verdict: "reject", comment: "no" });
  });
});
