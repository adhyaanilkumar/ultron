// T33: the `npm run test:live` entry (vitest project `live`, never selected by `npm test`). Builds the real deps
// (the SDK's query(), the installed `claude`, the SDK's bundled CLI, the CLI's transcript folder), runs runLive
// once, prints its one-screen report and fails when its exit code is not 0. The opt-in (ULTRON_LIVE=1) and the
// billing-variable refusal are runLive's own, so a refused run makes no call and starts no program.
import { type SpawnOptions, spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { cmdLine, killTree, resolveExecutable } from "../../src/runtime/exec.js";
import { BILLING_VARS } from "../../src/session/plan-guard.js";
import { type ExecResult, type LiveDeps, runLive, VERSIONS_FILE } from "./smoke.js";
import { REPO, sdkDir, sdkVersions } from "./versions.js";

/** Every call's folder: outside the repo and free of spaces (the user folder has some). */
const TEMP_ROOT = join(REPO, "..", ".ultron-live");
const EXEC_TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 256 * 1024;

/**
 * The CLI refuses to start inside another Claude Code session's markers; the tester's probe removed the parent
 * CLAUDE_CODE_* variables too. Billing variables are never removed here: runLive refuses on them first.
 */
function dropParentSessionVars(): void {
  const keep = new Set(BILLING_VARS.map((n) => n.toUpperCase()));
  for (const k of Object.keys(process.env)) {
    const u = k.toUpperCase();
    if ((u === "CLAUDECODE" || u.startsWith("CLAUDE_CODE_")) && !keep.has(u)) delete process.env[k];
  }
}

function exec(file: string, args: readonly string[], o: { cwd: string }): Promise<ExecResult> {
  mkdirSync(o.cwd, { recursive: true });
  return new Promise((done, fail) => {
    const common: SpawnOptions = { cwd: o.cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true };
    const child =
      process.platform === "win32" && /\.(cmd|bat)$/i.test(file)
        ? spawn(process.env.ComSpec ?? "cmd.exe", [cmdLine(file, [...args])], {
            ...common,
            windowsVerbatimArguments: true,
          })
        : spawn(file, [...args], { ...common, shell: false });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (b: Buffer) => out.length < 1024 && out.push(b));
    child.stderr?.on("data", (b: Buffer) => err.length < 1024 && err.push(b));
    const timer = setTimeout(() => {
      if (typeof child.pid === "number") void killTree(child.pid, []);
    }, EXEC_TIMEOUT_MS);
    child.on("error", (e) => {
      clearTimeout(timer);
      fail(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({
        code,
        stdout: Buffer.concat(out).subarray(0, MAX_OUTPUT).toString("utf8"),
        stderr: Buffer.concat(err).subarray(0, MAX_OUTPUT).toString("utf8"),
      });
    });
  });
}

/** `<home>/.claude/projects/<cwd, every non-alphanumeric character as '-'>/<session id>.jsonl` (measured). */
async function readTranscript(sessionId: string, cwd: string): Promise<string | undefined> {
  if (!/^[A-Za-z0-9-]+$/.test(sessionId)) return undefined;
  const folder = cwd.replace(/[^A-Za-z0-9]/g, "-");
  try {
    return readFileSync(join(homedir(), ".claude", "projects", folder, `${sessionId}.jsonl`), "utf8");
  } catch {
    return undefined;
  }
}

it("npm run test:live: the live smoke test of the CLI boundary", { timeout: 15 * 60_000 }, async () => {
  dropParentSessionVars();
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const bundledName = process.platform === "win32" ? "claude.exe" : "claude";
  const deps: LiveDeps = {
    query,
    exec,
    readTranscript,
    programs: {
      installed: resolveExecutable("claude", REPO, process.env) ?? "claude",
      bundled: join(sdkDir(), "..", `claude-agent-sdk-${process.platform}-${process.arch}`, bundledName),
    },
    sdkVersion: sdkVersions().sdk,
    tempRoot: TEMP_ROOT,
    versionsFile: VERSIONS_FILE,
  };
  const outcome = await runLive(deps);
  process.stdout.write(`\n${outcome.report}\n`);
  expect(outcome.exitCode, outcome.report).toBe(0);
});
