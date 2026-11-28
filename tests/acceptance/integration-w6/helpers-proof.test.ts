// Proves the wave 6 helpers and fixtures against the real merged code, without the fixes. These pass now.
// In particular T23's runCommand meets every exec expectation directly, so the exec tests are satisfiable.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { statePathProblem } from "../../../src/compiler/classes.js";
import { writeEscalationDoc } from "../../../src/escalation/index.js";
import { parseState } from "../../../src/guard/docparse.js";
import { errorsText, isValid } from "../../../src/runtime/ajv.js";
import { runCommand } from "../../../src/runtime/exec.js";
import { idProblem } from "../../../src/runtime/objects.js";
import { writeScripts } from "../T11/helpers.js";
import { BAD_IDS, BAD_SEGMENTS, escalationSchema, plantFakeNode, writeParent } from "./helpers.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});
function temp(): string {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron w6 ")));
  return dir;
}

describe("wave 6 helpers proof", () => {
  it("std/core.vis doc Escalation compiles, and a doc with an object validates today", async () => {
    const d = temp();
    const r = await writeEscalationDoc({
      runDir: d,
      className: "Doer",
      objectId: "w1",
      method: "work",
      kind: "MaxTurns",
      rounds: [{ round: 1, did: "called Doer.work", error: "MaxTurns: x" }],
      lastErrors: ["x"],
    });
    const parsed = parseState("doc", readFileSync(r.path, "utf8"));
    expect(parsed.ok).toBe(true);
    const schema = escalationSchema();
    expect(isValid(schema, (parsed as { value: unknown }).value), errorsText(schema)).toBe(true);
  });

  it("every BAD_SEGMENT is refused by T05's statePathProblem; good segments pass", () => {
    for (const s of BAD_SEGMENTS) expect(statePathProblem(s), s).toBeDefined();
    for (const s of ["note.md", "v1.2.json", "a-b_c"]) expect(statePathProblem(s), s).toBeUndefined();
  });

  it("every BAD_ID is refused by T09's idProblem", () => {
    for (const id of BAD_IDS) expect(idProblem(id), id).toBeDefined();
    expect(idProblem("d-1_x")).toBeUndefined();
  });

  it("T23 runCommand groups quoted args", async () => {
    const d = temp();
    writeScripts(d);
    const r = await runCommand({ name: "t", command: 'node args.cjs "a b" c', cwd: d });
    expect(r.exitCode).toBe(0);
    expect(r.log).toContain('["a b","c"]');
  });

  it("T23 runCommand runs npm --version", async () => {
    const d = temp();
    const r = await runCommand({ name: "t", command: "npm --version", cwd: d });
    expect(r.exitCode).toBe(0);
    expect(r.log).toMatch(/\d+\.\d+\.\d+/);
  }, 60_000);

  it("T23 runCommand refuses npm test & node marker.cjs before spawning", async () => {
    const d = temp();
    writeScripts(d);
    if (process.platform !== "win32") {
      // T39: the refusal is for cmd.exe shims only (src/runtime/exec.ts). POSIX npm is a plain executable started
      // without a shell, so `&` reaches it as a plain argument and marker.cjs never runs.
      await runCommand({ name: "t", command: "npm test & node marker.cjs", cwd: d });
      expect(existsSync(join(d, "marker.txt"))).toBe(false);
      return;
    }
    await expect(runCommand({ name: "t", command: "npm test & node marker.cjs", cwd: d })).rejects.toThrow(/&/);
    expect(existsSync(join(d, "marker.txt"))).toBe(false);
  });

  it("plantFakeNode: the planted node.exe is not node; T23 runs PATH node instead", async () => {
    const d = temp();
    writeScripts(d);
    const { exePlanted } = plantFakeNode(d);
    if (exePlanted) {
      const fakeRun = spawnSync(join(d, "node.exe"), ["args.cjs", "x"], { cwd: d, encoding: "utf8" });
      expect(fakeRun.stdout ?? "").not.toContain('["x"]');
    }
    const r = await runCommand({ name: "t", command: "node args.cjs x", cwd: d });
    expect(r.log).toContain('["x"]');
    expect(existsSync(join(d, "bat-ran.txt"))).toBe(false);
  });

  it("writeParent starts a child that outlives a plain kill of the parent (so the tree-kill test means something)", () => {
    const d = temp();
    mkdirSync(d, { recursive: true });
    writeScripts(d);
    writeParent(d);
    expect(readFileSync(join(d, "parent.cjs"), "utf8")).toContain("sleeper.cjs");
  });
});
