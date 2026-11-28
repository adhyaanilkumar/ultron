// T22 acceptance: one search rule for read and write grants (spec 4.2, decisions 22, 25, 26, 28).
// Decision 28: any read or write grant allows a Glob/Grep search from a folder that contains denied or
// ungranted paths; results are always filtered (T20's PostToolUse filter) to allowed, non-denied files.
// Climb, absolute-path and brace checks still deny. Uses T20's simulated search engine (see T20/helpers.ts).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  asObj,
  ctxFor,
  globResponse,
  grepContentResponse,
  grepFilesResponse,
  makeWorld,
  names,
  type Seen,
  search,
  text,
  type World,
  walk,
} from "../T20/helpers.js";

const DEV = { write: ["**"], deny: ["tests/acceptance/**"] };

/** Grep count-mode output (`path:N` lines), as ripgrep prints it. */
function grepCountResponse(files: string[], needle: string): Record<string, unknown> {
  const lines: string[] = [];
  let total = 0;
  for (const f of files) {
    const n = readFileSync(f, "utf8").split(needle).length - 1;
    if (n > 0) {
      lines.push(`${f}:${n}`);
      total += n;
    }
  }
  return { mode: "count", numFiles: lines.length, filenames: [], content: lines.join("\n"), numMatches: total };
}

/** A workspace with TOKEN in allowed files and in the denied tests/acceptance/ subtree. */
function devWorld(): World {
  const w = makeWorld();
  mkdirSync(join(w.ws, "tests", "acceptance", "T02"), { recursive: true });
  writeFileSync(join(w.ws, "src", "a.ts"), "// TOKEN src-body\n");
  writeFileSync(join(w.ws, "tests", "unit", "u.test.ts"), "// TOKEN unit-body\n");
  writeFileSync(join(w.ws, "tests", "acceptance", "T01", "accept-secret.test.ts"), "// TOKEN accept-body\n");
  writeFileSync(join(w.ws, "tests", "acceptance", "T02", "accept-secret2.test.ts"), "// TOKEN accept-body2\n");
  return w;
}

/** Allowed (not denied) and nothing from tests/acceptance/ is visible. */
function allowedNoAcceptance(s: Seen): void {
  expect(s.denied, `decision 28: search must be allowed and filtered (${s.reasons.join("; ")})`).toBe(false);
  const t = text(s).replace(/\\\\/g, "/");
  expect(t).not.toContain("accept-secret");
  expect(t).not.toContain("accept-body");
  expect(t).not.toContain("x.test.ts");
  expect(t).not.toMatch(/tests\/acceptance/i);
}

function numFilesMatches(s: Seen): void {
  const v = s.visible as { numFiles?: unknown; filenames?: unknown[] };
  if (Array.isArray(v?.filenames) && v.filenames.length > 0 && typeof v.numFiles === "number")
    expect(v.numFiles).toBe(v.filenames.length);
}

