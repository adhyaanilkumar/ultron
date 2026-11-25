import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { createGuard, type GuardContext } from "../../src/guard/index.js";

let root: string;
let me: string;
let other: string;
let ws: string;

beforeAll(() => {
  const base = mkdtempSync(join(tmpdir(), "guard policy "));
  root = join(base, "proj");
  ws = join(base, "ws");
  me = join(root, ".agents", "Me", "m1");
  other = join(root, ".agents", "Other", "o1");
  for (const d of [me, other])
    for (const a of ["public", "protected", "private"]) mkdirSync(join(d, a), { recursive: true });
  writeFileSync(join(me, "object.json"), JSON.stringify({ class: "Me", id: "m1", package: "p", classChain: ["Me"] }));
  writeFileSync(join(other, "object.json"), "{not json");
  writeFileSync(join(other, "public", "a.md"), "a");
  mkdirSync(join(ws, "src"), { recursive: true });
});

function ctx(over: Partial<GuardContext> = {}): GuardContext {
  return {
    className: "Me",
    classChain: ["Me"],
    package: "p",
    instanceDir: me,
    projectRoot: root,
    workspaceRoot: ws,
    workspace: "write",
    tools: ["Read", "Write", "Edit", "Glob", "Grep"],
    ...over,
  };
}

async function run(c: GuardContext, tool: string, input: Record<string, unknown>) {
  const g = createGuard(c);
  const m = g.hooks.PreToolUse[0];
  if (!m) throw new Error("no matcher");
  const h = m.hooks[0];
  if (!h) throw new Error("no hook");
  const res = (await h({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, cwd: me }, "t", {
    signal: new AbortController().signal,
  })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
  return res.hookSpecificOutput?.permissionDecision === "deny";
}

describe("guard policy edges", () => {
  it("an object cannot rewrite its own object.json (class/package spoofing) but may read it", async () => {
    expect(await run(ctx(), "Write", { file_path: join(me, "object.json"), content: "{}" })).toBe(true);
    expect(await run(ctx(), "Read", { file_path: join(me, "object.json") })).toBe(false);
  });

  it("a corrupt object.json fails closed, even for public/", async () => {
    expect(await run(ctx(), "Read", { file_path: join(other, "public", "a.md") })).toBe(true);
  });

  it("Glob patterns that climb with `..` after a wildcard are denied", async () => {
    expect(await run(ctx(), "Glob", { pattern: "*/../../../Other/o1/private/*" })).toBe(true);
    expect(await run(ctx(), "Glob", { pattern: "private/**/*.md" })).toBe(false);
  });

  it("a Glob pattern relative to path climbing out of the workspace is denied", async () => {
    expect(await run(ctx(), "Glob", { pattern: "../proj/.agents/**", path: ws })).toBe(true);
  });

  it("Grep's pattern is a regex, not a path", async () => {
    expect(await run(ctx(), "Grep", { pattern: "/etc/passwd", path: join(ws, "src") })).toBe(false);
  });

  it("a non-string path field fails closed", async () => {
    expect(await run(ctx(), "Read", { file_path: 42 })).toBe(true);
    expect(await run(ctx(), "Glob", { pattern: 1 })).toBe(true);
  });

  it("returns {} (no decision) on allow so other hooks still run", async () => {
    const g = createGuard(ctx());
    const h = g.hooks.PreToolUse[0]?.hooks[0];
    const res = await h?.(
      { hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "private/x.md" }, cwd: me },
      "t",
      { signal: new AbortController().signal },
    );
    expect(res).toEqual({});
  });

  it("journal entries carry the resolved path for file tools", async () => {
    const seen: { path?: string }[] = [];
    const g = createGuard(ctx({ journal: (e) => seen.push(e) }));
    await g.hooks.PreToolUse[0]?.hooks[0]?.(
      { hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "private/x.md" }, cwd: me },
      "t",
      { signal: new AbortController().signal },
    );
    expect(seen[0]?.path?.endsWith("x.md")).toBe(true);
  });
});

describe("Glob climb forms", () => {
  it("brace, class and extglob forms of `..` are denied", async () => {
    for (const pattern of ["{..,x}/{..,x}/Other/o1/private/*", "[.][.]/*", "@(..|x)/*"]) {
      expect(await run(ctx(), "Glob", { pattern }), pattern).toBe(true);
    }
    expect(await run(ctx(), "Glob", { pattern: "**/*.{md,txt}" })).toBe(false);
  });
});

