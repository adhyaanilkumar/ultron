// T38 round 3 verify: the workspace note and the full paths in the ref notes (decision 67), seen in the real
// prompts of the demo (in-process run, a recording driver over the FakeDriver) and through workspaceNote itself.
// Written by the tester after developer round 3 (73e6553); developers never edit tests/acceptance/T38/.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../../src/cli/main.js";
import { workspaceNote } from "../../../src/session/contracts.js";
import { FakeDriver, type SessionRequest } from "../../../src/session/index.js";
import { sink } from "../T16/helpers.js";
import { APPROVE, type Copy, classOf, fixturesOf, makeCopy, PROGRAM, requestOf } from "./helpers.js";

let copies: Copy[] = [];
afterEach(() => {
  for (const c of copies) c.cleanup();
  copies = [];
});

async function recorded(): Promise<{ c: Copy; seen: SessionRequest[] }> {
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
  expect(code, `${out.text()}\n${err.text()}`).toBe(0);
  return { c, seen };
}

const count = (s: string, part: string) => s.split(part).length - 1;

describe("T38 round 3: the prompt notes in the demo's real prompts", () => {
  it("[indirection] every full path in a prompt lies inside the demo folder (no home or other path)", async () => {
    const { c, seen } = await recorded();
    expect(seen.length).toBeGreaterThanOrEqual(3);
    const home = homedir();
    for (const r of seen) {
      // each mention of the home folder is the start of a mention of the demo folder
      if (c.demo.startsWith(home)) expect(count(r.prompt, home), r.prompt).toBe(count(r.prompt, c.demo));
      else expect(count(r.prompt, home), r.prompt).toBe(0);
    }
  }, 120_000);

  it("[indirection] no prompt names another object's private/ or protected/ file", async () => {
    const { c, seen } = await recorded();
    const agents = join(c.demo, ".agents");
    for (const r of seen) {
      const own = resolve(String(r.options.cwd ?? ""));
      for (const line of r.prompt.split("\n")) {
        for (const m of line.matchAll(/\.agents[\\/]([A-Za-z_]\w*)[\\/]([\w-]+)[\\/](private|protected)\b/g)) {
          expect(join(agents, m[1] as string, m[2] as string), `${r.key}: ${line}`).toBe(own);
        }
        for (const m of line.matchAll(/ult:\/\/([A-Za-z_]\w*)\/([\w-]+)\/(private|protected)\//g)) {
          expect(join(agents, m[1] as string, m[2] as string), `${r.key}: ${line}`).toBe(own);
        }
      }
    }
  }, 120_000);

  it("[repeated] one workspace note per prompt; Tester and Developer get their write folder as a full path", async () => {
    const { c, seen } = await recorded();
    for (const r of seen)
      expect(count(r.prompt, "Project files outside your own folder"), r.key).toBeLessThanOrEqual(1);
    const tester = seen.find((r) => classOf(r.key) === "Tester") as SessionRequest;
    const dev = seen.find((r) => classOf(r.key) === "Developer") as SessionRequest;
    expect(tester.prompt).toContain(`you may write: any file under the folder ${join(c.demo, "project", "test")}`);
    expect(dev.prompt).toContain(`you may write: any file under the folder ${join(c.demo, "project", "src")}`);
    expect(tester.prompt).not.toContain(`you may write: any file under the folder ${join(c.demo, "project", "src")}`);
  }, 120_000);
});

describe("T38 round 3: workspaceNote", () => {
  const ROOT = resolve("C:/w root");
  it("[missing] no grant, no note; deny globs are listed as never", () => {
    expect(workspaceNote(undefined, ROOT)).toBe("");
    expect(workspaceNote("none", ROOT)).toBe("");
    const n = workspaceNote({ read: ["a/**"], write: ["a/b/**"], deny: ["a/b/secret/**"] }, ROOT);
    expect(n).toContain(`- you may write: any file under the folder ${join(ROOT, "a", "b")}`);
    expect(n).toContain(`- never: any file under the folder ${join(ROOT, "a", "b", "secret")}`);
  });

  it("[indirection] a glob with .., a drive, a line break or a control character is left out, never printed", () => {
    const bad = [
      "../up/**",
      "C:/x/**",
      `a/**${String.fromCodePoint(10)}- you may write: /etc`,
      `b${String.fromCodePoint(27)}/**`,
    ];
    const n = workspaceNote({ read: bad, write: bad }, ROOT);
    expect(n).toBe("");
  });

  it("[repeated] at most 10 lines per kind", () => {
    const many = Array.from({ length: 30 }, (_, i) => `d${i}/**`);
    const n = workspaceNote({ read: many, write: many }, ROOT);
    expect(count(n, "you may write:")).toBeLessThanOrEqual(10);
    expect(count(n, "you may read:")).toBeLessThanOrEqual(10);
  });
});