describe('T22 write: ["**"], deny: ["tests/acceptance/**"]: search from the workspace root', () => {
  it("Glob **/* from the root is allowed and never lists tests/acceptance/", async () => {
    const w = devWorld();
    const s = await search(
      ctxFor(w, w.A, { workspace: DEV }),
      w,
      "Glob",
      { path: w.ws, pattern: "**/*" },
      globResponse(walk(w.ws)),
    );
    allowedNoAcceptance(s);
    const n = names(s);
    expect(n.some((f) => f.endsWith("/src/a.ts"))).toBe(true);
    expect(n.some((f) => f.endsWith("/tests/unit/u.test.ts"))).toBe(true);
    expect(n.some((f) => f.endsWith("/README.md"))).toBe(true);
    numFilesMatches(s);
  });

  it("Glob with an absolute root pattern (no path) is allowed and filtered the same way", async () => {
    const w = devWorld();
    const pattern = `${w.ws.replace(/\\/g, "/")}/**/*.ts`;
    const s = await search(ctxFor(w, w.A, { workspace: DEV }), w, "Glob", { pattern }, globResponse(walk(w.ws)));
    allowedNoAcceptance(s);
    expect(names(s).some((f) => f.endsWith("/src/a.ts"))).toBe(true);
  });

  it("Grep files_with_matches from the root lists allowed hits only", async () => {
    const w = devWorld();
    const s = await search(
      ctxFor(w, w.A, { workspace: DEV }),
      w,
      "Grep",
      { path: w.ws, pattern: "TOKEN" },
      grepFilesResponse(walk(w.ws), "TOKEN"),
    );
    allowedNoAcceptance(s);
    const n = names(s);
    expect(n.length).toBe(2);
    expect(n.some((f) => f.endsWith("/src/a.ts"))).toBe(true);
    expect(n.some((f) => f.endsWith("/tests/unit/u.test.ts"))).toBe(true);
    numFilesMatches(s);
  });

  it("Grep content from the root never shows lines from tests/acceptance/", async () => {
    const w = devWorld();
    const s = await search(
      ctxFor(w, w.A, { workspace: DEV }),
      w,
      "Grep",
      { path: w.ws, pattern: "TOKEN", output_mode: "content" },
      grepContentResponse(walk(w.ws), "TOKEN"),
    );
    allowedNoAcceptance(s);
    expect(text(s)).toContain("src-body");
    expect(text(s)).toContain("unit-body");
  });

  it("Grep count from the root drops tests/acceptance/ counts and totals", async () => {
    const w = devWorld();
    const s = await search(
      ctxFor(w, w.A, { workspace: DEV }),
      w,
      "Grep",
      { path: w.ws, pattern: "TOKEN", output_mode: "count" },
      grepCountResponse(walk(w.ws), "TOKEN"),
    );
    allowedNoAcceptance(s);
    expect(text(s)).toContain("a.ts");
    expect((s.visible as { numMatches?: number }).numMatches).toBe(2);
  });

  it("Glob tests/**/*.ts from the root (static prefix is an ancestor of the deny dir) is allowed and filtered", async () => {
    const w = devWorld();
    const s = await search(
      ctxFor(w, w.A, { workspace: DEV }),
      w,
      "Glob",
      { path: w.ws, pattern: "tests/**/*.ts" },
      globResponse(walk(join(w.ws, "tests"))),
    );
    allowedNoAcceptance(s);
    expect(names(s).some((f) => f.endsWith("/tests/unit/u.test.ts"))).toBe(true);
  });
});

