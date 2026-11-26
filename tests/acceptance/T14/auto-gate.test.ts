// T14 acceptance: AutoGate (spec 4 Gates row, 6.2 Gates row): approves when the subject validates as its
// type, else `changes` with the errors; a configured verdict is returned as is. Tester-written, red first.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ObjectError, type ObjectRef } from "../../../src/runtime/objects.js";
import { cleanup, make, noSession, refOf, scripted, sink, validator, type World, world } from "./helpers.js";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) cleanup(r);
});

const VALID_SPEC = "---\ntitle: Slugify helper\nstatus: approve\n---\n# Spec\n\nBody.\n";
const MISSING_TITLE = "---\nstatus: approve\n---\n# Spec\n";
const BAD_ENUM = "---\ntitle: X\nstatus: maybe\n---\n";

async function setup(
  args: Record<string, unknown> = {},
): Promise<{ w: World; gate: ObjectRef; writer: ObjectRef; stdin: ReturnType<typeof scripted> }> {
  // AutoGate must never read stdin: a HumanGate answer sits on the stream to catch it.
  const stdin = scripted("reject\nfrom stdin\n");
  const w = await world(stdin);
  roots.push(w.root);
  const gate = await make(w.root, w.c, "AutoGate", args, "auto");
  const writer = await make(w.root, w.c, "Writer", {}, "w1");
  return { w, gate, writer, stdin };
}

function put(o: ObjectRef, access: string, path: string, text: string): void {
  writeFileSync(join(o.dir, access, path), text, "utf8");
}

describe("T14 AutoGate validates the subject as its type (spec 6.2 Gates row)", () => {
  it("approves a valid doc", async () => {
    const { w, gate, writer } = await setup();
    put(writer, "public", "spec.md", VALID_SPEC);
    const d = (await w.approve(gate, { subject: refOf(writer, "public", "spec.md"), ask: "Ok?" })) as Record<
      string,
      unknown
    >;
    expect(d.verdict).toBe("approve");
    expect(typeof d.comment).toBe("string");
    expect(validator(w.c.schemas.types.Decision ?? {})(d)).toBe(true);
  });

  it("returns `changes` for a doc missing a required field, and the comment names the field", async () => {
    const { w, gate, writer } = await setup();
    put(writer, "public", "spec.md", MISSING_TITLE);
    const d = (await w.approve(gate, { subject: refOf(writer, "public", "spec.md") })) as Record<string, unknown>;
    expect(d.verdict).toBe("changes");
    expect(String(d.comment)).toContain("title");
  });

  it("returns `changes` for a doc with a bad enum value, and the comment names the field", async () => {
    const { w, gate, writer } = await setup();
    put(writer, "public", "spec.md", BAD_ENUM);
    const d = (await w.approve(gate, { subject: refOf(writer, "public", "spec.md") })) as Record<string, unknown>;
    expect(d.verdict).toBe("changes");
    expect(String(d.comment)).toContain("status");
  });

  it("the fresh template written by `new` (empty frontmatter) is not approved", async () => {
    const { w, gate, writer } = await setup();
    const d = (await w.approve(gate, { subject: refOf(writer, "public", "spec.md") })) as Record<string, unknown>;
    expect(d.verdict).toBe("changes");
  });

  it("validates a struct (.json) state file too: valid -> approve, wrong type -> changes", async () => {
    const { w, gate, writer } = await setup();
    const subject = refOf(writer, "public", "summary.json");
    put(writer, "public", "summary.json", JSON.stringify({ title: "T", score: 3 }));
    expect((await w.approve(gate, { subject })) as Record<string, unknown>).toMatchObject({ verdict: "approve" });
    put(writer, "public", "summary.json", JSON.stringify({ title: "T", score: "three" }));
    const d = (await w.approve(gate, { subject })) as Record<string, unknown>;
    expect(d.verdict).toBe("changes");
    expect(String(d.comment)).toContain("score");
  });

  it("validates a private doc of another object too (the runtime, not an agent, reads it)", async () => {
    const { w, gate, writer } = await setup();
    put(writer, "private", "secret.md", VALID_SPEC);
    const d = (await w.approve(gate, { subject: refOf(writer, "private", "secret.md") })) as Record<string, unknown>;
    expect(d.verdict).toBe("approve");
  });

  it("approves an existing plain markdown state file (no schema to check)", async () => {
    const { w, gate, writer } = await setup();
    put(writer, "public", "notes.md", "# Notes\n");
    const d = (await w.approve(gate, { subject: refOf(writer, "public", "notes.md") })) as Record<string, unknown>;
    expect(d.verdict).toBe("approve");
  });

  it("never approves what it cannot check: a missing file, an unknown object, or a file that is no state field", async () => {
    const { w, gate, writer } = await setup();
    const subjects = [
      refOf(writer, "public", "summary.json"), // declared but never written
      "vis://Writer/nobody/public/spec.md", // no such object
      "vis://Ghost/g1/public/spec.md", // no such class
      refOf(writer, "public", "other.md"), // not a declared state field
    ];
    put(writer, "public", "other.md", VALID_SPEC);
    for (const subject of subjects) {
      const d = (await w.approve(gate, { subject })) as Record<string, unknown>;
      expect(d.verdict, subject).not.toBe("approve");
      expect(["changes", "reject"], subject).toContain(d.verdict);
    }
  });

  it("does not read stdin, start a session or print to the terminal", async () => {
    const calls = noSession.calls;
    const { w, gate, writer, stdin } = await setup();
    put(writer, "public", "spec.md", VALID_SPEC);
    await w.approve(gate, { subject: refOf(writer, "public", "spec.md") });
    expect(noSession.calls).toBe(calls);
    expect(w.out.text()).toBe("");
    expect(stdin.readableLength, "the HumanGate answer must still be unread").toBeGreaterThan(0);
  });
});

