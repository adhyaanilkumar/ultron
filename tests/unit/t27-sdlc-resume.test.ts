// T27 developer unit test (decision 37 risk the tester flagged): every wave gate has the question id `owner@[]`
// (the sequential `for wave` adds no path entry). A run of the 2-wave SDLC paused at the SECOND wave gate must
// resume at that gate (same subject: wave 2's report), not at wave 1's. In-process CLI, fake driver, HumanGate
// on a scripted stdin; `node --test` runs in the copied toy repo, so this file is in vitest's `process` project.
import { cpSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { main } from "../../src/cli/main.js";

const REPO = join(import.meta.dirname, "..", "..");
const T = 120_000;

let root = "";
afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

async function cli(argv: string[], input: string) {
  let out = "";
  let err = "";
  const stdin = new PassThrough();
  stdin.end(input);
  const code = await main(argv, {
    stdout: {
      write: (s: string) => {
        out += s;
        return true;
      },
    },
    stderr: {
      write: (s: string) => {
        err += s;
        return true;
      },
    },
    stdin,
    cwd: root,
    env: {},
  });
  return { code, out, err };
}

interface Q {
  id?: string;
  subject?: string;
  ask?: string;
}

function questions(out: string): Q[] {
  return out
    .split(/^Gate ".*" asks for a decision\.$/m)
    .slice(1)
    .map((b) => ({
      id: /^ {2}Question id: (.*)$/m.exec(b)?.[1],
      subject: /^ {2}Subject: (.*)$/m.exec(b)?.[1],
      ask: /^ {2}Question: (.*)$/m.exec(b)?.[1],
    }));
}

const wave = (q: Q) => /\bwave\b/i.test(q.ask ?? "");

describe("resume at the second of two wave gates (same question id owner@[])", () => {
  it(
    "re-asks wave 2's gate (its own report), then finishes with exit 0",
    async () => {
      root = realpathSync.native(mkdtempSync(join(tmpdir(), "t27 resume ")));
      cpSync(join(REPO, "std"), join(root, "std"), { recursive: true });
      cpSync(join(REPO, "examples", "sdlc"), join(root, "examples", "sdlc"), { recursive: true });
      const args = ["--driver", "fake", "--fixtures", "examples/sdlc/fixtures/two-waves"];
      const bind = ["--bind", "Escalator=FileEscalator"];
      // 3 stage gates, 2 plan gates and the wave gate of wave 1, then T3's plan gate: 7 answers, then EOF at
      // the 8th question (wave 2's gate).
      const first = await cli(
        [
          "run",
          "examples/sdlc/sdlc.vis",
          "--arg",
          "idea=Add a slugify() helper",
          "--arg",
          "repo=examples/sdlc/toy-repo",
          ...args,
          ...bind,
        ],
        "approve\nok\n".repeat(7),
      );
      expect(first.code, first.out + first.err).toBe(75);
      const asked = questions(first.out);
      expect(asked).toHaveLength(8);
      const waves = asked.filter(wave);
      expect(waves).toHaveLength(2);
      expect(waves[0]?.id).toBe(waves[1]?.id);
      expect(waves[0]?.subject).not.toBe(waves[1]?.subject);
      const runId = /^run: (\S+)/m.exec(first.out)?.[1] as string;

      const second = await cli(["resume", runId, ...args, ...bind], "approve\nok\n");
      expect(second.code, second.out + second.err).toBe(0);
      const again = questions(second.out);
      expect(again).toHaveLength(1);
      expect(again[0]).toEqual(waves[1]);
    },
    T,
  );
});