describe("T22 a granted folder with a deny subtree below it", () => {
  it("Grep (files, content, count) on tests/ is allowed and hides tests/acceptance/", async () => {
    const w = devWorld();
    const root = join(w.ws, "tests");
    const ctx = ctxFor(w, w.A, { workspace: DEV });
    const files = walk(root);
    const f = await search(ctx, w, "Grep", { path: root, pattern: "TOKEN" }, grepFilesResponse(files, "TOKEN"));
    allowedNoAcceptance(f);
    expect(names(f).some((x) => x.endsWith("/tests/unit/u.test.ts"))).toBe(true);
    const c = await search(
      ctx,
      w,
      "Grep",
      { path: root, pattern: "TOKEN", output_mode: "content" },
      grepContentResponse(files, "TOKEN"),
    );
    allowedNoAcceptance(c);
    expect(text(c)).toContain("unit-body");
    const n = await search(
      ctx,
      w,
      "Grep",
      { path: root, pattern: "TOKEN", output_mode: "count" },
      grepCountResponse(files, "TOKEN"),
    );
    allowedNoAcceptance(n);
    expect((n.visible as { numMatches?: number }).numMatches).toBe(1);
  });

  it("Glob on tests/ is allowed and hides tests/acceptance/", async () => {
    const w = devWorld();
    const root = join(w.ws, "tests");
    const s = await search(
      ctxFor(w, w.A, { workspace: DEV }),
      w,
      "Glob",
      { path: root, pattern: "**/*" },
      globResponse(walk(root)),
    );
    allowedNoAcceptance(s);
    expect(names(s).some((x) => x.endsWith("/tests/unit/u.test.ts"))).toBe(true);
  });

  it("a plain write: [src/**] grant (read defaults to **) also searches the root with filtering", async () => {
    const w = devWorld();
    const s = await search(
      ctxFor(w, w.A, { workspace: { write: ["src/**"], deny: ["tests/acceptance/**"] } }),
      w,
      "Grep",
      { path: w.ws, pattern: "TOKEN" },
      grepFilesResponse(walk(w.ws), "TOKEN"),
    );
    allowedNoAcceptance(s);
    expect(names(s).some((f) => f.endsWith("/src/a.ts"))).toBe(true);
  });

  it("consistency: write grant + deny is never stricter than a read grant + the same deny", async () => {
    const w = devWorld();
    const input = { path: w.ws, pattern: "TOKEN" };
    const resp = grepFilesResponse(walk(w.ws), "TOKEN");
    const wr = await search(ctxFor(w, w.A, { workspace: DEV }), w, "Grep", input, resp);
    const rd = await search(
      ctxFor(w, w.A, { workspace: { read: ["**"], deny: ["tests/acceptance/**"] } }),
      w,
      "Grep",
      input,
      resp,
    );
    expect(rd.denied, rd.reasons.join("; ")).toBe(false);
    expect(wr.denied, wr.reasons.join("; ")).toBe(false);
    expect(names(wr).sort()).toEqual(names(rd).sort());
  });
});

describe("T22 a granted folder that contains another object's private dir (workspace root = project root)", () => {
  function selfHostWorld(): World {
    const w = devWorld();
    mkdirSync(join(w.root, "src"), { recursive: true });
    mkdirSync(join(w.root, "tests", "acceptance", "T01"), { recursive: true });
    writeFileSync(join(w.root, "src", "app.ts"), "// TOKEN app-body\n");
    writeFileSync(join(w.root, "tests", "acceptance", "T01", "root-accept-secret.test.ts"), "// TOKEN accept-body\n");
    writeFileSync(join(w.B.dir, "private", "reviewer-secret.md"), "TOKEN reviewer-private-body\n");
    writeFileSync(join(w.S.dir, "private", "stranger-secret.md"), "TOKEN stranger-private-body\n");
    writeFileSync(join(w.ultron, "runs", "r1", "ultron-journal-secret.md"), "TOKEN journal-body\n");
    return w;
  }

  function noForeign(s: Seen): void {
    const t = text(s).replace(/\\\\/g, "/");
    for (const m of [
      "reviewer-secret",
      "reviewer-private-body",
      "stranger-secret",
      "stranger-private-body",
      "ultron-journal-secret",
      "journal-body",
      "s1.jsonl",
      "Developer.json",
      "Reviewer/b1/object.json",
      "Stranger/s1/object.json",
    ]) {
      expect(t, `leaked ${m}`).not.toContain(m);
    }
    for (const o of ["Reviewer/b1/private", "Stranger/s1/private", "Worker/w1/private", "/.ultron/"]) {
      expect(t, `leaked ${o}`).not.toContain(o);
    }
  }

  it("Glob from the project root is allowed and never lists other objects' private/ or .ultron/", async () => {
    const w = selfHostWorld();
    const s = await search(
      ctxFor(w, w.A, { workspace: DEV, workspaceRoot: w.root }),
      w,
      "Glob",
      { path: w.root, pattern: "**/*" },
      globResponse(walk(w.root)),
    );
    allowedNoAcceptance(s);
    noForeign(s);
    const n = names(s);
    expect(n.some((f) => f.endsWith("/src/app.ts"))).toBe(true);
    expect(n.some((f) => f.endsWith("/Reviewer/b1/public/notes.md"))).toBe(true); // public/ is readable
    numFilesMatches(s);
  });

  it("Grep content from the project root never shows other objects' private/ or .ultron/ lines", async () => {
    const w = selfHostWorld();
    const s = await search(
      ctxFor(w, w.A, { workspace: DEV, workspaceRoot: w.root }),
      w,
      "Grep",
      { path: w.root, pattern: "TOKEN", output_mode: "content" },
      grepContentResponse(walk(w.root), "TOKEN"),
    );
    allowedNoAcceptance(s);
    noForeign(s);
    expect(text(s)).toContain("app-body");
  });

  it("without a workspace grant the project root stays denied (ancestor of forbidden dirs)", async () => {
    const w = selfHostWorld();
    expect((await asObj(w, w.A, "Grep", { pattern: "x", path: w.root })).denied).toBe(true);
  });
});