describe("T14 AutoGate with a configured verdict", () => {
  for (const verdict of ["approve", "changes", "reject"] as const) {
    it(`new AutoGate(verdict: ${verdict}) always returns ${verdict}, valid subject or not`, async () => {
      const { w, gate, writer } = await setup({ verdict });
      put(writer, "public", "spec.md", MISSING_TITLE);
      const a = (await w.approve(gate, { subject: refOf(writer, "public", "spec.md") })) as Record<string, unknown>;
      put(writer, "public", "spec.md", VALID_SPEC);
      const b = (await w.approve(gate, { subject: refOf(writer, "public", "spec.md") })) as Record<string, unknown>;
      expect(a.verdict).toBe(verdict);
      expect(b.verdict).toBe(verdict);
      expect(validator(w.c.schemas.types.Decision ?? {})(a)).toBe(true);
    });
  }

  it('new AutoGate(name: ...) and new AutoGate() construct (sdlc.vis: `new Gate(name: "owner")`)', async () => {
    const { w } = await setup();
    await expect(make(w.root, w.c, "AutoGate", { name: "owner" }, "a2")).resolves.toBeDefined();
    await expect(make(w.root, w.c, "AutoGate", {}, "a3")).resolves.toBeDefined();
    await expect(make(w.root, w.c, "AutoGate", { name: "owner", verdict: "reject" }, "a4")).resolves.toBeDefined();
    await expect(make(w.root, w.c, "HumanGate", {}, "h2")).resolves.toBeDefined();
  });

  it("an unknown configured verdict is refused at `new`", async () => {
    const { w } = await setup();
    await expect(make(w.root, w.c, "AutoGate", { verdict: "maybe" }, "a5")).rejects.toBeInstanceOf(ObjectError);
  });
});

describe("T14 registerGates", () => {
  it("registers native approve for HumanGate and AutoGate", async () => {
    const { w } = await setup();
    expect(typeof w.registry.get("HumanGate", "approve")).toBe("function");
    expect(typeof w.registry.get("AutoGate", "approve")).toBe("function");
  });

  it("works with defaults for input/output (process stdin/stdout) without reading them at registration", async () => {
    const { w } = await setup();
    const { NativeRegistry } = await import("../../../src/runtime/natives.js");
    const r = new NativeRegistry();
    expect(() =>
      w.api.registerGates(r, { root: w.root, classes: w.c.classes, schemas: w.c.schemas, output: sink() }),
    ).not.toThrow();
  });
});
