// T20 tester round 1: adversarial cases against the PostToolUse search filter.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { createGuard } from "../../../src/guard/index.js";
import { ctxFor, globResponse, grepContentResponse, link, makeWorld, names, search, text, walk } from "./helpers.js";

function needLink(t: { skip: (note?: string) => void }, target: string, at: string): void {
  const why = link(target, at);
  if (why !== null) {
    console.warn(`T20 skip: ${why}`);
    t.skip(why);
  }
}

function mdWorld() {
  const w = makeWorld();
  writeFileSync(join(w.ws, "README.md"), "TOKEN readme-body\n");
  writeFileSync(join(w.ws, "docs", "d.md"), "TOKEN docs-body\n");
  const ws = { read: ["**/*.md"], deny: ["docs/secret/**"] };
  return { w, ws };
}

describe("T20 adversarial: Grep content line parsing", () => {
  it("a denied file whose name extends an allowed file's name (prefix + `-`/`:`) never leaks", async () => {
    const { w, ws } = mdWorld();
    // docs/x.md is allowed; docs/x.md-1-old.ts is not (not *.md). Its lines start with the allowed name.
    writeFileSync(join(w.ws, "docs", "x.md"), "TOKEN x-ok\n");
    writeFileSync(join(w.ws, "docs", "x.md-1-old.ts"), "TOKEN prefix-secret\n");
    const s = await search(
      ctxFor(w, w.A, { workspace: ws }),
      w,
      "Grep",
      { path: w.ws, pattern: "TOKEN", output_mode: "content" },
      grepContentResponse(walk(w.ws), "TOKEN"),
    );
    expect(s.denied).toBe(false);
    expect(text(s)).not.toContain("prefix-secret");
    expect(text(s)).toContain("x-ok");
  });

  it("context lines (`path-N-text`) from a denied file never leak", async () => {
    const { w, ws } = mdWorld();
    writeFileSync(join(w.ws, "src", "ctx.ts"), "line1\nTOKEN ctx-secret\n");
    const ctxFile = join(w.ws, "src", "ctx.ts");
    const readme = join(w.ws, "README.md");
    const content = [
      `${readme}:1:TOKEN readme-body`,
      "--",
      `${ctxFile}-1-line1-context-secret`,
      `${ctxFile}:2:TOKEN ctx-secret`,
    ].join("\n");
    const s = await search(
      ctxFor(w, w.A, { workspace: ws }),
      w,
      "Grep",
      { path: w.ws, pattern: "TOKEN", output_mode: "content", "-C": 1 },
      { mode: "content", numFiles: 2, filenames: [], content, numLines: 4 },
    );
    expect(s.denied).toBe(false);
    expect(text(s)).not.toContain("secret");
    expect(text(s)).toContain("readme-body");
  });

  it("count mode (`path:N`) drops counts for denied files", async () => {
    const { w, ws } = mdWorld();
    writeFileSync(join(w.ws, "src", "count-secret.ts"), "TOKEN\nTOKEN\n");
    const content = [`${join(w.ws, "README.md")}:1`, `${join(w.ws, "src", "count-secret.ts")}:2`].join("\n");
    const s = await search(
      ctxFor(w, w.A, { workspace: ws }),
      w,
      "Grep",
      { path: w.ws, pattern: "TOKEN", output_mode: "count" },
      { mode: "count", numFiles: 2, filenames: [], content, numMatches: 3 },
    );
    expect(s.denied).toBe(false);
    expect(text(s)).not.toContain("count-secret");
    expect(text(s)).toContain("README.md");
    expect((s.visible as { numMatches?: number }).numMatches).toBe(1);
  });

  it("content lines relative to the search path, through a junction, never leak", async (t) => {
    const w = makeWorld();
    writeFileSync(join(w.S.dir, "private", "stranger-secret.md"), "TOKEN stranger-body\n");
    writeFileSync(join(w.A.dir, "private", "mine.md"), "TOKEN mine-body\n");
    needLink(t, join(w.S.dir, "private"), join(w.A.dir, "private", "lnk"));
    const base = join(w.A.dir, "private");
    const content = walk(base)
      .filter((f) => f.endsWith(".md"))
      .map((f) => `${relative(base, f)}:1:TOKEN ${f.includes("stranger") ? "stranger-body" : "mine-body"}`)
      .join("\n");
    const s = await search(
      ctxFor(w, w.A),
      w,
      "Grep",
      { path: "private", pattern: "TOKEN", output_mode: "content" },
      { mode: "content", numFiles: 2, filenames: [], content, numLines: 2 },
    );
    expect(s.denied).toBe(false);
    expect(text(s)).not.toContain("stranger-body");
    expect(text(s)).toContain("mine-body");
  });

  it("a long output (5000 lines, dash-heavy text) is filtered without leaks within the hook timeout", async () => {
    const { w, ws } = mdWorld();
    const ok = join(w.ws, "README.md");
    const bad = join(w.ws, "src", "a.ts");
    const dashes = "-:".repeat(150);
    const lines: string[] = [];
    for (let i = 1; i <= 2500; i++) {
      lines.push(`${ok}:${i}:TOKEN ok ${dashes}`);
      lines.push(`${bad}:${i}:TOKEN long-secret ${dashes}`);
    }
    const t0 = Date.now();
    const s = await search(
      ctxFor(w, w.A, { workspace: ws }),
      w,
      "Grep",
      { path: w.ws, pattern: "TOKEN", output_mode: "content" },
      { mode: "content", numFiles: 2, filenames: [], content: lines.join("\n"), numLines: lines.length },
    );
    const ms = Date.now() - t0;
    console.warn(`T20 long output filtered in ${ms} ms`);
    expect(s.denied).toBe(false);
    expect(text(s)).not.toContain("long-secret");
    expect((s.visible as { numLines?: number }).numLines).toBe(2500);
    expect(ms).toBeLessThan(30_000); // SDK default hook timeout is 60 s
  }, 120_000);

  it("Glob with 3000 hits (half denied) is filtered without leaks", async () => {
    const { w, ws } = mdWorld();
    mkdirSync(join(w.ws, "many"), { recursive: true });
    const files: string[] = [];
    for (let i = 0; i < 1500; i++) {
      const a = join(w.ws, "many", `f${i}.md`);
      const b = join(w.ws, "many", `g${i}-many-secret.ts`);
      writeFileSync(a, "x\n");
      writeFileSync(b, "x\n");
      files.push(a, b);
    }
    const s = await search(
      ctxFor(w, w.A, { workspace: ws }),
      w,
      "Glob",
      { path: w.ws, pattern: "many/*" },
      globResponse(files),
    );
    expect(s.denied).toBe(false);
    expect(text(s)).not.toContain("many-secret");
    expect(names(s).length).toBe(1500);
  }, 120_000);
});

