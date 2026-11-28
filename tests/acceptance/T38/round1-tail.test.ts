// T38 round 1 verify: attacks on the new runtime piece, `exec(..., tail: N)` (decision 65), straight through
// execRequest + spawnExec (the runner the interpreter uses) and through tailText. Written by the tester after
// developer round 1 (78d6b4e); developers never edit tests/acceptance/T38/. Titles carry the attack kind.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { execRequest, spawnExec, TAIL_MAX_CHARS, tailText } from "../../../src/runtime/program-exec.js";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function runDir(): string {
  const d = mkdtempSync(join(tmpdir(), "t38-tail-"));
  dirs.push(d);
  return d;
}

/** `node -e <script>` with tail, through the real runner (no shell). */
async function tailOf(script: string, tail: number, extra: Record<string, unknown> = {}) {
  const dir = runDir();
  const cmd = `node -e "${script}"`;
  const req = execRequest({ cmd, cwd: dir, tail, timeout: "30s", ...extra }, dir);
  return spawnExec(req, dir);
}

/** Code points a prompt must never get raw: C0/C1 controls except LF, bidi, line/para separators, BOM. */
function badCodePoints(s: string): number[] {
  const out: number[] = [];
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    const bad =
      (cp < 0x20 && cp !== 0x0a) ||
      (cp >= 0x7f && cp <= 0x9f) ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2066 && cp <= 0x2069) ||
      cp === 0x2028 ||
      cp === 0x2029 ||
      cp === 0xfeff ||
      cp === 0x200b;
    if (bad) out.push(cp);
  }
  return out;
}

const T = 60_000;

describe("T38 round 1: exec tail through the real runner", () => {
  it(
    "[repeated] huge output (200 000 lines): tail stays <= TAIL_MAX_CHARS and ends with the last line",
    async () => {
      const r = await tailOf("for(let i=0;i<200000;i++)console.log('line '+i)", 200);
      expect(r.exitCode).toBe(0);
      expect(r.tail?.length).toBeLessThanOrEqual(TAIL_MAX_CHARS);
      expect(r.tail?.endsWith("line 199999")).toBe(true);
    },
    T,
  );

  it(
    "[nested] control, ESC, NUL, bidi, U+2028 and BOM in the output never reach the tail raw",
    async () => {
      // the characters are made inside the child, so this test file holds none of them
      const r = await tailOf(
        "const c=[0,7,8,0x1b,0x7f,0x85,0x202e,0x2066,0x2028,0xfeff,0x200b].map(x=>String.fromCodePoint(x)).join('');process.stdout.write('a'+c+'b\\n'+c+'\\n')",
        10,
      );
      expect(r.tail).toBeDefined();
      expect(badCodePoints(r.tail as string)).toEqual([]);
      expect(r.tail).toMatch(/^a.*b/);
    },
    T,
  );

  it(
    "[wrong type] CRLF and a last line with no newline: LF-joined lines, nothing lost",
    async () => {
      const r = await tailOf("process.stdout.write('one\\r\\ntwo\\rthree')", 5);
      expect(r.tail).toBe("one\ntwo\nthree");
    },
    T,
  );

  it(
    "[missing] a command that cannot start: exit 127 and the tail says why",
    async () => {
      const dir = runDir();
      const req = execRequest({ cmd: "t38-no-such-program-xyz --x", cwd: dir, tail: 5 }, dir);
      const r = await spawnExec(req, dir);
      expect(r.exitCode).toBe(127);
      expect(r.tail).toMatch(/could not start/);
    },
    T,
  );

  it(
    "[missing] a command that times out: exit 124 and the tail names the timeout after the output",
    async () => {
      const r = await tailOf("console.log('started');setTimeout(()=>{},60000)", 5, { timeout: "1s" });
      expect(r.exitCode).toBe(124);
      expect(r.tail).toMatch(/timeout/);
    },
    T,
  );

  it(
    "[consumer] report node-test: the reason a run did not pass is in the tail (no tests at all)",
    async () => {
      const dir = runDir();
      const req = execRequest({ cmd: "node --test", cwd: dir, tail: 20, report: "node-test" }, dir);
      const r = await spawnExec(req, dir);
      expect(r.passed).toBe(false);
      expect(r.tail).toMatch(/not passed: /);
    },
    T,
  );

  it("[wrong type] tail refuses 0, -1, 201, '5', 5.5, null, NaN, Infinity, [5], {n:5}", () => {
    for (const bad of [0, -1, 201, "5", 5.5, null, Number.NaN, Number.POSITIVE_INFINITY, [5], { n: 5 }]) {
      expect(() => execRequest({ cmd: "node --test", tail: bad }, "."), JSON.stringify(bad)).toThrow(/tail/);
    }
  });

  it("[nested] a single over-long line of astral characters is cut without a lone surrogate", () => {
    const smile = String.fromCodePoint(0x1f600);
    for (const n of [4_001, 4_003, 9_000]) {
      const t = tailText(`${smile.repeat(n)}!`, 1);
      expect(t.length).toBeLessThanOrEqual(TAIL_MAX_CHARS);
      expect((t as string & { isWellFormed(): boolean }).isWellFormed(), `n=${n}`).toBe(true);
    }
  });
});
