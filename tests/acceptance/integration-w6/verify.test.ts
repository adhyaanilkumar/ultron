// Wave 6 integration verification probes (independent tester): the stricter parseRef still accepts real
// nested state files, and program exec keeps T11's contract on T23's runner.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseRef } from "../../../src/compiler/schema.js";
import { checkDocRef, Validator } from "../../../src/session/contracts.js";
import type { FakeStep } from "../../../src/session/index.js";
import {
  buildProgram,
  fake,
  loadInterpreter,
  makeWorld,
  noRunner,
  options,
  readLog,
  type World,
  writeScripts,
} from "../T11/helpers.js";
import { P } from "../T11/programs.js";
import { EXEC_ARG } from "./helpers.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

const NOTE = "---\nstatus: formal\n---\nbody\n";

describe("wave 6 verify: nested state refs still work", () => {
  it.each(["public/notes/2026/note.md", "protected/a-b/c_d/v1.2.note.md", "private/x/note.md"])(
    "PROBE: checkDocRef and parseRef accept vis://Doer/d1/%s",
    (rel) => {
      world = makeWorld();
      const abs = join(world.root, ".agents", "Doer", "d1", ...rel.split("/"));
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, NOTE, "utf8");
      const ref = `ult://Doer/d1/${rel}`;
      expect(parseRef(ref)?.segments).toEqual(rel.split("/").slice(1));
      const built = buildProgram(P.docAccess);
      const out = { type: "string", "x-ultron-ref": "Note" };
      expect(checkDocRef(out, ref, world.root, built.schemas as never, new Validator())).toEqual([]);
    },
  );

  it("PROBE: the interpreter reads a field through a nested ref end to end", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.docAccess);
    const steps: FakeStep[] = [
      { tool: "Write", input: { file_path: "public/notes/2026/note.md", content: NOTE } },
      { structured: "ult://t11.Doer/d1/public/notes/2026/note.md" },
    ];
    const f = fake(world, built, { "Doer.write": [steps] });
    expect((await api.runProgram(options(world, built, f.manager))).value).toBe("formal");
  });
});

describe("wave 6 verify: exec keeps T11's contract on T23's runner", () => {
  it("PROBE: a timeout gives a nonzero exit, a log file under <runDir>/exec/, and returns promptly", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const dir = join(world.workspace, "scripts");
    writeScripts(dir);
    const started = Date.now();
    const out = await api.runProgram(
      options(world, buildProgram(EXEC_ARG), noRunner(), { args: { dir, cmd: "node sleeper.cjs", timeout: "1s" } }),
    );
    expect(Date.now() - started).toBeLessThan(8000);
    const r = out.value as { exitCode: number; log: string; durationMs: number };
    expect(r.exitCode).not.toBe(0);
    expect(r.durationMs).toBeGreaterThanOrEqual(900);
    expect(dirname(readLog(r.log).path)).toBe(join(world.runDir, "exec"));
  }, 30_000);

  it("PROBE: a missing binary still gives a nonzero exit or CommandFailed, never a crash", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    try {
      const out = await api.runProgram(
        options(world, buildProgram(EXEC_ARG), noRunner(), {
          args: { dir: world.workspace, cmd: "no-such-binary-w6 x", timeout: "30s" },
        }),
      );
      expect((out.value as { exitCode: number }).exitCode).not.toBe(0);
    } catch (e) {
      expect((e as { kind?: string }).kind).toBe("CommandFailed");
    }
  });
});
