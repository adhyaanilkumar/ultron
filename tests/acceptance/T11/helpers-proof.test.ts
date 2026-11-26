// Proves the T11 helpers, programs and fixtures against the real T02-T10/T15 code, without the interpreter.
// These tests pass before T11 exists; if one fails, the helper is wrong, not the interpreter.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { newObject } from "../../../src/runtime/index.js";
import { DECISION, HELLO_FIXTURES, REVIEW_FIXTURES, SUMMARY } from "./fixtures.js";
import {
  build,
  buildProgram,
  fake,
  helloSource,
  LENIENT,
  makeWorld,
  noRunner,
  readLog,
  recorder,
  rejection,
  reviewersSource,
  stubEscalator,
  type World,
  writeDoc,
  writeScripts,
} from "./helpers.js";
import { P, sneakyAgent, X } from "./programs.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

describe("T11 helpers proof: sources", () => {
  it.each(Object.keys(P))("program %s parses and compiles", (name) => {
    const allow = name === "approvalNoGate";
    const b = buildProgram(P[name as keyof typeof P], { allowCompileErrors: allow });
    expect(b.program.body.length).toBeGreaterThan(0);
    if (allow) expect(b.errors.map((e) => e.code)).toContain("approval-without-gate");
  });

  it.each(Object.keys(X))("exec program %s parses and compiles", (name) => {
    const b = buildProgram(X[name as keyof typeof X]);
    expect(b.program.params.map((p) => p.name)).toEqual(["dir"]);
  });

  it("the sneaky agent compiles with an exec node in its ensures", () => {
    const b = buildProgram(sneakyAgent("C:/x y/z"));
    const ensures = JSON.stringify(b.classes.Sneaky?.methods.check?.ensures);
    expect(ensures).toContain('"kind":"exec"');
  });

  it("enums are collected from the AST", () => {
    const b = buildProgram(P.letReturn);
    expect(b.enums.Tone).toEqual(["plain", "formal"]);
    expect(b.enums.Verdict).toEqual(["approve", "changes", "reject", "sendBack"]);
  });

  it("hello.ult and reviewers.ult (with the std stub and LenientCritic) compile", () => {
    const h = build(helloSource(), { pkg: "examples" });
    expect(h.program.name).toBe("Hello");
    const r = build(reviewersSource(LENIENT), { pkg: "examples" });
    expect(r.program.binds).toEqual([{ interface: "Reviewer", class: "StyleCritic" }]);
    expect(r.classes.LenientCritic?.implements).toContain("Reviewer");
    expect(r.classes.CriticGate?.implements).toContain("Gate");
    expect(r.classes.Mute).toBeUndefined();
  });

  it("Doer and Lazy implement Worker; Mute does not", () => {
    const b = buildProgram(P.bindWorker);
    expect(b.classes.Doer?.implements).toContain("Worker");
    expect(b.classes.Lazy?.implements).toContain("Worker");
    expect(b.classes.Mute?.implements ?? []).not.toContain("Worker");
    expect(b.classes.StubEsc?.implements).toContain("Escalator");
  });
});

describe("T11 helpers proof: natives, escalator, runner stubs", () => {
  it("the recorder natives run through the real NativeRegistry with the compiled classes", async () => {
    world = makeWorld();
    const b = buildProgram(P.letReturn);
    const rec = recorder();
    const r = await newObject({ root: world.root, classIr: b.classes.Rec as never, args: {}, runner: noRunner() });
    expect(await rec.natives.invoke(b.classes.Rec as never, r, "note", { x: "hi" })).toBe("hi");
    expect(await rec.natives.invoke(b.classes.Rec as never, r, "count", { n: 2 })).toBe(2);
    await expect(rec.natives.invoke(b.classes.Rec as never, r, "note", { y: "hi" })).rejects.toThrow();
    const g = await newObject({ root: world.root, classIr: b.classes.StubGate as never, args: {}, runner: noRunner() });
    rec.verdicts.push("changes");
    const doc = writeDoc(world.root, "Author", "a1", "public", "d.md");
    expect(await rec.natives.invoke(b.classes.StubGate as never, g, "approve", { subject: doc, ask: "q" })).toEqual({
      verdict: "changes",
      comment: "gate said changes",
    });
    expect(rec.notes).toEqual(["hi"]);
    expect(rec.counts).toEqual([2]);
    expect(rec.gateCalls).toEqual([{ subject: doc, ask: "q" }]);
  });

  it("the stub escalator records inputs and numbers results", async () => {
    const s = stubEscalator();
    const r = await s.escalate({
      runDir: "/r",
      className: "C",
      objectId: "o",
      method: "m",
      kind: "Raised",
      rounds: [{ round: 1, did: "d", error: "e" }],
      lastErrors: ["e"],
    });
    expect(r.id).toBe("E1");
    expect(s.calls).toHaveLength(1);
  });

  it("noRunner counts and throws; rejection() returns the error and fails on success", async () => {
    const r = noRunner();
    const e = await rejection(r.call({ objectDir: "x", className: "C", method: "m", args: {} }));
    expect(e.message).toContain("noRunner");
    expect(r.calls).toBe(1);
    await expect(rejection(Promise.resolve(1))).rejects.toThrow(/expected the run to fail/);
  });
});

