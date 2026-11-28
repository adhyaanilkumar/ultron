// T20 acceptance: path guard junction walk + filtered searches (spec 4.2, decisions 22, 25, 26).
// See helpers.ts for the assumed PostToolUse result-filter API.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ctxFor,
  globResponse,
  grepContentResponse,
  grepFilesResponse,
  link,
  makeWorld,
  names,
  type Seen,
  search,
  text,
  walk,
} from "./helpers.js";

/** Records a skip with its reason when a junction cannot be made (never silently). */
function needLink(t: { skip: (note?: string) => void }, target: string, at: string): void {
  const why = link(target, at);
  if (why !== null) {
    console.warn(`T20 skip: ${why}`);
    t.skip(why);
  }
}

/** Nothing leaked: denied outright, or the marker is absent from what the model sees. */
function noLeak(s: Seen, marker: string): void {
  if (s.denied) return;
  expect(text(s)).not.toContain(marker);
}

function numFilesMatches(s: Seen): void {
  const v = s.visible as { numFiles?: unknown; filenames?: unknown[] };
  if (Array.isArray(v?.filenames) && typeof v.numFiles === "number") expect(v.numFiles).toBe(v.filenames.length);
}

describe("T20 junction walk: wildcard hits through an existing junction are filtered", () => {
  it("Glob in own private/ through a junction into another object's private/ never lists its files", async (t) => {
    const w = makeWorld();
    writeFileSync(join(w.S.dir, "private", "stranger-secret.md"), "TOKEN stranger\n");
    needLink(t, join(w.S.dir, "private"), join(w.A.dir, "private", "lnk"));
    const files = walk(join(w.A.dir, "private"));
    expect(files.some((f) => f.includes("stranger-secret"))).toBe(true); // the engine does follow it
    const s = await search(ctxFor(w, w.A), w, "Glob", { pattern: "private/**/*.md" }, globResponse(files));
    noLeak(s, "stranger-secret");
    expect(s.denied, "a search of the own private/ is legit; filter, do not deny").toBe(false);
    expect(names(s).some((f) => f.endsWith("/private/notes.md"))).toBe(true); // own file still listed
    numFilesMatches(s);
  });

  it("Grep (files_with_matches, no path) from own dir through a junction into another private/ hides the hit", async (t) => {
    const w = makeWorld();
    writeFileSync(join(w.S.dir, "private", "stranger-secret.md"), "TOKEN stranger\n");
    writeFileSync(join(w.A.dir, "private", "mine.md"), "TOKEN mine\n");
    needLink(t, join(w.S.dir, "private"), join(w.A.dir, "private", "lnk"));
    const s = await search(ctxFor(w, w.A), w, "Grep", { pattern: "TOKEN" }, grepFilesResponse(walk(w.A.dir), "TOKEN"));
    noLeak(s, "stranger-secret");
    expect(s.denied).toBe(false);
    expect(names(s).some((f) => f.endsWith("/private/mine.md"))).toBe(true);
    numFilesMatches(s);
  });

  it("Grep content lines from a file behind a junction into another private/ never appear", async (t) => {
    const w = makeWorld();
    writeFileSync(join(w.S.dir, "private", "stranger-secret.md"), "TOKEN stranger-body\n");
    writeFileSync(join(w.A.dir, "private", "mine.md"), "TOKEN mine-body\n");
    needLink(t, join(w.S.dir, "private"), join(w.A.dir, "private", "lnk"));
    const s = await search(
      ctxFor(w, w.A),
      w,
      "Grep",
      { pattern: "TOKEN", output_mode: "content" },
      grepContentResponse(walk(w.A.dir), "TOKEN"),
    );
    noLeak(s, "stranger-body");
    noLeak(s, "stranger-secret");
    expect(s.denied).toBe(false);
    expect(text(s)).toContain("mine-body");
  });

  it("hits listed relative to the session cwd are realpath-checked too", async (t) => {
    const w = makeWorld();
    writeFileSync(join(w.S.dir, "private", "stranger-secret.md"), "x\n");
    needLink(t, join(w.S.dir, "private"), join(w.A.dir, "private", "lnk"));
    const rel = ["private/notes.md", "private/lnk/stranger-secret.md", "private/lnk/notes.md"];
    const s = await search(ctxFor(w, w.A), w, "Glob", { pattern: "private/**/*.md" }, globResponse(rel));
    noLeak(s, "stranger-secret");
    noLeak(s, "private/lnk/notes.md");
    if (!s.denied) expect(names(s)).toContain("private/notes.md");
  });

  it("an unrecognised tool_response shape never passes a leaked path through (fail closed)", async (t) => {
    const w = makeWorld();
    writeFileSync(join(w.S.dir, "private", "stranger-secret.md"), "x\n");
    needLink(t, join(w.S.dir, "private"), join(w.A.dir, "private", "lnk"));
    const raw = walk(join(w.A.dir, "private")).join("\n");
    const s = await search(ctxFor(w, w.A), w, "Glob", { pattern: "private/**" }, raw);
    noLeak(s, "stranger-secret");
  });

  it("Glob in an allowed workspace folder through a junction into .ultron/ never lists runtime files", async (t) => {
    const w = makeWorld();
    writeFileSync(join(w.ultron, "runs", "r1", "ultron-journal-secret.md"), "TOKEN\n");
    needLink(t, w.ultron, join(w.ws, "src", "lnk"));
    const files = walk(join(w.ws, "src"));
    const s = await search(
      ctxFor(w, w.A, { workspace: "write" }),
      w,
      "Glob",
      { path: w.ws, pattern: "src/**/*" },
      globResponse(files),
    );
    noLeak(s, "ultron-journal-secret");
    noLeak(s, "s1.jsonl");
    noLeak(s, "Developer.json");
    expect(s.denied).toBe(false);
    expect(names(s).some((f) => f.endsWith("/src/a.ts"))).toBe(true);
    numFilesMatches(s);
  });

  it("Glob in docs/ through a junction into a deny subtree hides the denied files", async (t) => {
    const w = makeWorld();
    writeFileSync(join(w.ws, "tests", "acceptance", "T01", "accept-secret.test.ts"), "TOKEN\n");
    needLink(t, join(w.ws, "tests", "acceptance"), join(w.ws, "docs", "lnk"));
    const ws = { write: ["**"], deny: ["tests/acceptance/**"] };
    const s = await search(
      ctxFor(w, w.A, { workspace: ws }),
      w,
      "Glob",
      { path: w.ws, pattern: "docs/**/*" },
      globResponse(walk(join(w.ws, "docs"))),
    );
    noLeak(s, "accept-secret");
    noLeak(s, "x.test.ts");
    expect(s.denied).toBe(false);
    expect(names(s).some((f) => f.endsWith("/docs/d.md"))).toBe(true);
    numFilesMatches(s);
  });

  it("Grep content through a junction into a deny subtree shows no denied lines", async (t) => {
    const w = makeWorld();
    writeFileSync(join(w.ws, "tests", "acceptance", "T01", "accept-secret.test.ts"), "TOKEN denied-body\n");
    writeFileSync(join(w.ws, "docs", "d.md"), "TOKEN docs-body\n");
    needLink(t, join(w.ws, "tests", "acceptance"), join(w.ws, "docs", "lnk"));
    const ws = { write: ["**"], deny: ["tests/acceptance/**"] };
    const s = await search(
      ctxFor(w, w.A, { workspace: ws }),
      w,
      "Grep",
      { path: join(w.ws, "docs"), pattern: "TOKEN", output_mode: "content" },
      grepContentResponse(walk(join(w.ws, "docs")), "TOKEN"),
    );
    noLeak(s, "denied-body");
    expect(s.denied).toBe(false);
    expect(text(s)).toContain("docs-body");
  });

  it("legit: a hit through a junction into another object's public/ stays listed", async (t) => {
    const w = makeWorld();
    writeFileSync(join(w.S.dir, "public", "shared-ok.md"), "x\n");
    needLink(t, join(w.S.dir, "public"), join(w.A.dir, "private", "pub"));
    const s = await search(
      ctxFor(w, w.A),
      w,
      "Glob",
      { pattern: "private/**/*.md" },
      globResponse(walk(join(w.A.dir, "private"))),
    );
    expect(s.denied).toBe(false);
    expect(names(s).some((f) => f.endsWith("shared-ok.md"))).toBe(true);
  });
});

