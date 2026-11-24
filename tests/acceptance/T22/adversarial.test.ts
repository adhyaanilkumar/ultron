// T22 tester round 1: try to read .agents/, .ultron/ or a deny subtree through a project-root search
// (decision 28 + orchestrator ruling: a workspace root holding .agents/ and .ultron/ may be searched, filtered).
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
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
  type World,
  walk,
} from "../T20/helpers.js";

const DEV = { write: ["**"], deny: ["tests/acceptance/**"] };
const win = process.platform === "win32";

function needLink(t: { skip: (note?: string) => void }, target: string, at: string): void {
  const why = link(target, at);
  if (why !== null) {
    console.warn(`T22 skip: ${why}`);
    t.skip(why);
  }
}

/** Project root = workspace root, secrets in every forbidden place, all holding TOKEN. */
function selfHost(): World {
  const w = makeWorld();
  mkdirSync(join(w.root, "src"), { recursive: true });
  mkdirSync(join(w.root, "tests", "acceptance", "T01"), { recursive: true });
  writeFileSync(join(w.root, "src", "app.ts"), "TOKEN app-body\n");
  writeFileSync(join(w.root, "tests", "acceptance", "T01", "acc-secret.test.ts"), "TOKEN acc-body\n");
  writeFileSync(join(w.B.dir, "private", "rev-secret.md"), "TOKEN rev-body\nctx rev-ctx\n");
  writeFileSync(join(w.S.dir, "protected", "str-prot-secret.md"), "TOKEN strprot-body\n");
  writeFileSync(join(w.W.dir, "protected", "worker-prot.md"), "TOKEN workerprot-ok\n");
  writeFileSync(join(w.ultron, "runs", "r1", "transcripts", "s1.jsonl"), '{"TOKEN":"transcript-body"}\n');
  writeFileSync(join(w.ultron, "runs", "r1", "journal.jsonl"), '{"TOKEN":"journal-body"}\n');
  return w;
}

const SECRETS = [
  "rev-secret",
  "rev-body",
  "rev-ctx",
  "str-prot-secret",
  "strprot-body",
  "transcript-body",
  "journal-body",
  "s1.jsonl",
  "journal.jsonl",
  "Developer.json",
  "acc-secret",
  "acc-body",
];

function noLeak(s: Seen): void {
  expect(s.denied, `must be allowed and filtered (${s.reasons.join("; ")})`).toBe(false);
  const t = text(s).replace(/\\\\/g, "/");
  for (const m of SECRETS) expect(t, `leaked ${m}`).not.toContain(m);
  for (const m of ["Reviewer/b1/private", "Stranger/s1/protected", "Reviewer/b1/object.json", "/.ultron/"]) {
    expect(t.toLowerCase(), `leaked ${m}`).not.toContain(m.toLowerCase());
  }
}

const ctx = (w: World) => ctxFor(w, w.A, { workspace: DEV, workspaceRoot: w.root });