describe("T11 helpers proof: FakeDriver fixtures pass the real T09/T10 code", () => {
  it("hello fixtures: constructor then summarize returns SUMMARY and resumes the session", async () => {
    world = makeWorld();
    const b = build(helloSource(), { pkg: "examples" });
    const f = fake(world, b, HELLO_FIXTURES);
    const s = await newObject({
      root: world.root,
      classIr: b.classes.Summarizer as never,
      args: { tone: "plain" },
      runner: f.manager,
      allowApiKey: true,
    });
    expect(s.sessionId).toMatch(/^fake-/);
    const r = await f.manager.call({
      objectDir: s.dir,
      className: "Summarizer",
      method: "summarize",
      args: { path: "file:///doc.md" },
      sessionId: s.sessionId as string,
      allowApiKey: true,
    });
    expect(r.structured).toEqual(SUMMARY);
    expect(f.keys()).toEqual(["Summarizer.init", "Summarizer.summarize"]);
    expect(f.driver.requests[1]?.options.resume).toBe(s.sessionId);
  });

  it("reviewers fixtures: StyleCritic.fromFile, review (writes findings), CriticGate.approve", async () => {
    world = makeWorld();
    const b = build(reviewersSource(), { pkg: "examples" });
    const doc = writeDoc(world.root, "Author", "a1", "public", "draft.md", "# Draft\n");
    const f = fake(world, b, REVIEW_FIXTURES("approve"));
    const c = await newObject({
      root: world.root,
      classIr: b.classes.StyleCritic as never,
      args: { rulesFile: "file:///rules.md" },
      runner: f.manager,
      allowApiKey: true,
    });
    const d = await f.manager.call({
      objectDir: c.dir,
      className: "StyleCritic",
      method: "review",
      args: { subject: doc },
      sessionId: c.sessionId as string,
      allowApiKey: true,
    });
    expect(d.structured).toEqual(DECISION);
    expect(readFileSync(join(c.dir, "protected", "findings.md"), "utf8")).toContain("fine");
    const g = await newObject({
      root: world.root,
      classIr: b.classes.CriticGate as never,
      args: {},
      runner: f.manager,
      allowApiKey: true,
    });
    const a = await f.manager.call({
      objectDir: g.dir,
      className: "CriticGate",
      method: "approve",
      args: { subject: doc, ask: "Is this ready?" },
      allowApiKey: true,
    });
    expect(a.structured).toEqual({ verdict: "approve", comment: "ready" });
    expect(f.keys()).toEqual(["StyleCritic.init", "StyleCritic.review", "CriticGate.approve"]);
  });

  it("Doer.write doc fixture passes the doc-ref check", async () => {
    world = makeWorld();
    const b = buildProgram(P.docAccess);
    const f = fake(world, b, {
      "Doer.write": [
        [
          { tool: "Write", input: { file_path: "public/note.md", content: "---\nstatus: formal\n---\nbody\n" } },
          { structured: "vis://Doer/d1/public/note.md" },
        ],
      ],
    });
    const d = await newObject({
      root: world.root,
      classIr: b.classes.Doer as never,
      args: {},
      id: "d1",
      runner: f.manager,
    });
    const r = await f.manager.call({
      objectDir: d.dir,
      className: "Doer",
      method: "write",
      args: {},
      allowApiKey: true,
    });
    expect(r.structured).toBe("vis://Doer/d1/public/note.md");
  });
});

describe("T11 helpers proof: exec scripts", () => {
  it("args.cjs prints its argv; fail.cjs exits 3; marker.cjs writes a marker", () => {
    world = makeWorld();
    const dir = join(world.workspace, "scripts");
    writeScripts(dir);
    const a = spawnSync(process.execPath, ["args.cjs", "a;b", "%PATH%", "$HOME"], { cwd: dir, encoding: "utf8" });
    expect(JSON.parse(a.stdout)).toEqual(["a;b", "%PATH%", "$HOME"]);
    const f = spawnSync(process.execPath, ["fail.cjs"], { cwd: dir, encoding: "utf8" });
    expect(f.status).toBe(3);
    expect(f.stdout).toContain("OUT-LINE");
    expect(f.stderr).toContain("ERR-LINE");
    spawnSync(process.execPath, ["marker.cjs"], { cwd: dir });
    expect(existsSync(join(dir, "marker.txt"))).toBe(true);
  });

  it("readLog accepts a path and a file URL", () => {
    world = makeWorld();
    const dir = join(world.workspace, "scripts");
    writeScripts(dir);
    const p = join(dir, "args.cjs");
    expect(readLog(p).text).toContain("argv");
    expect(readLog(pathToFileURL(p).href).path).toBe(p);
  });
});
