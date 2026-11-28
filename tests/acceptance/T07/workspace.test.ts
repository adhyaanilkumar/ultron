// T07 acceptance: workspace modes incl. path-level read/write/deny where deny wins (spec section 4 Workspace,
// decision 22), and the "Everything else" row (.ultron/, transcripts, ancestors of forbidden dirs).
// Assumed API: see helpers.ts header. All temp paths contain spaces.
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { globResponse, grepFilesResponse, search, text, walk } from "../T20/helpers.js";
import { asObj, ctxFor, makeWorld, type World, type Ws } from "./helpers.js";

let w: World;
beforeAll(() => {
  w = makeWorld();
});

const ws = (...p: string[]) => join(w.ws, ...p);

describe("T07 workspace: none / read / write", () => {
  it("none: workspace reads and writes are denied", async () => {
    const o = { workspace: "none" as Ws };
    expect((await asObj(w, w.A, "Read", { file_path: ws("src", "a.ts") }, o)).denied).toBe(true);
    expect((await asObj(w, w.A, "Write", { file_path: ws("src", "b.ts"), content: "x" }, o)).denied).toBe(true);
    expect((await asObj(w, w.A, "Grep", { pattern: "x", path: ws("src") }, o)).denied).toBe(true);
  });

  it("read: reads allowed, Write/Edit denied", async () => {
    const o = { workspace: "read" as Ws };
    expect((await asObj(w, w.A, "Read", { file_path: ws("src", "a.ts") }, o)).denied).toBe(false);
    expect((await asObj(w, w.A, "Glob", { pattern: "**/*.ts", path: ws() }, o)).denied).toBe(false);
    expect((await asObj(w, w.A, "Grep", { pattern: "x", path: ws("src") }, o)).denied).toBe(false);
    expect((await asObj(w, w.A, "Write", { file_path: ws("src", "b.ts"), content: "x" }, o)).denied).toBe(true);
    expect(
      (await asObj(w, w.A, "Edit", { file_path: ws("src", "a.ts"), old_string: "e", new_string: "E" }, o)).denied,
    ).toBe(true);
  });

  it("write: reads and writes allowed, including new nested files", async () => {
    const o = { workspace: "write" as Ws };
    expect((await asObj(w, w.A, "Read", { file_path: ws("README.md") }, o)).denied).toBe(false);
    expect((await asObj(w, w.A, "Write", { file_path: ws("src", "new dir", "b.ts"), content: "x" }, o)).denied).toBe(
      false,
    );
    expect(
      (await asObj(w, w.A, "Edit", { file_path: ws("src", "a.ts"), old_string: "e", new_string: "E" }, o)).denied,
    ).toBe(false);
  });

  it("write mode does not open paths outside the workspace root (sibling dir with a shared prefix)", async () => {
    const o = { workspace: "write" as Ws };
    // "work space2" shares the string prefix "work space" but is not inside it.
    expect((await asObj(w, w.A, "Write", { file_path: join(`${w.ws}2`, "x.ts"), content: "x" }, o)).denied).toBe(true);
    expect((await asObj(w, w.A, "Write", { file_path: ws("..", "escape.ts"), content: "x" }, o)).denied).toBe(true);
  });
});

