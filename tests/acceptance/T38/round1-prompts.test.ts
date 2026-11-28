// T38 round 1 verify: what the real agents are told. Found with live calls (2 sessions, haiku, 2026-11-28, the
// demo's own Planner and Tester classes): the Tester was told `Read ult://Planner/<id>/public/spec.md`; its Read of
// that text was denied ("alternate data streams (':') are not allowed"), a Glob for it was denied, and it returned
// `files: []` with no test written, so a live demo would fail 3 rounds on "node --test ran no tests". The Planner
// needed a repair round after 3 denied Writes (spec.md outside public/, frontmatter not a mapping, a `title` key),
// which puts `deny` lines in run.log (criterion 2 wants none unexpected).
// Pinned here offline, in-process, with a recording driver over the FakeDriver: every agent that must read the
// spec (Tester, Developer) gets, in its prompt or system prompt, a path that resolves from its own cwd (or is
// absolute) to the spec file the Planner wrote; the Planner is told the real place of its spec file the same way.
// Written by the tester; developers never edit tests/acceptance/T38/.
import { existsSync, readdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../../src/cli/main.js";
import { FakeDriver, type SessionRequest } from "../../../src/session/index.js";
import { sink } from "../T16/helpers.js";
import { APPROVE, type Copy, classOf, fixturesOf, isInside, makeCopy, PROGRAM, requestOf } from "./helpers.js";

let copies: Copy[] = [];
afterEach(() => {
  for (const c of copies) c.cleanup();
  copies = [];
});

async function recordedRun(): Promise<{ c: Copy; seen: SessionRequest[]; code: number; out: string }> {
  const c = makeCopy();
  copies.push(c);
  const fake = new FakeDriver({ fixtures: fixturesOf("pass", c.demo) });
  const seen: SessionRequest[] = [];
  const driver = {
    run(req: SessionRequest) {
      seen.push(req);
      return fake.run(req);
    },
  };
  const out = sink();
  const err = sink();
  const stdin = new PassThrough();
  stdin.end(APPROVE);
  const argv = ["run", PROGRAM, "--arg", `request=${requestOf("pass", c.demo)}`, "--driver", "sdk", "--allow-api-key"];
  const code = await main(argv, { stdout: out, stderr: err, stdin, cwd: c.demo, env: {} }, { sdkDriver: () => driver });
  return { c, seen, code, out: `${out.text()}\n${err.text()}` };
}

function specFile(c: Copy): string {
  const dir = join(c.demo, ".agents", "Planner");
  for (const id of existsSync(dir) ? readdirSync(dir) : []) {
    const f = join(dir, id, "public", "spec.md");
    if (existsSync(f)) return f;
  }
  throw new Error("no Planner spec.md");
}

/** Every path-like token in the text the agent is given (prompt and system prompt). */
function tokens(req: SessionRequest): string[] {
  const sys = req.options.systemPrompt;
  const text = `${req.prompt}\n${typeof sys === "string" ? sys : JSON.stringify(sys ?? "")}`;
  return [...text.matchAll(/[^\s"'`()<>,;]+/g)].map((m) => (m[0] as string).replace(/[.:]+$/, ""));
}

/** True when a token, from the session's cwd (or absolute), names `file`; ult:// refs do not count. */
function namesFile(req: SessionRequest, file: string): boolean {
  const cwd = typeof req.options.cwd === "string" ? req.options.cwd : "";
  return tokens(req).some((t) => {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return false;
    const abs = isAbsolute(t) ? resolve(t) : resolve(cwd, t);
    return isInside(abs, file) && isInside(file, abs);
  });
}

describe("T38 round 1: the agents are told where the spec is (live finding)", () => {
  it("[indirection] Tester and Developer get a readable path of the spec file, not only its ult:// ref", async () => {
    const { c, seen, code, out } = await recordedRun();
    expect(code, out).toBe(0);
    const spec = specFile(c);
    for (const cls of ["Tester", "Developer"]) {
      const reqs = seen.filter((r) => classOf(r.key) === cls);
      expect(reqs.length, cls).toBeGreaterThan(0);
      for (const r of reqs) {
        expect(namesFile(r, spec), `${r.key} prompt:\n${r.prompt}\n(spec file: ${spec}, cwd: ${r.options.cwd})`).toBe(
          true,
        );
      }
    }
  }, 120_000);

  it("[consumer] the Planner is told the real place of its spec file (from its cwd)", async () => {
    const { c, seen, code, out } = await recordedRun();
    expect(code, out).toBe(0);
    const spec = specFile(c);
    const reqs = seen.filter((r) => classOf(r.key) === "Planner");
    expect(reqs.length).toBeGreaterThan(0);
    for (const r of reqs) expect(namesFile(r, spec), `${r.key} prompt:\n${r.prompt}`).toBe(true);
  }, 120_000);
});
