// T24 round 2 verification (tester). Build copies now live in <repo>/.t24-build/<random>/ and find node_modules by
// walking up. Every probe works in a sandbox (a temp copy of the repo, helpers.ts) or a scratch tree, never in the
// real repo, so no probe drops a copy into the tree that other suites snapshot.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { makeBuildCopy } from "../../support/build-copy.js";
import {
  BUILD_CHECKS,
  BUILD_SUITES,
  failures,
  listFiles,
  makeSandbox,
  REPO,
  runVitest,
  type Sandbox,
  statusOf,
} from "./helpers.js";

const inChild = process.env.T24_CHILD === "1";
const isWin = process.platform === "win32";
const BUILD_DIR = ".t24-build";
const HELPER_URL = pathToFileURL(join(REPO, "tests", "support", "build-copy.ts")).href;
const [BUILD_T01, LINT_T01] = BUILD_CHECKS;

const sandboxes: Sandbox[] = [];
const scratch: string[] = [];
afterAll(() => {
  for (const s of sandboxes) s.cleanup();
  for (const d of scratch) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
function sandbox(): Sandbox {
  const sb = makeSandbox();
  sandboxes.push(sb);
  return sb;
}
function scratchTree(): string {
  const src = mkdtempSync(join(tmpdir(), "t24-r2-src-"));
  scratch.push(src);
  mkdirSync(join(src, "src"), { recursive: true });
  writeFileSync(join(src, "src", "a.ts"), "export const a = 1;\n");
  return src;
}
const backdate = (p: string, minutes: number) => {
  const t = new Date(Date.now() - minutes * 60 * 1000);
  utimesSync(p, t, t);
};
const hardKill = (child: ChildProcess) => {
  if (isWin && child.pid) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
  else child.kill("SIGKILL");
};
const filesUnder = (dir: string) => (existsSync(dir) ? listFiles(dir) : []);

/** Plant junk under <dir>/.t24-build/copy-planted/ that every tool would reject if it looked there. */
function plantJunk(dir: string): string {
  const p = join(dir, BUILD_DIR, "copy-planted");
  mkdirSync(join(p, "src"), { recursive: true });
  mkdirSync(join(p, "tests"), { recursive: true });
  const bom = String.fromCodePoint(0xfeff);
  writeFileSync(join(p, "src", "bad.ts"), `${bom}export const x: number = "type error";debugger\n`);
  writeFileSync(join(p, "tests", "planted.test.ts"), 'import { it } from "vitest";\nit("planted", () => {});\n');
  writeFileSync(join(p, "planted.test.ts"), 'import { it } from "vitest";\nit("planted", () => {});\n');
  return p;
}

describe("T24 round 2: .t24-build/ is ignored by every tool", () => {
  it("git ignores it", () => {
    const r = spawnSync("git", ["check-ignore", "-q", `${BUILD_DIR}/copy-x/src/index.ts`], { cwd: REPO });
    expect(r.status).toBe(0);
  }, 30_000);

  it.skipIf(inChild)(
    "lint (Biome, tsc, lint-chars) passes with a BOM, a type error and `debugger` planted in it",
    () => {
      const sb = sandbox();
      plantJunk(sb.dir);
      const r = spawnSync("npm run lint", { cwd: sb.dir, encoding: "utf8", shell: true, timeout: 180_000 });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).not.toMatch(/copy-planted/);
    },
    200_000,
  );

  it.skipIf(inChild)(
    "no Vitest project collects a test file from it",
    async () => {
      const sb = sandbox();
      plantJunk(sb.dir);
      const bin = join(sb.dir, "node_modules", "vitest", "vitest.mjs");
      const r = spawnSync(process.execPath, [bin, "list", "--filesOnly", "--json"], {
        cwd: sb.dir,
        encoding: "utf8",
        env: { ...process.env, VITEST: undefined, VITEST_WORKER_ID: undefined, VITEST_POOL_ID: undefined },
        timeout: 120_000,
      });
      expect(r.status, r.stderr).toBe(0);
      const files = (JSON.parse(r.stdout) as Array<{ file: string }>).map((f) => f.file.replace(/\\/g, "/"));
      expect(files.length).toBeGreaterThan(100);
      expect(files.filter((f) => f.includes(`/${BUILD_DIR}/`))).toEqual([]);
      expect(files.some((f) => f.endsWith("tests/acceptance/T01/scaffold.test.ts"))).toBe(true);
    },
    150_000,
  );
});

describe.skipIf(inChild)("T24 round 2: the copy uses the real packages and really lints", () => {
  it("langium, langium-cli, typescript, Biome and vitest resolve from a copy to the repo's own node_modules", () => {
    const sb = sandbox();
    const c = makeBuildCopy(sb.dir);
    try {
      expect(c.dir.startsWith(join(sb.dir, BUILD_DIR))).toBe(true);
      expect(existsSync(join(c.dir, "node_modules"))).toBe(false);
      const realNm = realpathSync.native(join(REPO, "node_modules"));
      // Node's bare-specifier lookup: the first <ancestor>/node_modules/<pkg> walking up from the copy.
      const lookup = (pkg: string): string | undefined => {
        for (let d = c.dir; ; d = dirname(d)) {
          const p = join(d, "node_modules", pkg, "package.json");
          if (existsSync(p)) return realpathSync.native(p);
          if (dirname(d) === d) return undefined;
        }
      };
      for (const pkg of ["langium", "langium-cli", "typescript", "@biomejs/biome", "vitest", "zod", "yaml"]) {
        const hit = lookup(pkg);
        expect(hit?.startsWith(realNm), `${pkg}: ${hit}`).toBe(true);
      }
      // And Node itself agrees for a CommonJS-resolvable package.
      const req = createRequire(join(c.dir, "src", "index.ts"));
      expect(realpathSync.native(req.resolve("typescript")).startsWith(realNm)).toBe(true);
    } finally {
      c.cleanup();
    }
  }, 120_000); // makes a whole-repo sandbox; over 5 s under full-suite load (round 3)

  it("a Biome-only error (`debugger`) and a lint-chars-only error (a BOM) each fail T01's lint check, by name", async () => {
    const sb = sandbox();
    const index = join(sb.dir, "src", "index.ts");
    const orig = readFileSync(index, "utf8");
    const cases = [
      {
        name: "biome",
        edit: () => writeFileSync(index, `${orig}\nexport function t24() {\n  debugger;\n}\n`),
        mark: /noDebugger/,
      },
      {
        name: "lint-chars",
        edit: () => writeFileSync(index, `${String.fromCodePoint(0xfeff)}${orig}`),
        mark: /lint-chars: \d+ problem/,
      },
    ];
    for (const k of cases) {
      k.edit();
      const run = await runVitest(sb.dir, ["tests/acceptance/T01/scaffold.test.ts", "-t", "npm run lint"]);
      const hit = (run.results.get(LINT_T01?.file ?? "") ?? []).find((a) => a.title === LINT_T01?.title);
      expect(hit?.status, `${k.name}: ${failures(run).join("\n")}`).toBe("failed");
      expect(hit?.failureMessages?.join("\n") ?? "", k.name).toMatch(k.mark);
      writeFileSync(index, orig);
    }
  }, 600_000);
});

describe("T24 round 2: leftovers and concurrent runs", () => {
  it("a copy older than 30 minutes is swept by the next copy; a fresh one (another live run) is kept", () => {
    const src = scratchTree();
    const old = join(src, BUILD_DIR, "copy-old");
    const fresh = join(src, BUILD_DIR, "copy-fresh");
    for (const d of [old, fresh]) {
      mkdirSync(join(d, "src"), { recursive: true });
      writeFileSync(join(d, "src", "a.ts"), "x");
    }
    backdate(old, 31);
    backdate(fresh, 5);
    const c = makeBuildCopy(src);
    c.cleanup();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(fresh, "src", "a.ts"))).toBe(true);
    expect(existsSync(c.dir)).toBe(false);
  }, 30_000);

  it("a run killed while holding a copy leaves it; once stale, the next copy sweeps it", async () => {
    const src = scratchTree();
    const code = [
      `const m = await import(${JSON.stringify(HELPER_URL)});`,
      `const c = m.makeBuildCopy(${JSON.stringify(src)});`,
      "process.stdout.write('DIR ' + c.dir + '\\n');",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
    const left = await new Promise<string>((resolve, reject) => {
      let out = "";
      child.stdout.on("data", (b: Buffer) => {
        out += b.toString();
        const m = /DIR (.+)\r?\n/.exec(out);
        if (m?.[1]) resolve(m[1]);
      });
      child.stderr.on("data", (b: Buffer) => {
        out += b.toString();
      });
      child.on("close", () => reject(new Error(out)));
    });
    hardKill(child);
    await new Promise<void>((r) => (child.exitCode !== null ? r() : child.on("close", () => r())));
    expect(existsSync(join(left, "src", "a.ts"))).toBe(true);
    backdate(left, 31);
    makeBuildCopy(src).cleanup();
    expect(existsSync(left)).toBe(false);
  }, 60_000);

  it.skipIf(inChild)(
    "two runs of the T01/T02 build suites at once in one repo both pass and leave no copy behind",
    async () => {
      // Only the T01/T02 suites: the unit build-copy test compares real paths with the repo's node_modules,
      // which the sandbox reaches through its own junction (an artefact of the sandbox, not of the fix).
      const sb = sandbox();
      const [a, b] = await Promise.all([runVitest(sb.dir, [...BUILD_SUITES]), runVitest(sb.dir, [...BUILD_SUITES])]);
      for (const [name, run] of [
        ["a", a],
        ["b", b],
      ] as const) {
        expect(run.exitCode, `${name}: ${failures(run).join("\n")}`).toBe(0);
        for (const c of BUILD_CHECKS) expect(statusOf(run, c.file, c.title), `${name} ${c.title}`).toBe("passed");
      }
      expect(filesUnder(join(sb.dir, BUILD_DIR))).toEqual([]);
      expect(BUILD_T01).toBeDefined();
    },
    600_000,
  );
});