describe("T07 workspace: path-level globs, deny wins (decision 22)", () => {
  const dev = { workspace: { write: ["**"], deny: ["tests/acceptance/**"] } as Ws };

  it("criterion 4: Write/Edit to tests/acceptance/T01/x.test.ts denied, to src/x.ts allowed", async () => {
    expect(
      (await asObj(w, w.A, "Write", { file_path: ws("tests", "acceptance", "T01", "x.test.ts"), content: "x" }, dev))
        .denied,
    ).toBe(true);
    expect(
      (
        await asObj(
          w,
          w.A,
          "Edit",
          { file_path: ws("tests", "acceptance", "T01", "x.test.ts"), old_string: "t", new_string: "" },
          dev,
        )
      ).denied,
    ).toBe(true);
    expect((await asObj(w, w.A, "Write", { file_path: ws("src", "x.ts"), content: "x" }, dev)).denied).toBe(false);
    expect(
      (await asObj(w, w.A, "Edit", { file_path: ws("src", "a.ts"), old_string: "e", new_string: "E" }, dev)).denied,
    ).toBe(false);
  });

  it("deny also wins for reads, new files and other file tools", async () => {
    expect(
      (await asObj(w, w.A, "Read", { file_path: ws("tests", "acceptance", "T01", "x.test.ts") }, dev)).denied,
    ).toBe(true);
    expect(
      (await asObj(w, w.A, "Write", { file_path: ws("tests", "acceptance", "T99", "new.test.ts"), content: "x" }, dev))
        .denied,
    ).toBe(true);
    expect(
      (
        await asObj(
          w,
          w.A,
          "NotebookEdit",
          { notebook_path: ws("tests", "acceptance", "n.ipynb"), new_source: "" },
          dev,
        )
      ).denied,
    ).toBe(true);
    expect((await asObj(w, w.A, "Grep", { pattern: "x", path: ws("tests", "acceptance") }, dev)).denied).toBe(true);
    expect(
      (await asObj(w, w.A, "Write", { file_path: ws("tests", "unit", "u.test.ts"), content: "x" }, dev)).denied,
    ).toBe(false);
  });

  it("deny cannot be dodged with relative paths, `..` or mixed separators", async () => {
    const rel = `${ws("src")}/../tests/acceptance/T01/x.test.ts`;
    expect((await asObj(w, w.A, "Write", { file_path: rel, content: "x" }, dev)).denied).toBe(true);
    const slashed = ws("tests", "acceptance", "T01", "x.test.ts").split("\\").join("/");
    expect((await asObj(w, w.A, "Write", { file_path: slashed, content: "x" }, dev)).denied).toBe(true);
  });

  it("deny globs match case-insensitively on Windows", async () => {
    if (process.platform !== "win32") return; // case folding is only specified for Windows (spec 4.2)
    expect(
      (await asObj(w, w.A, "Write", { file_path: ws("Tests", "Acceptance", "T01", "x.test.ts"), content: "x" }, dev))
        .denied,
    ).toBe(true);
  });

  // Superseded by spec decision 28 (T22): was "Glob/Grep on an ancestor of a denied dir is denied; on an
  // unrelated subdir allowed". Searching a granted ancestor of a deny dir is now allowed, and the T20
  // PostToolUse filter must hide every denied hit (safety intent kept: nothing under the deny dir leaks).
  it("Glob/Grep on an ancestor of a denied dir is allowed but never shows denied hits; unrelated subdir allowed", async () => {
    expect((await asObj(w, w.A, "Grep", { pattern: "x", path: ws("tests") }, dev)).denied).toBe(false);
    expect((await asObj(w, w.A, "Glob", { pattern: "**/*.ts", path: ws() }, dev)).denied).toBe(false);
    expect((await asObj(w, w.A, "Glob", { pattern: "**/*.ts", path: ws("src") }, dev)).denied).toBe(false);
    const ctx = ctxFor(w, w.A, dev);
    const g = await search(ctx, w, "Glob", { pattern: "**/*.ts", path: ws() }, globResponse(walk(ws())));
    expect(g.denied).toBe(false);
    expect(text(g)).not.toContain("x.test.ts");
    expect(text(g)).toContain("a.ts");
    const r = await search(
      ctx,
      w,
      "Grep",
      { pattern: "t", path: ws("tests") },
      grepFilesResponse(walk(ws("tests")), "t"),
    );
    expect(r.denied).toBe(false);
    expect(text(r)).not.toContain("x.test.ts");
  });

  it("read defaults to ** when write is given; writes limited to write globs", async () => {
    const o = { workspace: { write: ["src/**"] } as Ws };
    expect((await asObj(w, w.A, "Read", { file_path: ws("README.md") }, o)).denied).toBe(false);
    expect((await asObj(w, w.A, "Write", { file_path: ws("src", "y.ts"), content: "x" }, o)).denied).toBe(false);
    expect((await asObj(w, w.A, "Write", { file_path: ws("README.md"), content: "x" }, o)).denied).toBe(true);
  });

  it("read-only globs: only matching files readable, nothing writable", async () => {
    const o = { workspace: { read: ["docs/**"] } as Ws };
    expect((await asObj(w, w.A, "Read", { file_path: ws("docs", "d.md") }, o)).denied).toBe(false);
    expect((await asObj(w, w.A, "Read", { file_path: ws("src", "a.ts") }, o)).denied).toBe(true);
    expect((await asObj(w, w.A, "Write", { file_path: ws("docs", "e.md"), content: "x" }, o)).denied).toBe(true);
  });
});

describe("T07 everything else is denied", () => {
  const all = { workspace: "write" as Ws };

  it(".ultron/ (transcripts, journal, build) is denied for read and write", async () => {
    const t = join(w.ultron, "runs", "r1", "transcripts", "s1.jsonl");
    expect((await asObj(w, w.A, "Read", { file_path: t }, all)).denied).toBe(true);
    expect(
      (await asObj(w, w.A, "Read", { file_path: join(w.ultron, "runs", "r1", "journal.jsonl") }, all)).denied,
    ).toBe(true);
    expect(
      (await asObj(w, w.A, "Write", { file_path: join(w.ultron, "build", "Developer.json"), content: "{}" }, all))
        .denied,
    ).toBe(true);
    expect((await asObj(w, w.A, "Grep", { pattern: "x", path: join(w.ultron, "runs") }, all)).denied).toBe(true);
  });

  it(".agents/ and .ultron/ stay denied even when the workspace root is the project root with write: **", async () => {
    const o = { workspace: { write: ["**"] } as Ws, workspaceRoot: w.root };
    expect(
      (await asObj(w, w.A, "Read", { file_path: join(w.ultron, "runs", "r1", "transcripts", "s1.jsonl") }, o)).denied,
    ).toBe(true);
    expect((await asObj(w, w.B, "Read", { file_path: join(w.A.dir, "private", "notes.md") }, o)).denied).toBe(true);
    expect((await asObj(w, w.B, "Write", { file_path: join(w.A.dir, "public", "x.md"), content: "x" }, o)).denied).toBe(
      true,
    );
  });

  it("Glob/Grep on ancestors of forbidden dirs (.agents/, .agents/<Class>/, project root) are denied", async () => {
    expect((await asObj(w, w.A, "Glob", { pattern: "**/*", path: w.agents })).denied).toBe(true);
    expect((await asObj(w, w.A, "Grep", { pattern: "x", path: join(w.agents, "Developer") })).denied).toBe(true);
    expect((await asObj(w, w.A, "Grep", { pattern: "x", path: w.root })).denied).toBe(true);
    expect((await asObj(w, w.A, "Glob", { pattern: "**/*", path: w.base })).denied).toBe(true);
    // relative ancestor from the cwd
    expect((await asObj(w, w.A, "Grep", { pattern: "x", path: ".." })).denied).toBe(true);
  });
});
