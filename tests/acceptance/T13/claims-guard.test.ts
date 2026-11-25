// T13 acceptance: the write-claim table in the path guard (spec 4.1 "write claims", 4.2). The first
// iteration to write a workspace file claims it until the loop ends; another iteration writing it is denied
// (reason names WriteConflict) and the guard's check() raises WriteConflict. Claims are keyed by the guard's
// canonical path, so case variants, trailing dots, `..`, separators and junctions cannot dodge them.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGuard, type GuardContext, type JournalEntry } from "../../../src/guard/index.js";
import { IS_WINDOWS } from "../../../src/guard/paths.js";
import { fwd, loadClaims, makeWorld, type World, type WriteClaimsLike } from "./helpers.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

type G = ReturnType<typeof createGuard>;

interface Made {
  guard: G;
  journal: (JournalEntry & { iteration?: unknown })[];
  inst: string;
}

let next = 0;
function guardFor(
  w: World,
  claims: WriteClaimsLike | undefined,
  iteration: number[] | undefined,
  workspace: GuardContext["workspace"] = "write",
): Made {
  const inst = join(w.root, ".agents", "Writer", `w${next++}`);
  mkdirSync(join(inst, "private"), { recursive: true });
  const journal: (JournalEntry & { iteration?: unknown })[] = [];
  const ctx = {
    className: "Writer",
    classChain: ["Writer"],
    package: "t13",
    instanceDir: inst,
    projectRoot: w.root,
    workspaceRoot: w.workspace,
    workspace,
    tools: ["Read", "Write", "Edit"],
    journal: (e: JournalEntry) => journal.push(structuredClone(e)),
    ...(claims ? { claims } : {}),
    ...(iteration ? { iteration } : {}),
  };
  return { guard: createGuard(ctx as GuardContext), journal, inst };
}

/** Runs the PreToolUse hook for one file tool call; "allow" or the deny reason. */
async function use(m: Made, tool: "Write" | "Edit" | "Read", file: string): Promise<string> {
  const input =
    tool === "Write"
      ? { file_path: file, content: "x" }
      : tool === "Edit"
        ? { file_path: file, old_string: "x", new_string: "y" }
        : { file_path: file };
  const matchers = m.guard.hooks.PreToolUse;
  let reason = "allow";
  for (const mt of matchers) {
    for (const cb of mt.hooks) {
      const out = (await cb(
        {
          hook_event_name: "PreToolUse",
          tool_name: tool,
          tool_input: input,
          tool_use_id: "toolu_t13",
          session_id: "s",
          cwd: m.inst,
          transcript_path: "",
        },
        "toolu_t13",
        { signal: new AbortController().signal },
      )) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
      if (out.hookSpecificOutput?.permissionDecision === "deny") {
        reason = out.hookSpecificOutput.permissionDecisionReason ?? "deny";
      }
    }
  }
  return reason;
}

function checkError(m: Made): (Error & { kind?: string }) | undefined {
  try {
    m.guard.check();
    return undefined;
  } catch (e) {
    return e as Error & { kind?: string };
  }
}

async function setup() {
  const api = await loadClaims();
  world = makeWorld();
  return { api, w: world, claims: new api.WriteClaims(), f: join(world.workspace, "out.txt") };
}

