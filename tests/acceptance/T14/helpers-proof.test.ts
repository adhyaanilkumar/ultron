// Proof that the T14 test helpers work, on hand-built fixtures (no T14 code needed). These pass before T14
// exists; if one fails, the helper is wrong, not the implementation.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanText } from "../../../scripts/lint-chars.mjs";
import { NativeRegistry } from "../../../src/runtime/natives.js";
import {
  BEL,
  badChars,
  cleanup,
  compileOk,
  ESC,
  LSEP,
  make,
  markdownFiles,
  NUL,
  noSession,
  openStream,
  RLO,
  readDoc,
  refOf,
  scripted,
  settledWithin,
  sink,
  tempRoot,
  validator,
  WRITER_SOURCE,
  ZWSP,
} from "./helpers.js";

/** Hand-built stand-in for std/core.vis: just enough for the helpers. */
const FIXTURE_CORE = `enum Verdict { approve, changes, reject, sendBack }
doc Doc { }
type Decision {
  verdict: Verdict
  to?: text
  comment: text
}
interface Gate {
  approve(subject: ref<Doc>, ask?: text) -> Decision
}
agent HumanGate implements Gate {
  constructor(name?: text)
  native approve(subject: ref<Doc>, ask?: text) -> Decision
}
agent AutoGate implements Gate {
  constructor(name?: text, verdict?: Verdict)
  native approve(subject: ref<Doc>, ask?: text) -> Decision
}
`;

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) cleanup(r);
});

async function readAll(s: NodeJS.ReadableStream): Promise<string> {
  let t = "";
  for await (const chunk of s) t += String(chunk);
  return t;
}

describe("T14 helper proofs", () => {
  it("scripted() yields its text then ends; openStream() stays open", async () => {
    expect(await readAll(scripted("a\nb\n"))).toBe("a\nb\n");
    const o = openStream("x");
    expect(await settledWithin(readAll(o), 50)).toEqual({ state: "pending" });
    o.end("y");
  });

  it("sink() collects writes; settledWithin() reports all three states", async () => {
    const s = sink();
    s.write("he");
    s.write(Buffer.from("llo"));
    expect(s.text()).toBe("hello");
    expect(await settledWithin(Promise.resolve(1), 50)).toEqual({ state: "fulfilled", value: 1 });
    const err = new Error("x");
    expect(await settledWithin(Promise.reject(err), 50)).toEqual({ state: "rejected", error: err });
    expect(await settledWithin(new Promise(() => {}), 20)).toEqual({ state: "pending" });
  });

  it("markdownFiles() lists .md files recursively; readDoc() splits frontmatter and body", () => {
    const root = tempRoot();
    roots.push(root);
    mkdirSync(join(root, "a", "b"), { recursive: true });
    writeFileSync(join(root, "a", "b", "D1.md"), "---\nverdict: reject\ncomment: no\n---\nSubject: x\n");
    writeFileSync(join(root, "a", "n.json"), "{}");
    writeFileSync(join(root, "top.md"), "---\n---\n");
    const files = markdownFiles(root);
    expect(files).toEqual([join(root, "a", "b", "D1.md"), join(root, "top.md")]);
    const d = readDoc(files[0] ?? "");
    expect(d.frontmatter).toEqual({ verdict: "reject", comment: "no" });
    expect(d.body).toContain("Subject: x");
    expect(readDoc(files[1] ?? "").frontmatter).toEqual({});
    expect(markdownFiles(join(root, "missing"))).toEqual([]);
  });

  it("badChars() flags what lint-chars flags and passes plain text and tabs", () => {
    for (const ch of [ZWSP, RLO, NUL, BEL, ESC, LSEP]) {
      const s = `a${ch}b`;
      expect(badChars(s).length, `U+${(ch.codePointAt(0) ?? 0).toString(16)}`).toBe(1);
      expect(scanText(s).length).toBe(1);
    }
    expect(badChars("plain text\twith tab, émoji 🙂")).toEqual([]);
  });

  it("compileOk + make: fixture gates construct with no session; refs pass the approve input schema", async () => {
    const c = compileOk(`${FIXTURE_CORE}\n${WRITER_SOURCE}`);
    const root = tempRoot();
    roots.push(root);
    const calls = noSession.calls;
    const gate = await make(root, c, "HumanGate", { name: "owner" }, "owner");
    const auto = await make(root, c, "AutoGate", { verdict: "reject" }, "auto");
    const writer = await make(root, c, "Writer", {}, "w1");
    expect(noSession.calls).toBe(calls);
    expect(gate.dir).toBe(join(root, ".agents", "HumanGate", "owner"));
    expect(auto.class).toBe("AutoGate");
    const input = validator(c.classes.HumanGate?.methods.approve?.input ?? {});
    expect(input({ subject: refOf(writer, "public", "spec.md") })).toBe(true);
    expect(input({ subject: refOf(writer, "public", `a${ESC}[2Jb.md`) }), "hostile subject reaches the gate").toBe(
      true,
    );
    expect(input({ subject: "vis://Writer/w1/public/../private/secret.md" })).toBe(false);
    expect(input({ subject: "not a ref" })).toBe(false);
    expect(input({})).toBe(false);
    expect(validator(c.schemas.types.Decision ?? {})({ verdict: "approve", comment: "" })).toBe(true);
    expect(c.schemas.docs.Spec).toBeDefined();
    expect(c.schemas.types.Summary).toBeDefined();
  });

  it("the registry path the tests use (invoke -> native impl -> output check) works with a hand impl", async () => {
    const c = compileOk(`${FIXTURE_CORE}\n${WRITER_SOURCE}`);
    const root = tempRoot();
    roots.push(root);
    const gate = await make(root, c, "HumanGate", {}, "g");
    const writer = await make(root, c, "Writer", {}, "w1");
    const r = new NativeRegistry();
    r.register("HumanGate", "approve", () => ({ verdict: "approve", comment: "hand" }));
    const ir = c.classes.HumanGate;
    if (!ir) throw new Error("no HumanGate");
    await expect(r.invoke(ir, gate, "approve", { subject: refOf(writer, "public", "spec.md") })).resolves.toEqual({
      verdict: "approve",
      comment: "hand",
    });
    const bad = new NativeRegistry();
    bad.register("HumanGate", "approve", () => ({ verdict: "maybe", comment: "" }));
    await expect(bad.invoke(ir, gate, "approve", { subject: refOf(writer, "public", "spec.md") })).rejects.toThrow();
  });

  it("the doc template `new` writes for a Spec state is empty frontmatter (AutoGate must not approve it)", async () => {
    const c = compileOk(`${FIXTURE_CORE}\n${WRITER_SOURCE}`);
    const root = tempRoot();
    roots.push(root);
    const writer = await make(root, c, "Writer", {}, "w1");
    const fm = readDoc(join(writer.dir, "public", "spec.md")).frontmatter;
    expect(validator(c.schemas.docs.Spec ?? {})(fm)).toBe(false);
  });
});
