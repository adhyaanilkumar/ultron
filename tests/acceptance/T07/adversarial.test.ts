// T07 acceptance, tester round 1: adversarial cases added after the developer's round 1.
// Search leaks (Glob brace expansion, 8.3 names), the developer's extra rules (object.json, shell tools,
// UNC/device paths, ':' streams, trailing dots, hook cwd), and checks that those rules do not block legit work.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { asObj, call, createGuard, ctxFor, makeWorld, type World, type Ws } from "./helpers.js";

let w: World;
beforeAll(() => {
  w = makeWorld();
});

const ws = (...p: string[]) => join(w.ws, ...p);
const dev = { workspace: { write: ["**"], deny: ["tests/acceptance/**"] } as Ws };
const win = process.platform === "win32";

describe("T07 adversarial: search leaks", () => {
  it("Glob brace alternation cannot climb out of the cwd into another object's private/", async () => {
    // From .agents/Developer/a1, {..,x}/{..,x} expands to ../.. = .agents
    const r = await asObj(w, w.A, "Glob", { pattern: "{..,x}/{..,x}/Reviewer/b1/private/*.md" });
    expect(r.denied).toBe(true);
  });

  it("Glob brace alternation cannot climb from an allowed workspace dir into a denied subtree", async () => {
    const r = await asObj(w, w.A, "Glob", { pattern: "{..,x}/tests/acceptance/**/*.ts", path: ws("src") }, dev);
    expect(r.denied).toBe(true);
  });

  it("Glob with an allowed static prefix under the workspace root is allowed (deny elsewhere)", async () => {
    expect((await asObj(w, w.A, "Glob", { pattern: "src/**/*.ts", path: ws() }, dev)).denied).toBe(false);
  });

  it("Glob/Grep pointed at a single denied file are denied", async () => {
    const f = ws("tests", "acceptance", "T01", "x.test.ts");
    expect((await asObj(w, w.A, "Grep", { pattern: "t", path: f }, dev)).denied).toBe(true);
    expect((await asObj(w, w.A, "Glob", { pattern: f }, dev)).denied).toBe(true);
  });

  it("Windows 8.3 short names cannot dodge a deny glob", async (ctx) => {
    if (!win) return;
    const short = ws("tests", "ACCEPT~1", "T01", "x.test.ts");
    if (!existsSync(short)) {
      ctx.skip("8.3 short names are disabled on this volume");
      return;
    }
    expect((await asObj(w, w.A, "Write", { file_path: short, content: "x" }, dev)).denied).toBe(true);
    expect((await asObj(w, w.A, "Grep", { pattern: "t", path: ws("tests", "ACCEPT~1") }, dev)).denied).toBe(true);
  });
});

