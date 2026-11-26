// T14 developer unit tests: HumanGate and AutoGate natives (spec 4 Gates row, 5.5 exit 75).
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { type ClassIR, compile } from "../../src/compiler/index.js";
import { compileSchemas } from "../../src/compiler/schema.js";
import { parseString } from "../../src/language/parse.js";
import { NativeRegistry } from "../../src/runtime/natives.js";
import { newObject, type ObjectRef } from "../../src/runtime/objects.js";
import type { SessionRunner } from "../../src/session/index.js";
import { EXIT_PAUSED, GatePaused, registerGates } from "../../src/std/natives.js";

const CORE = readFileSync(join(import.meta.dirname, "..", "..", "std", "core.ult"), "utf8");
const USER = `
doc Note {
  title?: text
}
agent W {
  model: "haiku"
  tools: ["Read"]
  public state note: Note at "note.md"
  public state log: markdown at "log.md"
}
`;
const runner: SessionRunner = {
  async call() {
    throw new Error("no sessions in gate tests");
  },
};

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function sink(): Writable & { text(): string } {
  const chunks: string[] = [];
  const w = new Writable({
    write(c: Buffer, _e, cb) {
      chunks.push(c.toString("utf8"));
      cb();
    },
  });
  return Object.assign(w, { text: () => chunks.join("") });
}

async function setup(input: NodeJS.ReadableStream, signal?: AbortSignal) {
  const { ast } = parseString(`${CORE}\n${USER}`, "m.ult");
  const result = compile(ast, { package: "app" });
  const classes: Record<string, ClassIR> = {};
  for (const c of result.classes) classes[c.name] = c;
  const schemas = compileSchemas(ast);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "t14u-")));
  roots.push(root);
  const out = sink();
  const registry = new NativeRegistry();
  registerGates(registry, { root, classes, schemas, input, output: out, ...(signal ? { signal } : {}) });
  const make = (cls: string, args: Record<string, unknown>, id: string) =>
    newObject({ root, classIr: classes[cls] as ClassIR, args, runner, id });
  const approve = (g: ObjectRef, args: Record<string, unknown>) =>
    registry.invoke(classes[g.class] as ClassIR, g, "approve", args);
  const w = await make("W", {}, "w1");
  return { root, out, make, approve, w };
}

const scripted = (t: string) => {
  const s = new PassThrough();
  s.end(t);
  return s;
};

