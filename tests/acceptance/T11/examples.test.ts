// T11 acceptance: `examples/hello.ult` and `examples/reviewers.ult` run end to end on FakeDriver fixtures
// through the real T09 objects and T10 SessionManager (spec 3.4, 3.5, 6.2 Inheritance / dispatch row).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DECISION, HELLO_FIXTURES, REVIEW_FIXTURES, SUMMARY } from "./fixtures.js";
import {
  build,
  fake,
  helloSource,
  LENIENT,
  loadInterpreter,
  makeWorld,
  options,
  rejection,
  reviewersSource,
  type World,
  writeDoc,
} from "./helpers.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

function onlyObject(root: string, cls: string): string {
  const dir = join(root, ".agents", cls);
  const ids = readdirSync(dir).filter((n) => !n.startsWith("."));
  expect(ids, `exactly one ${cls} object`).toHaveLength(1);
  return join(dir, ids[0] as string);
}

function appendOf(options: Record<string, unknown> | undefined): string {
  const sp = options?.systemPrompt as { append?: unknown } | undefined;
  return typeof sp?.append === "string" ? sp.append : "";
}

describe("T11 examples/hello.ult end to end", () => {
  it("constructs Summarizer(tone: plain), calls summarize, returns the Summary", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = build(helloSource(), { pkg: "examples" });
    const f = fake(world, built, HELLO_FIXTURES);
    const out = await api.runProgram(options(world, built, f.manager, { args: { file: "file:///doc.md" } }));
    expect(out.value).toEqual(SUMMARY);
    expect(out.escalations).toEqual([]);
    expect(f.keys()).toEqual(["Summarizer.init", "Summarizer.summarize"]);
    const [init, call] = f.driver.requests;
    expect(init?.prompt).toContain("Remember the tone plain for all summaries.");
    expect(call?.prompt).toContain("Read file:///doc.md and summarise it");
    const dir = onlyObject(world.root, "Summarizer");
    const obj = JSON.parse(readFileSync(join(dir, "object.json"), "utf8")) as { sessionId: string };
    expect(obj.sessionId).toMatch(/^fake-/);
    expect(call?.options.resume).toBe(obj.sessionId);
    expect(call?.options.cwd).toBe(dir);
  });

  it("refuses a bad program arg before any driver call", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = build(helloSource(), { pkg: "examples" });
    const f = fake(world, built, HELLO_FIXTURES);
    await rejection(api.runProgram(options(world, built, f.manager, { args: { path: "file:///doc.md" } })));
    expect(f.driver.requests).toHaveLength(0);
  });
});

describe("T11 examples/reviewers.ult end to end", () => {
  async function runReview(verdict: string, extra = "", binds?: Record<string, string>, critic = "StyleCritic") {
    const api = await loadInterpreter();
    world = makeWorld();
    const doc = writeDoc(world.root, "Author", "a1", "public", "draft.md", "# Draft\n");
    const built = build(reviewersSource(extra), { pkg: "examples" });
    const f = fake(world, built, REVIEW_FIXTURES(verdict, critic));
    const promise = api.runProgram(options(world, built, f.manager, { args: { doc }, ...(binds ? { binds } : {}) }));
    return { promise, f, doc, w: world };
  }

  it("bind → StyleCritic (fromFile by shape), interface dispatch, gate approves: returns the Decision", async () => {
    const { promise, f, doc, w } = await runReview("approve");
    const out = await promise;
    expect(out.value).toEqual({ verdict: "approve", comment: "ready" });
    expect(f.keys()).toEqual(["StyleCritic.init", "StyleCritic.review", "CriticGate.approve"]);
    const [init, review, approve] = f.driver.requests;
    expect(init?.prompt).toContain("Read the style rules in file:///rules.md.");
    expect(review?.prompt).toContain(`Check ${doc} against the rules.`);
    expect(approve?.prompt).toContain(`Is this ready? Review ${doc}.`);
    // inheritance: the parent's prompt reaches the child's session
    expect(appendOf(review?.options)).toContain("You review documents strictly and briefly.");
    const critic = onlyObject(w.root, "StyleCritic");
    expect(readFileSync(join(critic, "protected", "findings.md"), "utf8")).toContain("fine");
    expect(review?.options.resume).toBe(
      (JSON.parse(readFileSync(join(critic, "object.json"), "utf8")) as { sessionId: string }).sessionId,
    );
    expect(existsSync(join(w.root, ".agents", "Reviewer"))).toBe(false);
    expect(DECISION.verdict).toBe("approve");
  });

  it("the gate rejects: the program raises Rejected with the gate's comment", async () => {
    const { promise, f } = await runReview("reject");
    const e = await rejection(promise);
    expect(e.kind).toBe("Rejected");
    expect(e.message).toContain("not ready yet");
    expect(f.keys()).toEqual(["StyleCritic.init", "StyleCritic.review", "CriticGate.approve"]);
  });

  it("--bind Reviewer=LenientCritic overrides the program's bind", async () => {
    const { promise, f, w } = await runReview("approve", LENIENT, { Reviewer: "LenientCritic" }, "LenientCritic");
    const out = await promise;
    expect(out.value).toEqual({ verdict: "approve", comment: "ready" });
    expect(f.keys()).toEqual(["LenientCritic.init", "LenientCritic.review", "CriticGate.approve"]);
    expect(f.driver.requests[0]?.prompt).toContain("Lenient rules in file:///rules.md.");
    expect(existsSync(join(w.root, ".agents", "StyleCritic"))).toBe(false);
  });
});