describe("T20 adversarial: failures withhold", () => {
  it("a tool_response that throws while being read is withheld, not passed through", async () => {
    const { w, ws } = mdWorld();
    const evil = {
      mode: "files_with_matches",
      numFiles: 1,
      filenames: [join(w.ws, "src", "a.ts")],
      get content(): string {
        throw new Error("boom");
      },
    };
    const s = await search(ctxFor(w, w.A, { workspace: ws }), w, "Grep", { path: w.ws, pattern: "x" }, evil);
    expect(s.denied).toBe(false);
    expect(s.replaced).toBe(true);
    expect(text(s)).not.toContain("a.ts");
  });

  it("a throwing journal does not let the unfiltered output through", async () => {
    const { w, ws } = mdWorld();
    const s = await search(
      ctxFor(w, w.A, {
        workspace: ws,
        journal: (e) => {
          if (e.reason?.includes("removed")) throw new Error("journal down");
        },
      }),
      w,
      "Glob",
      { path: w.ws, pattern: "**/*" },
      globResponse(walk(w.ws)),
    );
    expect(s.replaced).toBe(true);
    expect(text(s)).not.toContain("a.ts");
  });

  it("both guard matchers fail closed (onFailure: block) and PostToolUse covers Glob and Grep", () => {
    const w = makeWorld();
    const g = createGuard(ctxFor(w, w.A)) as unknown as {
      hooks: Record<string, { matcher?: string; onFailure?: string }[]>;
    };
    for (const ev of ["PreToolUse", "PostToolUse"]) {
      const ms = g.hooks[ev] ?? [];
      expect(ms.length).toBeGreaterThan(0);
      for (const m of ms) expect(m.onFailure).toBe("block");
    }
    for (const tool of ["Glob", "Grep"]) {
      const hit = (g.hooks.PostToolUse ?? []).some(
        (m) => m.matcher === undefined || new RegExp(`^(?:${m.matcher})$`).test(tool),
      );
      expect(hit).toBe(true);
    }
  });
});
