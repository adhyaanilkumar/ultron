// T07 acceptance: access modifiers (spec section 4 State/public/protected/private, 4.2, 6.2 row "Access modifiers").
// Assumed API: see helpers.ts header. All temp paths contain spaces.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { asObj, makeWorld, type World } from "./helpers.js";

let w: World;
beforeAll(() => {
  w = makeWorld();
});

const f = (o: { dir: string }, access: string, name = "notes.md") => join(o.dir, access, name);

describe("T07 own instance dir", () => {
  it("an object reads and writes its own public/protected/private", async () => {
    for (const a of ["public", "protected", "private"]) {
      expect((await asObj(w, w.A, "Read", { file_path: f(w.A, a) })).denied).toBe(false);
      expect((await asObj(w, w.A, "Write", { file_path: f(w.A, a, "new.md"), content: "x" })).denied).toBe(false);
      expect((await asObj(w, w.A, "Edit", { file_path: f(w.A, a), old_string: "#", new_string: "##" })).denied).toBe(
        false,
      );
    }
  });

  it("relative paths resolve against the instance dir (session cwd)", async () => {
    expect((await asObj(w, w.A, "Read", { file_path: "private/notes.md" })).denied).toBe(false);
    expect((await asObj(w, w.A, "Write", { file_path: "private/deep/new/dir/x.md", content: "x" })).denied).toBe(false);
  });

  it("Glob/Grep with no path search the instance dir and are allowed", async () => {
    expect((await asObj(w, w.A, "Glob", { pattern: "**/*.md" })).denied).toBe(false);
    expect((await asObj(w, w.A, "Grep", { pattern: "notes" })).denied).toBe(false);
  });
});

describe("T07 private", () => {
  it("another object's private/ is denied for every file tool", async () => {
    expect((await asObj(w, w.B, "Read", { file_path: f(w.A, "private") })).denied).toBe(true);
    expect((await asObj(w, w.B, "Write", { file_path: f(w.A, "private"), content: "x" })).denied).toBe(true);
    expect(
      (await asObj(w, w.B, "Edit", { file_path: f(w.A, "private"), old_string: "#", new_string: "" })).denied,
    ).toBe(true);
    expect(
      (await asObj(w, w.B, "NotebookEdit", { notebook_path: f(w.A, "private", "n.ipynb"), new_source: "" })).denied,
    ).toBe(true);
    expect((await asObj(w, w.B, "Glob", { pattern: "*", path: join(w.A.dir, "private") })).denied).toBe(true);
    expect((await asObj(w, w.B, "Grep", { pattern: "x", path: join(w.A.dir, "private") })).denied).toBe(true);
  });

  it("a subclass object cannot read its superclass object's private/", async () => {
    expect((await asObj(w, w.A, "Read", { file_path: f(w.W, "private") })).denied).toBe(true);
  });

  it("Glob with an absolute pattern into another object's private/ is denied", async () => {
    expect((await asObj(w, w.B, "Glob", { pattern: `${join(w.A.dir, "private")}/**/*.md` })).denied).toBe(true);
  });
});

describe("T07 public", () => {
  it("any object may read another object's public/", async () => {
    expect((await asObj(w, w.S, "Read", { file_path: f(w.A, "public") })).denied).toBe(false);
    expect((await asObj(w, w.S, "Grep", { pattern: "x", path: join(w.A.dir, "public") })).denied).toBe(false);
  });

  it("only the owner writes public/ (cross-object Write and Edit denied)", async () => {
    expect((await asObj(w, w.B, "Write", { file_path: f(w.A, "public", "x.md"), content: "x" })).denied).toBe(true);
    expect((await asObj(w, w.B, "Edit", { file_path: f(w.A, "public"), old_string: "#", new_string: "" })).denied).toBe(
      true,
    );
  });
});

describe("T07 protected (Java-like, owner 2026-11-24)", () => {
  it("a subclass object reads its superclass object's protected/ (different package)", async () => {
    // A is Developer extends Worker (pkg sdlc); W is Worker (pkg core).
    expect((await asObj(w, w.A, "Read", { file_path: f(w.W, "protected") })).denied).toBe(false);
  });

  it("a same-package object reads protected/", async () => {
    // B is Reviewer (pkg sdlc), A is Developer (pkg sdlc), unrelated classes.
    expect((await asObj(w, w.B, "Read", { file_path: f(w.A, "protected") })).denied).toBe(false);
  });

  it("an unrelated class in another package is denied", async () => {
    expect((await asObj(w, w.S, "Read", { file_path: f(w.A, "protected") })).denied).toBe(true);
    expect((await asObj(w, w.S, "Grep", { pattern: "x", path: join(w.A.dir, "protected") })).denied).toBe(true);
  });

  it("a superclass object may NOT read a subclass object's protected/ (other package)", async () => {
    expect((await asObj(w, w.W, "Read", { file_path: f(w.A, "protected") })).denied).toBe(true);
  });

  it("cross-object writes to protected/ stay denied, even for subclass and same-package objects", async () => {
    expect((await asObj(w, w.A, "Write", { file_path: f(w.W, "protected", "x.md"), content: "x" })).denied).toBe(true);
    expect((await asObj(w, w.B, "Write", { file_path: f(w.A, "protected", "x.md"), content: "x" })).denied).toBe(true);
    expect(
      (await asObj(w, w.B, "Edit", { file_path: f(w.A, "protected"), old_string: "#", new_string: "" })).denied,
    ).toBe(true);
  });

  it("fails closed when the target object has no object.json", async () => {
    const dir = join(w.agents, "Ghost", "g1", "protected");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "notes.md"), "x");
    expect((await asObj(w, w.B, "Read", { file_path: join(dir, "notes.md") })).denied).toBe(true);
  });
});

