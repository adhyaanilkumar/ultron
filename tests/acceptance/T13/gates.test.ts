// T13 acceptance: HumanGate questions inside `parallel for` take turns on one input stream through T14's
// per-stream queue (decision 34: "parallel gates take turns on one terminal"). The iterations run in
// parallel up to their gates; only one question is printed at a time, FIFO in the order iterations asked.

import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildProgram,
  flush,
  Harness,
  Held,
  loadInterpreter,
  noRunner,
  REPO,
  runOptions,
  until,
  writeDoc,
} from "./helpers.js";
import { P } from "./programs.js";

const h = new Harness();
afterEach(() => h.cleanup());

interface GatesApi {
  registerGates(registry: unknown, options: Record<string, unknown>): void;
}

function sink(): Writable & { text(): string } {
  const chunks: string[] = [];
  const w = new Writable({
    write(chunk: Buffer | string, _enc, cb) {
      chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      cb();
    },
  });
  return Object.assign(w, { text: () => chunks.join("") });
}

describe("T13 gates inside parallel for", () => {
  it("three iterations reach their gates in parallel; questions are asked one at a time, in order", async () => {
    const api = await loadInterpreter();
    const gates = (await import(
      /* @vite-ignore */ pathToFileURL(join(REPO, "src", "std", "natives.ts")).href
    )) as GatesApi;
    const world = h.newWorld();
    const built = buildProgram(P.gates);
    const held = new Held(() => false);
    const input = new PassThrough();
    const output = sink();
    gates.registerGates(held.natives, {
      root: world.root,
      classes: built.classes,
      schemas: built.schemas,
      input,
      output,
    });
    const subject = writeDoc(world.root, "Hold", "h1", "public", "spec.md");
    const xs = ["ask-alpha", "ask-beta", "ask-gamma"];
    const run = h.run(
      api.runProgram(runOptions(world, built, noRunner, { natives: held.natives, args: { xs, s: subject } })),
    );
    h.hold({ releaseAll: () => input.end() });
    await until(() => held.started.length === 3, "all three iterations run up to their gate");
    await until(() => output.text().includes("ask-alpha"), "the first question");
    await flush(100);
    expect(output.text()).not.toContain("ask-beta");
    expect(output.text()).not.toContain("ask-gamma");
    input.write("approve\ncomment one\n");
    await until(() => output.text().includes("ask-beta"), "the second question after the first is answered");
    await flush(100);
    expect(output.text()).not.toContain("ask-gamma");
    input.write("reject\ncomment two\n");
    await until(() => output.text().includes("ask-gamma"), "the third question");
    input.write("changes\ncomment three\n");
    await until(() => run.state() !== "pending", "the run to end");
    expect(run.error()).toBeUndefined();
    expect(run.value()?.value).toBe("after");
    expect([...held.pairs].sort()).toEqual([
      ["ask-alpha", "approve"],
      ["ask-beta", "reject"],
      ["ask-gamma", "changes"],
    ]);
  });
});
