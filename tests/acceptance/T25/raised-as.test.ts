// T25 item 2 (spec decisions 34, 39): a user `raise` of a kind programs may not raise (UsageLimit, or any
// unknown name) becomes kind `Raised` and keeps the original name in its own field `raisedAs`, which reaches
// EscalationInput, the handler's `e`, and the Escalation doc. Tester-written (round 0), red first.
import { afterEach, describe, expect, it } from "vitest";
import { writeEscalationDoc } from "../../../src/escalation/doc.js";
import type { EscalationInput } from "../../../src/escalation/index.js";
import { FileEscalator } from "../../../src/escalation/index.js";
import { loadInterpreter, makeWorld, noRunner, options, rejection, stubEscalator, type World } from "../T11/helpers.js";
import { cleanup, compileOk, readCore, readDoc, tempRoot, validator } from "../T14/helpers.js";
import { buildWith } from "./helpers.js";
import { P } from "./programs.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

type Input = EscalationInput & { raisedAs?: string };

async function runTry(src: string) {
  const api = await loadInterpreter();
  world = makeWorld();
  const stub = stubEscalator();
  const out = await api.runProgram(options(world, buildWith(src), noRunner(), { escalators: { StubEsc: () => stub } }));
  return { out, calls: stub.calls as Input[] };
}

describe("T25 raisedAs on the error (decision 39)", () => {
  it("raise UsageLimit(..) outside a try: the run fails with kind Raised and raisedAs UsageLimit", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const e = (await rejection(api.runProgram(options(world, buildWith(P.raiseUsageBare), noRunner())))) as Error & {
      kind?: string;
      raisedAs?: unknown;
    };
    expect(e.kind).toBe("Raised");
    expect(e.raisedAs).toBe("UsageLimit");
    expect(e.message).toContain("quota hit");
  });

  it("inside a try: escalated once (not a pause), EscalationInput.raisedAs and the handler's e.raisedAs", async () => {
    const { out, calls } = await runTry(P.raiseUsageTry);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.kind).toBe("Raised");
    expect(calls[0]?.raisedAs).toBe("UsageLimit");
    expect(calls[0]?.rounds).toHaveLength(2);
    expect(out.value).toEqual({ kind: "Raised", raisedAs: "UsageLimit" });
  });

  it("an unknown name (Oops) also keeps raisedAs: Oops", async () => {
    const { calls } = await runTry(P.raiseOopsTry);
    expect(calls[0]?.kind).toBe("Raised");
    expect(calls[0]?.raisedAs).toBe("Oops");
  });

  it("the 3 allowed kinds are not mapped, so they carry no raisedAs (Rejected, Raised)", async () => {
    const rej = await runTry(P.raiseRejectedTry);
    expect(rej.calls[0]?.kind).toBe("Rejected");
    expect(rej.calls[0]?.raisedAs).toBeUndefined();
    const raised = await runTry(P.raiseRaisedTry);
    expect(raised.calls[0]?.kind).toBe("Raised");
    expect(raised.calls[0]?.raisedAs).toBeUndefined();
  });
});

describe("T25 raisedAs in the Escalation doc (decision 39)", () => {
  it("through the interpreter and the real FileEscalator: frontmatter raisedAs: UsageLimit, kind: Raised", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const out = await api.runProgram(
      options(world, buildWith(P.raiseUsageTry), noRunner(), { escalators: { StubEsc: () => new FileEscalator() } }),
    );
    expect(out.escalations).toHaveLength(1);
    const fm = readDoc(out.escalations[0]?.path ?? "").frontmatter as Record<string, unknown>;
    expect(fm.kind).toBe("Raised");
    expect(fm.raisedAs).toBe("UsageLimit");
  });

  it("writeEscalationDoc writes raisedAs only when given; core.ult's Escalation schema accepts both", async () => {
    const schema = compileOk(readCore()).schemas.docs.Escalation;
    expect(schema).toBeDefined();
    const ok = validator(schema ?? {});
    const root = tempRoot("t25-");
    try {
      const base: EscalationInput = {
        runDir: root,
        className: "P",
        method: "raise",
        kind: "Raised",
        rounds: [{ round: 1, did: 'raise UsageLimit("q")', error: "Raised: q" }],
        lastErrors: ["q"],
      };
      const withIt = await writeEscalationDoc({ ...base, raisedAs: "UsageLimit" } as EscalationInput);
      const without = await writeEscalationDoc(base);
      const a = readDoc(withIt.path).frontmatter as Record<string, unknown>;
      const b = readDoc(without.path).frontmatter as Record<string, unknown>;
      expect(a.raisedAs).toBe("UsageLimit");
      expect(Object.hasOwn(b, "raisedAs")).toBe(false);
      expect(ok(a), `with raisedAs must validate: ${JSON.stringify(a)}`).toBe(true);
      expect(ok(b)).toBe(true);
      expect(ok({ ...a, raisedAs: 7 }), "raisedAs is text").toBe(false);
    } finally {
      cleanup(root);
    }
  });
});
