// T24 round 1 verification (tester), kept for round 2. Round 1 linked node_modules into a temp copy with a
// junction; 11 junction probes (rmSync through the link, PowerShell Remove-Item, cmd rmdir /s, a run killed
// mid-copy and mid-cleanup, stale sweeps, two copies, spaced and 8.3 temp paths, locked dirs, R/H/S link
// attributes) all kept a stand-in node_modules intact. The owner then dropped the junction (2026-11-25), so only
// the probes that hold for any copy layout stay here. They link nothing real: each uses a scratch working tree
// whose node_modules is a stand-in folder of sentinel files.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { makeBuildCopy } from "../../support/build-copy.js";
import { REPO } from "./helpers.js";

const isWin = process.platform === "win32";
const HELPER_URL = pathToFileURL(join(REPO, "tests", "support", "build-copy.ts")).href;

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** A scratch working tree whose node_modules is a real folder of sentinel files (the stand-in). */
function scratchTree(files = 3): { src: string; nm: string } {
  const src = mkdtempSync(join(tmpdir(), "t24-r1-src-"));
  scratch.push(src);
  mkdirSync(join(src, "src"), { recursive: true });
  for (let i = 0; i < files; i++) writeFileSync(join(src, "src", `f${i}.ts`), `export const f${i} = ${i};\n`);
  const nm = join(src, "node_modules");
  mkdirSync(join(nm, "pkg", "lib"), { recursive: true });
  writeFileSync(join(nm, "pkg", "package.json"), '{"name":"pkg"}\n');
  writeFileSync(join(nm, "pkg", "lib", "sentinel.js"), "module.exports = 'keep me';\n");
  return { src, nm };
}

/** Hash of every file under a folder (names and bytes). */
function treeHash(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, e.name);
      h.update(p.slice(dir.length));
      if (e.isDirectory()) walk(p);
      else h.update(readFileSync(p));
    }
  };
  walk(dir);
  return h.digest("hex");
}

/** A child node process that makes a build copy of `src`, prints its dir, then hangs or cleans up. */
function childCopy(src: string, then: "hang" | "clean"): { child: ChildProcess; dir: Promise<string> } {
  const code = [
    `const m = await import(${JSON.stringify(HELPER_URL)});`,
    `const c = m.makeBuildCopy(${JSON.stringify(src)});`,
    "process.stdout.write('DIR ' + c.dir + '\\n');",
    then === "hang" ? "setInterval(() => {}, 1000);" : "c.cleanup();",
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
  const dir = new Promise<string>((resolve, reject) => {
    let out = "";
    child.stdout?.on("data", (b: Buffer) => {
      out += b.toString();
      const m = /DIR (.+)\r?\n/.exec(out);
      if (m?.[1]) resolve(m[1]);
    });
    child.stderr?.on("data", (b: Buffer) => {
      out += b.toString();
    });
    child.on("close", () => reject(new Error(`child ended before printing its dir:\n${out}`)));
  });
  return { child, dir };
}

const hardKill = (child: ChildProcess) => {
  if (isWin && child.pid) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
  else child.kill("SIGKILL");
};
const exited = (child: ChildProcess) =>
  new Promise<void>((r) => (child.exitCode !== null || child.signalCode !== null ? r() : child.on("close", () => r())));

describe("T24 round 1 (kept): build copies never damage node_modules", () => {
  it("a run killed while holding a copy, or in the middle of cleaning it, leaves node_modules byte-identical", async () => {
    const { src, nm } = scratchTree(3000);
    const before = treeHash(nm);
    for (const then of ["hang", "clean", "clean"] as const) {
      const { child, dir } = childCopy(src, then);
      const left = await dir;
      hardKill(child);
      await exited(child);
      expect(treeHash(nm), `killed during "${then}" (${left})`).toBe(before);
    }
  }, 180_000);

  it("two copies at once are separate, each sees the packages, and cleaning one leaves the other working", () => {
    const { src, nm } = scratchTree();
    const before = treeHash(nm);
    const a = makeBuildCopy(src);
    const b = makeBuildCopy(src);
    try {
      expect(a.dir).not.toBe(b.dir);
      b.cleanup();
      expect(existsSync(a.dir), "copy a survives b's cleanup and sweep").toBe(true);
      expect(existsSync(join(a.dir, "src", "f0.ts"))).toBe(true);
    } finally {
      a.cleanup();
    }
    expect(existsSync(a.dir) || existsSync(b.dir)).toBe(false);
    expect(treeHash(nm)).toBe(before);
  }, 30_000);
});
