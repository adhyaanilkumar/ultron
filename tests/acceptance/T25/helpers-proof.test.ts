// T25 helpers proof: each helper and fixture works on today's code before the criteria rely on it. This file
// passes before T25 exists. Written by the independent tester. Developers never edit this folder.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseString } from "../../../src/language/parse.js";
import { DECLS } from "../T11/helpers.js";
import { isAlive, killAll } from "../T23/helpers.js";
import {
  buildWith,
  CHOICE,
  expectedQuestionId,
  killOne,
  osStartTime,
  startTree,
  taskkillTree,
  tick,
  ttyStream,
  waitForText,
} from "./helpers.js";
import { NEEDS_GRAMMAR, P } from "./programs.js";

const temps: string[] = [];
const leftovers: number[] = [];
afterAll(() => {
  killAll(leftovers);
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

describe("T25 proof: the test programs", () => {
  for (const [name, src] of Object.entries(P)) {
    it(`${name} parses and compiles with T11's DECLS + CHOICE today`, () => {
      const b = buildWith(src);
      expect(b.errors).toEqual([]);
      expect(b.enums.Choice).toEqual(["approve", "skip"]);
      expect(b.enums.Verdict).toContain("approve");
    });
  }

  it("the qualified match case labels do not parse yet (T25 must extend the grammar's Case rule)", () => {
    for (const src of Object.values(NEEDS_GRAMMAR)) {
      const { diagnostics } = parseString(`${DECLS}\n${CHOICE}\n${src}`, "t25.vis");
      expect(diagnostics.length).toBeGreaterThan(0);
    }
  });

  it("a qualified value compiles to member access on a name (Verdict.changes)", () => {
    const b = buildWith(P.qualLet);
    const stmt = b.program.body[0] as unknown as { kind: string; value: Record<string, unknown> };
    expect(stmt.kind).toBe("let");
    expect(stmt.value.kind).toBe("access");
    expect(stmt.value.member).toBe("changes");
  });
});

describe("T25 proof: streams and ids", () => {
  it("ttyStream() says isTTY and keeps what was written before the first read", async () => {
    const s = ttyStream();
    expect(s.isTTY).toBe(true);
    s.write("early\n");
    await tick();
    expect(String(s.read())).toBe("early\n");
  });

  it("expectedQuestionId() gives <objectId>@[i,j]", () => {
    expect(expectedQuestionId("owner", [0, 2])).toBe("owner@[0,2]");
    expect(expectedQuestionId("owner")).toBe("owner@[]");
  });

  it("waitForText() resolves on a match and rejects on a timeout", async () => {
    let t = "";
    setTimeout(() => {
      t = "abc Verdict:";
    }, 20);
    await waitForText(() => t, "Verdict:", 2000);
    await expect(waitForText(() => "", "never", 50)).rejects.toThrow(/timed out/);
  });
});

describe("T25 proof: OS process facts on this machine", () => {
  it("osStartTime(own pid) is close to now - uptime; a dead pid gives undefined", () => {
    const t = osStartTime(process.pid);
    expect(t).toBeDefined();
    const expected = Date.now() - process.uptime() * 1000;
    expect(Math.abs((t ?? 0) - expected)).toBeLessThan(10_000);
    expect(osStartTime(2_147_483_000)).toBeUndefined();
    expect(hostname().length).toBeGreaterThan(0);
  }, 30_000);

  it("teeth: once the middle process is gone, taskkill /T on the top misses the grandchild (Windows)", async () => {
    if (process.platform !== "win32") return;
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t25 ")));
    temps.push(cwd);
    const tree = await startTree(cwd);
    leftovers.push(tree.top, tree.mid, tree.leaf);
    expect([tree.top, tree.mid, tree.leaf].every(isAlive)).toBe(true);
    await killOne(tree.mid);
    expect(isAlive(tree.leaf), "killing the middle alone leaves the grandchild").toBe(true);
    taskkillTree(tree.top);
    await new Promise((r) => setTimeout(r, 1000));
    expect(isAlive(tree.top)).toBe(false);
    expect(isAlive(tree.leaf), "taskkill /T cannot reach a grandchild whose parent is gone").toBe(true);
  }, 60_000);
});