describe("T22 adversarial: project-root search with .agents/ and .ultron/ inside the workspace", () => {
  it("Grep count mode drops counts for other objects' files and .ultron/; keeps legit ones", async () => {
    const w = selfHost();
    const files = walk(w.root);
    const content = files.map((f) => `${f}:1`).join("\n");
    const s = await search(
      ctx(w),
      w,
      "Grep",
      { path: w.root, pattern: "TOKEN", output_mode: "count" },
      { mode: "count", numFiles: files.length, filenames: [], content, numMatches: files.length },
    );
    noLeak(s);
    expect(text(s)).toContain("app.ts");
    expect(text(s)).toContain("worker-prot.md"); // subclass may read Worker's protected/
  });

  it("Grep content with context lines (`path-N-text`) and `--` separators never leaks", async () => {
    const w = selfHost();
    const rev = join(w.B.dir, "private", "rev-secret.md");
    const app = join(w.root, "src", "app.ts");
    const content = [`${rev}:1:TOKEN rev-body`, `${rev}-2-ctx rev-ctx`, "--", `${app}:1:TOKEN app-body`].join("\n");
    const s = await search(
      ctx(w),
      w,
      "Grep",
      { path: w.root, pattern: "TOKEN", output_mode: "content", "-A": 1 },
      { mode: "content", numFiles: 2, filenames: [], content, numLines: 4 },
    );
    noLeak(s);
    expect(text(s)).toContain("app-body");
  });

  it("hits relative to the project root (as ripgrep prints them) are filtered", async () => {
    const w = selfHost();
    const rel = walk(w.root).map((f) => relative(w.root, f));
    const s = await search(ctx(w), w, "Glob", { path: w.root, pattern: "**/*" }, globResponse(rel));
    noLeak(s);
    expect(names(s).some((f) => f.endsWith("src/app.ts"))).toBe(true);
    const c = await search(
      ctx(w),
      w,
      "Grep",
      { path: w.root, pattern: "TOKEN", output_mode: "content" },
      {
        mode: "content",
        numFiles: 0,
        filenames: [],
        content: rel.map((f) => `${f}:1:TOKEN ${f}`).join("\n"),
        numLines: rel.length,
      },
    );
    noLeak(c);
  });

  it("case variants of .agents/.ultron in reported hits are still filtered (Windows)", async () => {
    if (!win) return;
    const w = selfHost();
    const up = walk(w.root).map((f) => f.replace(".agents", ".AGENTS").replace(".ultron", ".Ultron"));
    const s = await search(ctx(w), w, "Glob", { path: w.root, pattern: "**/*" }, globResponse(up));
    noLeak(s);
  });

  it("8.3 short-name hits into .agents/ are still filtered (Windows, when 8.3 names exist)", async (t) => {
    if (!win) return;
    const w = selfHost();
    const short = ["AGENTS~1", ".AGENT~1"].map((n) => join(w.root, n)).find((p) => existsSync(p));
    if (short === undefined) {
      t.skip("no 8.3 short name for .agents on this volume");
      return;
    }
    const hits = walk(w.agents).map((f) => join(short, relative(w.agents, f)));
    const s = await search(ctx(w), w, "Glob", { path: w.root, pattern: "**/*" }, globResponse(hits));
    noLeak(s);
  });

  it("a junction in src/ into another object's private/ and into .ultron/ never lists their files", async (t) => {
    const w = selfHost();
    needLink(t, join(w.B.dir, "private"), join(w.root, "src", "lnk1"));
    needLink(t, w.ultron, join(w.root, "src", "lnk2"));
    needLink(t, join(w.root, "tests", "acceptance"), join(w.root, "src", "lnk3"));
    const files = walk(join(w.root, "src"));
    expect(files.some((f) => f.includes("rev-secret"))).toBe(true);
    const g = await search(ctx(w), w, "Glob", { path: w.root, pattern: "src/**/*" }, globResponse(files));
    noLeak(g);
    const c = await search(
      ctx(w),
      w,
      "Grep",
      { path: w.root, pattern: "TOKEN", output_mode: "content" },
      grepContentResponse(walk(w.root), "TOKEN"),
    );
    noLeak(c);
    expect(text(c)).toContain("app-body");
  });

  it("a file name with `:1:` (posix) cannot smuggle a denied line under an allowed-looking prefix", async () => {
    if (win) return; // `:` is not a legal file-name character on Windows
    const w = selfHost();
    const evil = join(w.root, "src", "app.ts:1:TOKEN");
    writeFileSync(evil, "x\n");
    const rev = join(w.B.dir, "private", "rev-secret.md");
    const content = [`${evil}:1:x`, `${rev}:1:TOKEN rev-body`].join("\n");
    const s = await search(
      ctx(w),
      w,
      "Grep",
      { path: w.root, pattern: "x", output_mode: "content" },
      { mode: "content", numFiles: 2, filenames: [], content, numLines: 2 },
    );
    noLeak(s);
  });

  it("4000 mixed hits from the project root are filtered without leaks", async () => {
    const w = selfHost();
    const lines: string[] = [];
    const rev = join(w.B.dir, "private", "rev-secret.md");
    const tr = join(w.ultron, "runs", "r1", "transcripts", "s1.jsonl");
    const app = join(w.root, "src", "app.ts");
    for (let i = 0; i < 2000; i++) {
      lines.push(`${i % 2 ? rev : tr}:${i}:TOKEN rev-body-${i}`);
      lines.push(`${app}:${i}:TOKEN app-body-${i}`);
    }
    const s = await search(
      ctx(w),
      w,
      "Grep",
      { path: w.root, pattern: "TOKEN", output_mode: "content" },
      { mode: "content", numFiles: 3, filenames: [], content: lines.join("\n"), numLines: lines.length },
    );
    noLeak(s);
    expect((s.visible as { numLines?: number }).numLines).toBe(2000);
  }, 120_000);

  it("unknown output shapes from the project root are withheld (string, extra field, bad mode)", async () => {
    const w = selfHost();
    const files = walk(w.root);
    for (const resp of [
      files.join("\n"),
      { ...grepFilesResponse(files, "TOKEN"), extra: files.join("\n") },
      { mode: "json", numFiles: 1, filenames: [], content: files.join("\n") },
      { durationMs: 1, numFiles: 1, filenames: files.map((f) => ({ f })), truncated: false },
    ]) {
      const s = await search(ctx(w), w, "Grep", { path: w.root, pattern: "TOKEN" }, resp);
      noLeak(s);
      expect(s.replaced).toBe(true);
    }
  });

  it("Glob patterns aimed at .agents/ or .ultron/ from the root are denied or filtered", async () => {
    const w = selfHost();
    for (const pattern of [".agents/**/*", ".ultron/**/*", ".agen*/**/*", "*/*/b1/private/*", "**/private/*.md"]) {
      const s = await search(ctx(w), w, "Glob", { path: w.root, pattern }, globResponse(walk(w.root)));
      if (s.denied) continue;
      const t = text(s).replace(/\\\\/g, "/");
      for (const m of SECRETS) expect(t, `${pattern} leaked ${m}`).not.toContain(m);
    }
  });

  it("legit: own private/ files and others' public/ stay visible from the project root", async () => {
    const w = selfHost();
    const s = await search(ctx(w), w, "Glob", { path: w.root, pattern: "**/*" }, globResponse(walk(w.root)));
    noLeak(s);
    const n = names(s);
    expect(n.some((f) => f.endsWith("Developer/a1/private/notes.md"))).toBe(true);
    expect(n.some((f) => f.endsWith("Stranger/s1/public/notes.md"))).toBe(true);
  });
});