describe("T22 checks that still deny", () => {
  const dev = { workspace: DEV };

  it("brace alternation that climbs from an allowed dir into tests/acceptance/ is denied", async () => {
    const w = devWorld();
    const r = await asObj(w, w.A, "Glob", { pattern: "{..,x}/tests/acceptance/**/*.ts", path: join(w.ws, "src") }, dev);
    expect(r.denied).toBe(true);
  });

  it("wildcard climbs (`**/..`, classes) from the root are denied", async () => {
    const w = devWorld();
    expect((await asObj(w, w.A, "Glob", { pattern: "**/../../**/*", path: w.ws }, dev)).denied).toBe(true);
    expect((await asObj(w, w.A, "Glob", { pattern: "[.][.]/**/*", path: w.ws }, dev)).denied).toBe(true);
  });

  it("absolute patterns into the deny subtree or .ultron/ are denied", async () => {
    const w = devWorld();
    const fwd = (p: string) => p.split("\\").join("/");
    expect(
      (await asObj(w, w.A, "Glob", { pattern: fwd(join(w.ws, "tests", "acceptance", "**", "*.ts")) }, dev)).denied,
    ).toBe(true);
    expect((await asObj(w, w.A, "Glob", { pattern: fwd(join(w.ultron, "**", "*")) }, dev)).denied).toBe(true);
  });

  it("a brace holding an absolute path into the deny subtree is denied", async () => {
    const w = devWorld();
    const acc = join(w.ws, "tests", "acceptance").split("\\").join("/");
    expect((await asObj(w, w.A, "Glob", { pattern: `{${acc},src}/**/*.ts`, path: w.ws }, dev)).denied).toBe(true);
  });

  it("a search rooted in the denied subtree itself, or at a denied file, is denied", async () => {
    const w = devWorld();
    expect((await asObj(w, w.A, "Grep", { pattern: "x", path: join(w.ws, "tests", "acceptance") }, dev)).denied).toBe(
      true,
    );
    const f = join(w.ws, "tests", "acceptance", "T01", "x.test.ts");
    expect((await asObj(w, w.A, "Grep", { pattern: "t", path: f }, dev)).denied).toBe(true);
  });
});

describe("T22 output that cannot be filtered is withheld", () => {
  it("a raw-string Glob response from the root never passes accepted-test paths through", async () => {
    const w = devWorld();
    const raw = walk(w.ws).join("\n");
    const s = await search(ctxFor(w, w.A, { workspace: DEV }), w, "Glob", { path: w.ws, pattern: "**/*" }, raw);
    allowedNoAcceptance(s);
    expect(s.replaced).toBe(true);
  });

  it("a Grep response with an unknown field from the root is withheld", async () => {
    const w = devWorld();
    const resp = { ...grepFilesResponse(walk(w.ws), "TOKEN"), extra: walk(w.ws).join("\n") };
    const s = await search(ctxFor(w, w.A, { workspace: DEV }), w, "Grep", { path: w.ws, pattern: "TOKEN" }, resp);
    allowedNoAcceptance(s);
    expect(s.replaced).toBe(true);
    expect(text(s)).not.toContain("a.ts");
  });
});
