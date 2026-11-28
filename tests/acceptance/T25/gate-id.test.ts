// T25 item 3 (spec decision 37): each gate question shows a stable id (gate object + loop iteration path from
// the interpreter's call context) and exposes it for the journal (T12). On a TTY, lines typed before the
// question is printed are dropped; piped stdin keeps its buffer (T14 stays green). Tester-written, red first.
import { afterEach, describe, expect, it } from "vitest";
import type { ClassIR } from "../../../src/compiler/index.js";
import { NativeRegistry } from "../../../src/runtime/natives.js";
import type { ObjectRef } from "../../../src/runtime/objects.js";
import { loadInterpreter, makeWorld, noRunner, options, type World as T11World } from "../T11/helpers.js";
import {
  cleanup,
  make,
  markdownFiles,
  openStream,
  readDoc,
  refOf,
  scripted,
  settledWithin,
  type World,
  world,
} from "../T14/helpers.js";
import {
  buildWith,
  expectedQuestionId,
  exported,
  invokeWith,
  type NativeContext,
  tick,
  ttyStream,
  waitForText,
} from "./helpers.js";
import { P } from "./programs.js";

const roots: string[] = [];
let t11: T11World | undefined;
afterEach(() => {
  for (const r of roots.splice(0)) cleanup(r);
  t11?.cleanup();
  t11 = undefined;
});

async function setup(
  input: NodeJS.ReadableStream,
): Promise<{ w: World; gate: ObjectRef; subject: string; ir: ClassIR }> {
  const w = await world(input);
  roots.push(w.root);
  const gate = await make(w.root, w.c, "HumanGate", { name: "owner" }, "owner");
  const writer = await make(w.root, w.c, "Writer", {}, "w1");
  const ir = w.c.classes.HumanGate as ClassIR;
  return { w, gate, subject: refOf(writer, "public", "spec.md"), ir };
}

type QuestionId = (self: { class: string; id: string }, iteration?: number[]) => string;

describe("T25 question ids: format and export (decision 37)", () => {
  it("questionId() from src/std/natives.ts gives <gateObjectId>@[i,j] (the format T13 and T12 use)", async () => {
    const questionId = await exported<QuestionId>("questionId", "src", "std", "natives.ts");
    expect(questionId({ class: "HumanGate", id: "owner" }, [0, 2])).toBe("owner@[0,2]");
    expect(questionId({ class: "HumanGate", id: "g1" }, [0])).toBe("g1@[0]");
    expect(questionId({ class: "HumanGate", id: "owner" }, [])).toBe("owner@[]");
    expect(questionId({ class: "HumanGate", id: "owner" })).toBe("owner@[]");
    expect(questionId({ class: "AutoGate", id: "g-1" }, [3])).toBe("g-1@[3]");
  });
});

describe("T25 native call context (the interpreter's iteration path reaches the native)", () => {
  it("NativeRegistry.invoke passes a 5th arg, the context, to the impl as its 3rd arg", async () => {
    const { w, gate } = await setup(scripted(""));
    void gate;
    const reg = new NativeRegistry();
    const seen: unknown[] = [];
    (reg.register as unknown as (c: string, m: string, f: (...a: unknown[]) => unknown) => void)(
      "Rec",
      "note",
      (_s: unknown, a: unknown, ctx: unknown) => {
        seen.push(ctx);
        return (a as { x: string }).x;
      },
    );
    const b = buildWith(P.nativeCtx);
    const ir = b.classes.Rec as ClassIR;
    const self = { class: "Rec", id: "r1", dir: w.root, sessionId: null } as unknown as ObjectRef;
    await invokeWith(reg as never, ir, self, "note", { x: "a" }, { iteration: [1, 4] });
    expect(seen).toEqual([{ iteration: [1, 4] }]);
  });

  it("the interpreter passes ctx to every native call; outside loops ctx.iteration is []", async () => {
    const api = await loadInterpreter();
    t11 = makeWorld();
    const b = buildWith(P.nativeCtx);
    const reg = new NativeRegistry();
    const seen: unknown[] = [];
    (reg.register as unknown as (c: string, m: string, f: (...a: unknown[]) => unknown) => void)(
      "Rec",
      "note",
      (_s: unknown, a: unknown, ctx: unknown) => {
        seen.push(ctx);
        return (a as { x: string }).x;
      },
    );
    const out = await api.runProgram(options(t11, b, noRunner(), { natives: reg }));
    expect(out.value).toBe("hi");
    expect(seen).toHaveLength(1);
    const ctx = seen[0] as NativeContext | undefined;
    expect(typeof ctx, "the native must get a context object").toBe("object");
    expect(ctx === null || ctx === undefined).toBe(false);
    expect(ctx?.iteration, "outside any loop the iteration path is empty").toEqual([]);
  });
});