describe("T13 write claims in the guard", () => {
  it("two sibling iterations write the same file: the second is denied and its check() raises WriteConflict", async () => {
    const { api, w, claims, f } = await setup();
    const a = guardFor(w, claims, [0]);
    const b = guardFor(w, claims, [1]);
    expect(await use(a, "Write", f)).toBe("allow");
    const r = await use(b, "Write", f);
    expect(r).toContain("WriteConflict");
    expect(claims.size).toBe(1);
    expect(checkError(a)).toBeUndefined();
    const e = checkError(b);
    expect(e?.kind).toBe("WriteConflict");
    expect(e).toBeInstanceOf(api.WriteConflict);
  });

  it("Edit counts as a write; the same iteration may write and edit its own claim again", async () => {
    const { w, claims, f } = await setup();
    const a = guardFor(w, claims, [0]);
    const a2 = guardFor(w, claims, [0]); // another object in the same iteration
    const b = guardFor(w, claims, [1]);
    expect(await use(a, "Write", f)).toBe("allow");
    expect(await use(a, "Edit", f)).toBe("allow");
    expect(await use(a2, "Write", f)).toBe("allow");
    expect(await use(b, "Edit", f)).toContain("WriteConflict");
    expect(checkError(a)).toBeUndefined();
    expect(checkError(a2)).toBeUndefined();
  });

  it("different files do not conflict, and a claimed file stays readable by other iterations", async () => {
    const { w, claims, f } = await setup();
    const a = guardFor(w, claims, [0]);
    const b = guardFor(w, claims, [1]);
    expect(await use(a, "Write", f)).toBe("allow");
    expect(await use(b, "Write", join(w.workspace, "other.txt"))).toBe("allow");
    expect(await use(b, "Read", f)).toBe("allow");
    expect(claims.size).toBe(2);
    expect(checkError(b)).toBeUndefined();
  });

  it("an ancestor and its descendant iteration share claims; cousins conflict", async () => {
    const { w, claims, f } = await setup();
    expect(await use(guardFor(w, claims, [0]), "Write", f)).toBe("allow");
    expect(await use(guardFor(w, claims, [0, 1]), "Write", f)).toBe("allow");
    expect(await use(guardFor(w, claims, [0, 1, 2]), "Write", f)).toBe("allow");
    expect(await use(guardFor(w, claims, [1, 0]), "Write", f)).toContain("WriteConflict");
    expect(await use(guardFor(w, claims, [1]), "Write", f)).toContain("WriteConflict");
  });

  it("endLoop(parent) passes an inner loop's claims up to the parent; endLoop([]) drops all", async () => {
    const { w, claims, f } = await setup();
    expect(await use(guardFor(w, claims, [0, 1]), "Write", f)).toBe("allow");
    expect(await use(guardFor(w, claims, [0, 2]), "Write", f)).toContain("WriteConflict");
    claims.endLoop([0]); // the inner loop of outer iteration 0 ended
    expect(await use(guardFor(w, claims, [0, 2]), "Write", f), "now held by [0], an ancestor").toBe("allow");
    // The rerun claim above went to [0, 2]; end that inner loop too, then the outer one.
    claims.endLoop([0]);
    expect(await use(guardFor(w, claims, [1]), "Write", f), "outer sibling still conflicts").toContain("WriteConflict");
    claims.endLoop([]);
    expect(claims.size).toBe(0);
    expect(await use(guardFor(w, claims, [1]), "Write", f)).toBe("allow");
  });

  it("a guard with no iteration (outside any parallel for) never claims", async () => {
    const { w, claims, f } = await setup();
    expect(await use(guardFor(w, claims, undefined), "Write", f)).toBe("allow");
    expect(claims.size).toBe(0);
    expect(await use(guardFor(w, claims, [1]), "Write", f)).toBe("allow");
  });

  it("a write the policy denies does not claim the file", async () => {
    const { w, claims, f } = await setup();
    const denied = guardFor(w, claims, [0], { write: ["**"], deny: ["out.txt"] });
    const r = await use(denied, "Write", f);
    expect(r).not.toBe("allow");
    expect(r).not.toContain("WriteConflict");
    expect(claims.size).toBe(0);
    expect(await use(guardFor(w, claims, [1]), "Write", f)).toBe("allow");
  });

  it("writes to the object's own instance dir are not workspace writes and are not claimed", async () => {
    const { w, claims } = await setup();
    const a = guardFor(w, claims, [0]);
    expect(await use(a, "Write", join(a.inst, "private", "notes.md"))).toBe("allow");
    expect(claims.size).toBe(0);
  });

  it("the guard journal entry of a claimed write and of a conflict carry the iteration path", async () => {
    const { w, claims, f } = await setup();
    const a = guardFor(w, claims, [0]);
    const b = guardFor(w, claims, [1, 2]);
    await use(a, "Write", f);
    await use(b, "Write", f);
    expect(a.journal.at(-1)).toMatchObject({ tool: "Write", decision: "allow", iteration: [0] });
    expect(b.journal.at(-1)).toMatchObject({ tool: "Write", decision: "deny", iteration: [1, 2] });
    expect(String(b.journal.at(-1)?.reason)).toContain("WriteConflict");
  });
});

describe("T13 write claims: path variants cannot dodge a claim", () => {
  const variants: [string, (w: World, inst: string) => string][] = [
    ["forward slashes", (w) => fwd(join(w.workspace, "real", "f.txt"))],
    ["a `..` segment", (w) => join(w.workspace, "real", "sub", "..", "f.txt")],
    ["a path relative to the instance dir", () => "../../../ws/real/f.txt"],
    ["a junction (or dir symlink) to the same folder", (w) => join(w.workspace, "link", "f.txt")],
  ];
  if (IS_WINDOWS) {
    variants.push(["upper case (Windows)", (w) => join(w.workspace, "REAL", "F.TXT")]);
    variants.push(["mixed case drive and dirs (Windows)", (w) => join(w.workspace, "Real", "f.TXT").toLowerCase()]);
    variants.push(["a trailing dot (Windows drops it)", (w) => `${join(w.workspace, "real", "f.txt")}.`]);
    variants.push(["a trailing space (Windows drops it)", (w) => `${join(w.workspace, "real", "f.txt")} `]);
  }

  async function world2() {
    const api = await loadClaims();
    world = makeWorld();
    const real = join(world.workspace, "real");
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, "f.txt"), "x");
    symlinkSync(real, join(world.workspace, "link"), IS_WINDOWS ? "junction" : "dir");
    return { w: world, claims: new api.WriteClaims(), canonicalFile: join(real, "f.txt") };
  }

  it.each(variants)("claimed by its real path, then written through %s: WriteConflict", async (_n, variant) => {
    const { w, claims, canonicalFile } = await world2();
    expect(await use(guardFor(w, claims, [0]), "Write", canonicalFile)).toBe("allow");
    const b = guardFor(w, claims, [1]);
    expect(await use(b, "Write", variant(w, b.inst))).toContain("WriteConflict");
    expect(checkError(b)?.kind).toBe("WriteConflict");
  });

  it.each(variants)("claimed through %s, then written by its real path: WriteConflict", async (_n, variant) => {
    const { w, claims, canonicalFile } = await world2();
    const a = guardFor(w, claims, [0]);
    expect(await use(a, "Write", variant(w, a.inst))).toBe("allow");
    expect(await use(guardFor(w, claims, [1]), "Write", canonicalFile)).toContain("WriteConflict");
    expect(claims.size).toBe(1);
  });

  it("a claim on a file that does not exist yet also holds for its `..` and case variants", async () => {
    const { w, claims } = await world2();
    const fresh = join(w.workspace, "new", "g.txt");
    expect(await use(guardFor(w, claims, [0]), "Write", fresh)).toBe("allow");
    expect(await use(guardFor(w, claims, [1]), "Write", join(w.workspace, "new", "x", "..", "g.txt"))).toContain(
      "WriteConflict",
    );
    if (IS_WINDOWS) {
      expect(await use(guardFor(w, claims, [2]), "Write", fresh.toUpperCase())).toContain("WriteConflict");
    }
  });
});