describe("Glob: every brace expansion is checked as its own pattern", () => {
  const fwd = (p: string) => p.split(String.fromCodePoint(92)).join("/");
  const sep = String.fromCodePoint(92);

  it("an absolute branch to another object's dir or .ultron/ is denied, wherever the brace sits", async () => {
    const otherPriv = fwd(join(other, "private"));
    const ultron = fwd(join(root, ".ultron"));
    for (const pattern of [
      `{${otherPriv},x}/*.md`,
      `{x,${otherPriv}}/*.md`,
      `{x,{y,${otherPriv}}}/*.md`,
      `{x,${ultron}}/**`,
      `{private,${otherPriv}}/*.md`,
    ]) {
      expect(await run(ctx(), "Glob", { pattern }), pattern).toBe(true);
    }
  });

  it("an absolute branch is denied even when Glob has a path", async () => {
    expect(await run(ctx(), "Glob", { pattern: `{src,${fwd(join(other, "private"))}}/*`, path: ws })).toBe(true);
  });

  it("home dirs, drive letters, colons and separators after the first segment are denied", async () => {
    for (const pattern of [
      "~/x/*",
      "{x,~}/*",
      "{x,~root}/*",
      "a/C:/x/*",
      "{x,C:}/*",
      "x/{,/}etc/*",
      `x/{,${sep}}etc/*`,
      `x${sep}${sep}y/*`,
      "x//y/*",
      "{x,//server/share}/*",
    ]) {
      expect(await run(ctx(), "Glob", { pattern }), pattern).toBe(true);
    }
  });

  it("a bare root or drive as the static prefix is searched as that root, not the cwd", async () => {
    expect(await run(ctx(), "Glob", { pattern: "/*" })).toBe(true);
    expect(await run(ctx(), "Glob", { pattern: "{private,/}*" })).toBe(true);
    if (process.platform === "win32") {
      expect(await run(ctx(), "Glob", { pattern: "C:/*" })).toBe(true);
      expect(await run(ctx(), "Glob", { pattern: "C:*" })).toBe(true);
    }
  });

  it("all-allowed expansions stay allowed", async () => {
    expect(await run(ctx(), "Glob", { pattern: "{public,private}/*.md" })).toBe(false);
    expect(await run(ctx(), "Glob", { pattern: "{src,src}/**/*.{ts,tsx}", path: ws })).toBe(false);
    expect(await run(ctx(), "Glob", { pattern: `${fwd(join(me, "private"))}/*.md` })).toBe(false);
  });

  it("brace expansions over the cap are denied", async () => {
    expect(await run(ctx(), "Glob", { pattern: "{a,b,c,d}{a,b,c,d}{a,b,c,d}{a,b,c,d}{a,b,c,d}/*" })).toBe(true);
  });
});

describe("T22 search rule (decision 28)", () => {
  const dev = { write: ["**"], deny: ["tests/acceptance/**"] };

  it("a granted root with a deny glob below it is allowed (filtered later)", async () => {
    expect(await run(ctx({ workspace: dev }), "Grep", { pattern: "x", path: ws })).toBe(false);
    expect(await run(ctx({ workspace: dev }), "Glob", { pattern: "tests/**/*.ts", path: ws })).toBe(false);
  });

  it("a root a deny glob matches itself stays denied", async () => {
    expect(await run(ctx({ workspace: dev }), "Grep", { pattern: "x", path: join(ws, "tests", "acceptance") })).toBe(
      true,
    );
    expect(
      await run(ctx({ workspace: { read: ["**"], deny: ["src"] } }), "Grep", { pattern: "x", path: join(ws, "src") }),
    ).toBe(true);
  });

  it("the project root as workspace root: allowed with a grant, denied without one", async () => {
    expect(await run(ctx({ workspaceRoot: root, workspace: dev }), "Grep", { pattern: "x", path: root })).toBe(false);
    expect(await run(ctx({ workspaceRoot: root, workspace: "read" }), "Glob", { pattern: "**/*", path: root })).toBe(
      false,
    );
    expect(await run(ctx({ workspaceRoot: root, workspace: "none" }), "Grep", { pattern: "x", path: root })).toBe(true);
    expect(
      await run(ctx({ workspaceRoot: root, workspace: { read: ["docs/**"] } }), "Grep", { pattern: "x", path: root }),
    ).toBe(false);
    expect(
      await run(ctx({ workspaceRoot: root, workspace: { read: ["**"], deny: ["**"] } }), "Grep", {
        pattern: "x",
        path: root,
      }),
    ).toBe(true);
  });

  it(".agents/ and .ultron/ themselves stay denied even when the workspace root holds them", async () => {
    const c = ctx({ workspaceRoot: root, workspace: dev });
    expect(await run(c, "Grep", { pattern: "x", path: join(root, ".agents") })).toBe(true);
    expect(await run(c, "Grep", { pattern: "x", path: join(root, ".ultron") })).toBe(true);
    expect(await run(c, "Glob", { pattern: ".ultron/**/*", path: root })).toBe(true);
    expect(await run(c, "Grep", { pattern: "x", path: join(root, ".agents", "Other") })).toBe(true);
  });

  it("an ancestor of the project root outside the workspace stays denied", async () => {
    const c = ctx({ workspace: dev });
    expect(await run(c, "Grep", { pattern: "x", path: root })).toBe(true);
    expect(await run(c, "Grep", { pattern: "x", path: join(root, "..") })).toBe(true);
  });
});