describe("T25 HumanGate prints the question id (decision 37)", () => {
  it("prints the id built from the gate object and the context's iteration path", async () => {
    const { w, gate, subject, ir } = await setup(scripted("approve\nok\n"));
    const d = await invokeWith(
      w.registry as never,
      ir,
      gate,
      "approve",
      { subject, ask: "Ready?" },
      { iteration: [0, 2] },
    );
    expect(d).toEqual({ verdict: "approve", comment: "ok" });
    expect(w.out.text()).toContain(expectedQuestionId("owner", [0, 2]));
  });

  it("with no context (T14's 4-arg call), the id has an empty path: owner@[]", async () => {
    const { w, gate, subject } = await setup(scripted("reject\nno\n"));
    await w.approve(gate, { subject, ask: "Ready?" });
    expect(w.out.text()).toContain(expectedQuestionId("owner", []));
  });

  it("the id is stable: asking again with the same object and path prints the same id", async () => {
    const { w, gate, subject, ir } = await setup(scripted("approve\na\nchanges\nb\n"));
    const id = expectedQuestionId("owner", [1]);
    await invokeWith(w.registry as never, ir, gate, "approve", { subject }, { iteration: [1] });
    const first = w.out.text();
    await invokeWith(w.registry as never, ir, gate, "approve", { subject }, { iteration: [1] });
    const second = w.out.text().slice(first.length);
    expect(first).toContain(id);
    expect(second).toContain(id);
  });

  it("a pause (EOF) carries the id: GatePaused.questionId, so the journal can record it", async () => {
    const { w, gate, subject, ir } = await setup(scripted(""));
    const p = invokeWith(w.registry as never, ir, gate, "approve", { subject }, { iteration: [2, 0] });
    const r = await settledWithin(p, 5000);
    expect(r.state).toBe("rejected");
    const err = (r as { error: { name?: string; exitCode?: number; questionId?: unknown } }).error;
    expect(err.name).toBe("GatePaused");
    expect(err.exitCode).toBe(75);
    expect(err.questionId).toBe("owner@[2,0]");
  });

  it("the Decision doc's body names the question id (frontmatter stays the Decision)", async () => {
    const { w, gate, subject, ir } = await setup(scripted("approve\nfine\n"));
    const d = await invokeWith(w.registry as never, ir, gate, "approve", { subject }, { iteration: [5] });
    const docs = markdownFiles(gate.dir);
    expect(docs).toHaveLength(1);
    const doc = readDoc(docs[0] ?? "");
    expect(doc.frontmatter).toEqual(d);
    expect(doc.body).toContain("owner@[5]");
  });
});

describe("T25 TTY input: lines typed before the question are dropped (decision 37)", () => {
  it("a line typed before the question is printed is not taken as the answer", { timeout: 15_000 }, async () => {
    const tty = ttyStream();
    const { w, gate, subject } = await setup(tty);
    tty.write("approve\nstale comment\n");
    await tick();
    const p = w.approve(gate, { subject, ask: "Ready?" });
    await waitForText(() => w.out.text(), "owner@[]");
    await waitForText(() => w.out.text(), "Verdict:");
    tty.write("reject\nfresh comment\n");
    const r = await settledWithin(p, 5000);
    expect(r.state).toBe("fulfilled");
    expect((r as { value: unknown }).value).toEqual({ verdict: "reject", comment: "fresh comment" });
  });

  it("extra lines left over from the previous question are dropped before the next one", async () => {
    const tty = ttyStream();
    const { w, gate, subject } = await setup(tty);
    const p1 = w.approve(gate, { subject, ask: "First?" });
    await waitForText(() => w.out.text(), "First?");
    tty.write("approve\nc1\nreject\nleftover\n");
    const r1 = await settledWithin(p1, 5000);
    expect((r1 as { value: unknown }).value).toEqual({ verdict: "approve", comment: "c1" });
    const before = w.out.text().length;
    const p2 = w.approve(gate, { subject, ask: "Second?" });
    await waitForText(() => w.out.text().slice(before), "Second?");
    await waitForText(() => w.out.text().slice(before), "Verdict:");
    tty.write("changes\nc2\n");
    const r2 = await settledWithin(p2, 5000);
    expect(r2.state).toBe("fulfilled");
    expect((r2 as { value: unknown }).value).toEqual({ verdict: "changes", comment: "c2" });
  });

  it("on a TTY, nothing typed before the question means the gate still waits (no answer from the past)", async () => {
    const tty = ttyStream();
    const { w, gate, subject } = await setup(tty);
    tty.write("approve\nold\n");
    await tick();
    const r = await settledWithin(w.approve(gate, { subject }), 500);
    expect(r.state, "the gate must wait for a new line, not answer from the dropped one").toBe("pending");
    tty.end();
  });

  it("piped (not a TTY) input keeps lines written before the question (T14 behaviour)", async () => {
    const piped = openStream("approve\nbuffered\n");
    const { w, gate, subject } = await setup(piped);
    await tick();
    const r = await settledWithin(w.approve(gate, { subject }), 5000);
    expect((r as { value: unknown }).value).toEqual({ verdict: "approve", comment: "buffered" });
  });
});