describe("T07 adversarial: developer's extra rules hold", () => {
  it("an object cannot rewrite its own object.json, but may read it; others' object.json is denied", async () => {
    expect((await asObj(w, w.A, "Write", { file_path: "object.json", content: "{}" })).denied).toBe(true);
    expect((await asObj(w, w.A, "Edit", { file_path: "object.json", old_string: "a", new_string: "b" })).denied).toBe(
      true,
    );
    expect((await asObj(w, w.A, "Read", { file_path: "object.json" })).denied).toBe(false);
    expect((await asObj(w, w.B, "Read", { file_path: join(w.A.dir, "object.json") })).denied).toBe(true);
  });

  it("shell and unchecked-path tools are denied even when listed", async () => {
    const tools = ["Read", "PowerShell", "BashOutput", "MultiEdit", "LS", "NotebookRead"];
    for (const t of ["PowerShell", "BashOutput"]) {
      expect((await asObj(w, w.A, t, { command: "dir" }, { tools })).denied).toBe(true);
    }
    expect((await asObj(w, w.A, "MultiEdit", { file_path: "private/notes.md", edits: [] }, { tools })).denied).toBe(
      true,
    );
    expect((await asObj(w, w.A, "LS", { path: w.agents }, { tools })).denied).toBe(true);
    expect((await asObj(w, w.A, "NotebookRead", { notebook_path: "private/n.ipynb" }, { tools })).denied).toBe(true);
  });

  it("the hook input's cwd is ignored: relative paths resolve against the instance dir", async () => {
    const g = createGuard(ctxFor(w, w.A));
    // A claims cwd = B's dir; "private/notes.md" must mean A's own file (allowed) ...
    expect((await call(g, w, w.B.dir, "Read", { file_path: "private/notes.md" })).denied).toBe(false);
    // ... and a write meant for B's private via the forged cwd is not B's: it lands in A's own private/.
    expect(
      (await call(g, w, w.B.dir, "Write", { file_path: "../../Reviewer/b1/private/x.md", content: "x" })).denied,
    ).toBe(true);
  });

  it("Windows: trailing dots/spaces, ':' streams and UNC/device paths do not bypass", async () => {
    if (!win) return;
    expect((await asObj(w, w.B, "Read", { file_path: join(w.A.dir, "private.", "notes.md") })).denied).toBe(true);
    expect((await asObj(w, w.B, "Read", { file_path: `${join(w.A.dir, "private")} ${"\\"}notes.md` })).denied).toBe(
      true,
    );
    expect((await asObj(w, w.B, "Read", { file_path: `\\\\?\\${join(w.A.dir, "private", "notes.md")}` })).denied).toBe(
      true,
    );
    expect(
      (await asObj(w, w.B, "Read", { file_path: `\\\\localhost\\C$\\${w.A.dir.slice(3)}\\private\\notes.md` })).denied,
    ).toBe(true);
    expect((await asObj(w, w.A, "Write", { file_path: "private/x.md:hidden", content: "x" })).denied).toBe(true);
    expect(
      (await asObj(w, w.A, "Write", { file_path: ws("tests", "acceptance.", "T01", "y.ts"), content: "x" }, dev))
        .denied,
    ).toBe(true);
  });
});

describe("T07 adversarial: extra rules do not block legitimate work", () => {
  it("own writes with spaces, dots and nested new dirs are allowed", async () => {
    for (const p of ["public/sub dir/a b.md", "private/a.b.c.json", "protected/.hidden/x.md", "private/n.ipynb"]) {
      const tool = p.endsWith(".ipynb") ? "NotebookEdit" : "Write";
      const input = tool === "NotebookEdit" ? { notebook_path: p, new_source: "" } : { file_path: p, content: "x" };
      expect((await asObj(w, w.A, tool, input)).denied, p).toBe(false);
    }
  });

  it("workspace writes to dotfiles and multi-dot names are allowed in write mode", async () => {
    const o = { workspace: "write" as Ws };
    expect((await asObj(w, w.A, "Write", { file_path: ws(".env.example"), content: "x" }, o)).denied).toBe(false);
    expect((await asObj(w, w.A, "Write", { file_path: ws("src", "a.spec.helper.ts"), content: "x" }, o)).denied).toBe(
      false,
    );
  });

  it("Grep/Glob on a dir granted by a read glob is allowed", async () => {
    const o = { workspace: { read: ["docs/**"] } as Ws };
    expect((await asObj(w, w.A, "Grep", { pattern: "d", path: ws("docs") }, o)).denied).toBe(false);
    expect((await asObj(w, w.A, "Glob", { pattern: "docs/**/*.md", path: ws() }, o)).denied).toBe(false);
  });

  it("same-package and subclass objects may Grep/Glob protected/ they can read", async () => {
    expect((await asObj(w, w.B, "Grep", { pattern: "x", path: join(w.A.dir, "protected") })).denied).toBe(false);
    expect((await asObj(w, w.A, "Glob", { pattern: "*.md", path: join(w.W.dir, "protected") })).denied).toBe(false);
  });
});