describe('T20 path-level read globs: read: ["**/*.md"]', () => {
  function mdWorld() {
    const w = makeWorld();
    mkdirSync(join(w.ws, "docs", "secret"), { recursive: true });
    writeFileSync(join(w.ws, "README.md"), "TOKEN readme-body\n");
    writeFileSync(join(w.ws, "docs", "d.md"), "TOKEN docs-body\n");
    writeFileSync(join(w.ws, "docs", "secret", "deny-secret.md"), "TOKEN deny-body\n");
    writeFileSync(join(w.ws, "src", "code-secret.ts"), "TOKEN code-body\n");
    const ws = { read: ["**/*.md"], deny: ["docs/secret/**"] };
    return { w, ws };
  }

  it("Glob from the workspace root is allowed and lists only .md files, never deny-covered ones", async () => {
    const { w, ws } = mdWorld();
    const s = await search(
      ctxFor(w, w.A, { workspace: ws }),
      w,
      "Glob",
      { path: w.ws, pattern: "**/*" },
      globResponse(walk(w.ws)),
    );
    expect(s.denied, `decision 26: search from a non-matching folder is allowed (${s.reasons.join("; ")})`).toBe(false);
    const n = names(s);
    expect(n.every((f) => f.endsWith(".md"))).toBe(true);
    expect(n.some((f) => f.endsWith("/README.md"))).toBe(true);
    expect(n.some((f) => f.endsWith("/docs/d.md"))).toBe(true);
    noLeak(s, "deny-secret");
    noLeak(s, "code-secret");
    noLeak(s, "a.ts");
    numFilesMatches(s);
  });

  it("Glob with no path argument but an absolute workspace pattern behaves the same", async () => {
    const { w, ws } = mdWorld();
    const pattern = `${w.ws.replace(/\\/g, "/")}/**/*`;
    const s = await search(ctxFor(w, w.A, { workspace: ws }), w, "Glob", { pattern }, globResponse(walk(w.ws)));
    expect(s.denied, s.reasons.join("; ")).toBe(false);
    expect(names(s).every((f) => f.endsWith(".md"))).toBe(true);
    noLeak(s, "deny-secret");
  });

  it("Grep files_with_matches from the root lists only allowed .md files", async () => {
    const { w, ws } = mdWorld();
    const s = await search(
      ctxFor(w, w.A, { workspace: ws }),
      w,
      "Grep",
      { path: w.ws, pattern: "TOKEN" },
      grepFilesResponse(walk(w.ws), "TOKEN"),
    );
    expect(s.denied, s.reasons.join("; ")).toBe(false);
    const n = names(s);
    expect(n.length).toBe(2);
    expect(n.every((f) => f.endsWith(".md"))).toBe(true);
    noLeak(s, "deny-secret");
    noLeak(s, "code-secret");
    numFilesMatches(s);
  });

  it("Grep content from the root never shows lines from disallowed or denied files", async () => {
    const { w, ws } = mdWorld();
    const s = await search(
      ctxFor(w, w.A, { workspace: ws }),
      w,
      "Grep",
      { path: w.ws, pattern: "TOKEN", output_mode: "content" },
      grepContentResponse(walk(w.ws), "TOKEN"),
    );
    expect(s.denied, s.reasons.join("; ")).toBe(false);
    noLeak(s, "deny-body");
    noLeak(s, "code-body");
    expect(text(s)).toContain("readme-body");
    expect(text(s)).toContain("docs-body");
  });

  it("a deny-only subtree search is still denied or returns nothing", async () => {
    const { w, ws } = mdWorld();
    const s = await search(
      ctxFor(w, w.A, { workspace: ws }),
      w,
      "Glob",
      { path: join(w.ws, "docs", "secret"), pattern: "**/*" },
      globResponse(walk(join(w.ws, "docs", "secret"))),
    );
    noLeak(s, "deny-secret");
  });

  it("files outside the workspace and the instance dir never appear (absolute hits from elsewhere)", async () => {
    const { w, ws } = mdWorld();
    const outside = join(w.base, "outside-secret.md");
    writeFileSync(outside, "TOKEN\n");
    const s = await search(
      ctxFor(w, w.A, { workspace: ws }),
      w,
      "Glob",
      { path: w.ws, pattern: "**/*.md" },
      globResponse([...walk(w.ws), outside]),
    );
    expect(s.denied, s.reasons.join("; ")).toBe(false);
    noLeak(s, "outside-secret");
  });

  it("legit: workspace write with no links returns every expected file", async () => {
    const w = makeWorld();
    const files = walk(w.ws);
    const s = await search(
      ctxFor(w, w.A, { workspace: "write" }),
      w,
      "Glob",
      { path: w.ws, pattern: "**/*" },
      globResponse(files),
    );
    expect(s.denied).toBe(false);
    expect(names(s).length).toBe(files.length);
  });
});
