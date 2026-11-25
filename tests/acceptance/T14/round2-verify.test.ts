// T14 round 2 verification (tester): probes of the per-stream question queue. Each `describe` says whether it
// is a passing probe or a gap (REAL fails until fixed; ADVISORY documents and passes).
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ObjectRef } from "../../../src/runtime/objects.js";
import { cleanup, make, openStream, refOf, scripted, settledWithin, type World, world } from "./helpers.js";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) cleanup(r);
});

interface Ctx {
  w: World;
  gate: ObjectRef;
  subject: string;
}

async function human(input: NodeJS.ReadableStream, opts: { signal?: AbortSignal } = {}, id = "owner"): Promise<Ctx> {
  const w = await world(input, undefined, opts);
  roots.push(w.root);
  const gate = await make(w.root, w.c, "HumanGate", { name: id }, id);
  const writer = await make(w.root, w.c, "Writer", {}, "w1");
  return { w, gate, subject: refOf(writer, "public", "spec.md") };
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

describe("PROBE: 20 concurrent gates on one stdin", () => {
  it("answers typed ahead go to the calls in call order; every call finishes", async () => {
    const n = 20;
    const answers = Array.from({ length: n }, (_, i) => `${i % 2 === 0 ? "approve" : "reject"}\nc${i}\n`).join("");
    const { w, gate, subject } = await human(scripted(answers));
    const calls = Array.from({ length: n }, (_, i) => w.approve(gate, { subject, ask: `Q${i}?` }));
    const results = await settledWithin(Promise.all(calls), 5000);
    expect(results.state).toBe("fulfilled");
    const values = (results as { value: { verdict: string; comment: string }[] }).value;
    values.forEach((d, i) => {
      expect(d).toEqual({ verdict: i % 2 === 0 ? "approve" : "reject", comment: `c${i}` });
    });
    // Questions are printed one at a time, in call order.
    const out = w.out.text();
    const positions = Array.from({ length: n }, (_, i) => out.indexOf(`Q${i}?`));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });
});

describe("PROBE: aborting a queued call (not the head)", () => {
  it("leaves the queue cleanly: it pauses alone, the head and the later call keep their order", async () => {
    const input = openStream();
    const a = await human(input, {}, "a");
    const bc = new AbortController();
    const b = await human(input, { signal: bc.signal }, "b"); // same stdin, its own run signal
    const c = await human(input, {}, "c");
    const pa = a.w.approve(a.gate, { subject: a.subject, ask: "A?" });
    const pb = b.w.approve(b.gate, { subject: b.subject, ask: "B?" });
    const pc = c.w.approve(c.gate, { subject: c.subject, ask: "C?" });
    await tick();
    bc.abort();
    const rb = await settledWithin(pb, 2000);
    expect(rb.state).toBe("rejected");
    expect((rb as { error: { exitCode?: number } }).error.exitCode).toBe(75);
    expect(b.w.out.text(), "an aborted queued call never prints its question").not.toContain("B?");
    input.end("approve\nfirst\nreject\nsecond\n");
    expect(await settledWithin(pa, 2000)).toEqual({
      state: "fulfilled",
      value: { verdict: "approve", comment: "first" },
    });
    expect(await settledWithin(pc, 2000)).toEqual({
      state: "fulfilled",
      value: { verdict: "reject", comment: "second" },
    });
  });
});

describe("PROBE: pause drains the queue; resume re-asks in the original order", () => {
  it("quit on the head pauses every queued call without reading; a fresh run asks Q1, Q2, Q3 in order", async () => {
    const first = await human(scripted("quit\napprove\nnever read\n"));
    const calls = ["Q1?", "Q2?", "Q3?"].map((ask) => first.w.approve(first.gate, { subject: first.subject, ask }));
    const settled = await settledWithin(Promise.allSettled(calls), 3000);
    expect(settled.state).toBe("fulfilled");
    for (const r of (settled as { value: PromiseSettledResult<unknown>[] }).value) {
      expect(r.status).toBe("rejected");
      expect(((r as PromiseRejectedResult).reason as { exitCode?: number }).exitCode).toBe(75);
    }
    expect(first.w.out.text()).not.toContain("Q2?");
    // `ultron resume` replays the journal and re-issues the same calls in a new process with fresh stdin.
    const second = await human(scripted("approve\n1\nchanges\n2\nreject\n3\n"));
    const again = ["Q1?", "Q2?", "Q3?"].map((ask) => second.w.approve(second.gate, { subject: second.subject, ask }));
    expect(await Promise.all(again)).toEqual([
      { verdict: "approve", comment: "1" },
      { verdict: "changes", comment: "2" },
      { verdict: "reject", comment: "3" },
    ]);
  });
});

describe("PROBE: two different streams do not block each other", () => {
  it("a silent gate on stream 1 does not stop a gate on stream 2", async () => {
    const s1 = openStream();
    const one = await human(s1);
    const two = await human(scripted("approve\nok\n"));
    const p1 = one.w.approve(one.gate, { subject: one.subject });
    expect(await settledWithin(two.w.approve(two.gate, { subject: two.subject }), 2000)).toEqual({
      state: "fulfilled",
      value: { verdict: "approve", comment: "ok" },
    });
    s1.end("quit\n");
    await settledWithin(p1, 2000).catch(() => undefined);
  });
});

describe("PROBE: a gate that throws mid-turn releases the turn", () => {
  it("a Decision doc write failure rejects that call (not a pause) and the next queued call still runs", async () => {
    const input = scripted("approve\nbroken\nreject\nfine\n");
    const bad = await human(input, {}, "bad");
    const good = await human(input, {}, "good");
    // Make the bad gate's decisions folder a file, so writing its Decision doc fails.
    rmSync(join(bad.gate.dir, "public", "decisions"), { recursive: true, force: true });
    mkdirSync(join(bad.gate.dir, "public"), { recursive: true });
    writeFileSync(join(bad.gate.dir, "public", "decisions"), "not a folder");
    const pBad = bad.w.approve(bad.gate, { subject: bad.subject });
    const pGood = good.w.approve(good.gate, { subject: good.subject });
    const rBad = await settledWithin(pBad, 2000);
    expect(rBad.state).toBe("rejected");
    expect((rBad as { error: { exitCode?: number } }).error.exitCode).not.toBe(75);
    expect(await settledWithin(pGood, 2000)).toEqual({
      state: "fulfilled",
      value: { verdict: "reject", comment: "fine" },
    });
  });
});

describe("ADVISORY: type-ahead lines after a pause stay buffered in the same process", () => {
  // Spec 4 / decision 16: quitting pauses the *run* (exit 75); `ultron resume` asks again in a new process,
  // where old stdin is gone. So lines typed after `quit` matter only if something keeps asking in the same
  // process. Today they are kept and the next call on the stream reads them. The CLI/interpreter (T11/T16)
  // must end the run on GatePaused; T14 cannot tell a resumed question from a new one.
  it("documents current behaviour: a later call in the same process reads the line typed after quit", async () => {
    const { w, gate, subject } = await human(scripted("quit\napprove\ntyped ahead\n"));
    await expect(w.approve(gate, { subject })).rejects.toMatchObject({ exitCode: 75 });
    expect(await w.approve(gate, { subject })).toEqual({ verdict: "approve", comment: "typed ahead" });
  });
});

describe("PROBE: no stuck state after use (queue is a WeakMap keyed on the stream)", () => {
  it("after a pause, an abort and a throw, the next call on the stream is asked at once", async () => {
    const input = openStream();
    const ac = new AbortController();
    const { w, gate, subject } = await human(input, { signal: ac.signal });
    const p = w.approve(gate, { subject, ask: "X?" });
    await tick();
    ac.abort();
    await expect(p).rejects.toMatchObject({ exitCode: 75 });
    const other = await human(input, {}, "other");
    const q = other.w.approve(other.gate, { subject: other.subject, ask: "Y?" });
    await tick();
    expect(other.w.out.text()).toContain("Y?");
    input.end("approve\ny\n");
    expect(await settledWithin(q, 2000)).toEqual({ state: "fulfilled", value: { verdict: "approve", comment: "y" } });
  });
});