describe("HumanGate", () => {
  it("writes the Decision doc under public/decisions/ with the exact frontmatter", async () => {
    const t = await setup(scripted("sendBack\nPlanner\nredo it\n"));
    const g = await t.make("HumanGate", { name: "owner" }, "owner");
    const d = await t.approve(g, { subject: "ult://W/w1/public/note.md", ask: "Ok?" });
    expect(d).toEqual({ verdict: "sendBack", to: "Planner", comment: "redo it" });
    const { readdirSync } = await import("node:fs");
    const files = readdirSync(join(g.dir, "public", "decisions"));
    expect(files).toHaveLength(1);
    const text = readFileSync(join(g.dir, "public", "decisions", files[0] as string), "utf8");
    const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
    expect(parse(m?.[1] ?? "")).toEqual(d);
  });

  it("a `to` line with a control character is asked again", async () => {
    const t = await setup(scripted(`sendBack\nPlan${String.fromCodePoint(7)}ner\nPlanner\nc\n`));
    const g = await t.make("HumanGate", {}, "h");
    expect(await t.approve(g, { subject: "ult://W/w1/public/note.md" })).toEqual({
      verdict: "sendBack",
      to: "Planner",
      comment: "c",
    });
  });

  it("EOF while waiting for the sendBack target pauses", async () => {
    const t = await setup(scripted("sendBack\n\n"));
    const g = await t.make("HumanGate", {}, "h");
    const err = await t.approve(g, { subject: "ult://W/w1/public/note.md" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatePaused);
    expect((err as GatePaused).exitCode).toBe(EXIT_PAUSED);
  });

  it("prints the gate name and mentions quit", async () => {
    const t = await setup(scripted("q\n"));
    const g = await t.make("HumanGate", { name: "owner" }, "h");
    await t.approve(g, { subject: "ult://W/w1/public/note.md" }).catch(() => undefined);
    expect(t.out.text()).toContain("owner");
    expect(t.out.text()).toContain("quit");
  });
});

describe("HumanGate: concurrent calls on one stdin", () => {
  it("a quit pauses the current call and every queued call, without reading their answers", async () => {
    const input = new PassThrough();
    input.write("quit\napprove\nleft for later\n");
    const t = await setup(input);
    const g = await t.make("HumanGate", {}, "h");
    const subject = "ult://W/w1/public/note.md";
    const a = t.approve(g, { subject, ask: "A?" });
    const b = t.approve(g, { subject, ask: "B?" });
    const [ra, rb] = await Promise.allSettled([a, b]);
    expect(ra.status === "rejected" && ra.reason instanceof GatePaused).toBe(true);
    expect(rb.status === "rejected" && rb.reason instanceof GatePaused).toBe(true);
    expect(t.out.text()).not.toContain("B?");
    // The unread answer is still there for the next call (resume asks again).
    expect(await t.approve(g, { subject, ask: "C?" })).toEqual({ verdict: "approve", comment: "left for later" });
  });

  it("an abort pauses the open call and the queued ones", async () => {
    const ac = new AbortController();
    const input = new PassThrough();
    const t = await setup(input, ac.signal);
    const g = await t.make("HumanGate", {}, "h");
    const subject = "ult://W/w1/public/note.md";
    const all = Promise.allSettled([t.approve(g, { subject }), t.approve(g, { subject }), t.approve(g, { subject })]);
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    const rs = await all;
    for (const r of rs) expect(r.status === "rejected" && r.reason instanceof GatePaused).toBe(true);
  });
});

describe("AutoGate", () => {
  it("does not approve the empty doc template even when the doc has no required fields", async () => {
    const t = await setup(scripted(""));
    const g = await t.make("AutoGate", {}, "a");
    const d = (await t.approve(g, { subject: "ult://W/w1/public/note.md" })) as { verdict: string };
    expect(d.verdict).toBe("changes");
    writeFileSync(join(t.w.dir, "public", "note.md"), "---\ntitle: x\n---\nBody\n", "utf8");
    expect(((await t.approve(g, { subject: "ult://W/w1/public/note.md" })) as { verdict: string }).verdict).toBe(
      "approve",
    );
  });

  it("a blank markdown file is not approved", async () => {
    const t = await setup(scripted(""));
    const g = await t.make("AutoGate", {}, "a");
    expect(((await t.approve(g, { subject: "ult://W/w1/public/log.md" })) as { verdict: string }).verdict).toBe(
      "changes",
    );
  });

  it("a package-qualified ref must match the class's package", async () => {
    const t = await setup(scripted(""));
    const g = await t.make("AutoGate", {}, "a");
    writeFileSync(join(t.w.dir, "public", "log.md"), "# Log\n", "utf8");
    const ok = (await t.approve(g, { subject: "ult://app.W/w1/public/log.md" })) as { verdict: string };
    expect(ok.verdict).toBe("approve");
    const bad = (await t.approve(g, { subject: "ult://other.W/w1/public/log.md" })) as { verdict: string };
    expect(bad.verdict).toBe("changes");
  });

  it("an object.json whose class differs from the ref is not approved", async () => {
    const t = await setup(scripted(""));
    const g = await t.make("AutoGate", {}, "a");
    writeFileSync(join(t.w.dir, "public", "log.md"), "# Log\n", "utf8");
    const file = join(t.w.dir, "object.json");
    const o = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...o, class: "Other" }), "utf8");
    expect(((await t.approve(g, { subject: "ult://W/w1/public/log.md" })) as { verdict: string }).verdict).toBe(
      "changes",
    );
  });

  it("a configured verdict comes back with a comment and no `to`", async () => {
    const t = await setup(scripted(""));
    const g = await t.make("AutoGate", { verdict: "reject" }, "a");
    const d = (await t.approve(g, { subject: "ult://W/w1/public/log.md" })) as Record<string, unknown>;
    expect(d.verdict).toBe("reject");
    expect(typeof d.comment).toBe("string");
    expect(d).not.toHaveProperty("to");
  });
});