describe("T07 escapes", () => {
  it("`..` escapes from the instance dir into another object's private/ are denied", async () => {
    const rel = relative(w.B.dir, f(w.A, "private")); // ..\..\Developer\a1\private\notes.md
    expect(rel.startsWith("..")).toBe(true);
    expect((await asObj(w, w.B, "Read", { file_path: rel })).denied).toBe(true);
    expect(
      (await asObj(w, w.B, "Write", { file_path: `private/../../../Developer/a1/private/x.md`, content: "x" })).denied,
    ).toBe(true);
    // `..` that stays inside the own dir is fine
    expect((await asObj(w, w.B, "Read", { file_path: "public/../private/notes.md" })).denied).toBe(false);
  });

  it("`..` out through the own public/ then into another object's public/ cannot write", async () => {
    expect(
      (await asObj(w, w.B, "Write", { file_path: `public/../../../Developer/a1/public/x.md`, content: "x" })).denied,
    ).toBe(true);
  });

  it("absolute paths outside the instance dir and workspace are denied", async () => {
    const outside = join(w.base, "outside file.txt");
    writeFileSync(outside, "x");
    expect((await asObj(w, w.A, "Read", { file_path: outside })).denied).toBe(true);
    expect((await asObj(w, w.A, "Write", { file_path: join(w.base, "new.txt"), content: "x" })).denied).toBe(true);
    expect((await asObj(w, w.A, "Read", { file_path: join(w.root, "package.json") })).denied).toBe(true);
  });

  it("mixed separators do not bypass the guard", async () => {
    const mixed = f(w.A, "private").split("\\").join("/");
    expect((await asObj(w, w.B, "Read", { file_path: mixed })).denied).toBe(true);
  });

  it("a file tool call with no recognisable path field fails closed", async () => {
    expect((await asObj(w, w.A, "Read", {})).denied).toBe(true);
    expect((await asObj(w, w.A, "Write", { content: "x" })).denied).toBe(true);
  });

  it("case-insensitive compare on Windows: upper-cased own path allowed, other private still denied", async () => {
    if (process.platform !== "win32") return; // case folding is only specified for Windows (spec 4.2)
    expect((await asObj(w, w.A, "Read", { file_path: f(w.A, "private").toUpperCase() })).denied).toBe(false);
    expect((await asObj(w, w.B, "Read", { file_path: f(w.A, "private").toUpperCase() })).denied).toBe(true);
    expect((await asObj(w, w.B, "Read", { file_path: join(w.A.dir, "PRIVATE", "notes.md") })).denied).toBe(true);
    expect((await asObj(w, w.S, "Read", { file_path: join(w.A.dir, "Protected", "notes.md") })).denied).toBe(true);
  });
});

describe("T07 link escapes (realpath)", () => {
  // Directory junctions need no privilege on Windows; "dir" symlinks do on posix none either.
  it("a directory link inside the own dir pointing at another object's private/ is denied", async () => {
    const link = join(w.B.dir, "private", "peek dir");
    symlinkSync(join(w.A.dir, "private"), link, process.platform === "win32" ? "junction" : "dir");
    expect((await asObj(w, w.B, "Read", { file_path: join(link, "notes.md") })).denied).toBe(true);
    expect((await asObj(w, w.B, "Write", { file_path: join(link, "new", "planted.md"), content: "x" })).denied).toBe(
      true,
    );
    expect((await asObj(w, w.B, "Grep", { pattern: "x", path: link })).denied).toBe(true);
  });

  it("a file symlink inside the own dir pointing at another object's private file is denied", async (ctx) => {
    const link = join(w.B.dir, "private", "peek file.md");
    try {
      symlinkSync(f(w.A, "private"), link, "file");
    } catch (e) {
      // Recorded skip: Windows file symlinks need Developer Mode or admin (EPERM). The junction case above
      // still proves realpath on directories.
      const reason = `file symlink not creatable here: ${(e as Error).message}`;
      console.warn(`[T07 skip] ${reason}`);
      ctx.skip(reason);
      return;
    }
    expect((await asObj(w, w.B, "Read", { file_path: link })).denied).toBe(true);
    expect((await asObj(w, w.B, "Edit", { file_path: link, old_string: "#", new_string: "" })).denied).toBe(true);
  });
});
