// T25 item 6 (spec decision 41): the tree kill snapshots all descendants (by parent pid) before `taskkill`,
// so a grandchild whose parent exits after the snapshot (for example while the kill runs) is still killed.
// Real processes on this machine (Windows: helpers-proof shows plain `taskkill /T` misses such a grandchild).
// Out of scope: a parent that exited before the snapshot (T23 round1-verify keeps that advisory test).
// Tester-written (round 0), red first. Developers never edit this folder.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeDir } from "../../support/processes.js";
import { isAlive, killAll, waitUntil } from "../T23/helpers.js";
import { exported, killOne, startTree } from "./helpers.js";

type Snapshot = (pid: number) => Promise<number[]>;
type KillTree = (pid: number, snapshot?: number[]) => Promise<void>;

const temps: string[] = [];
const leftovers: number[] = [];
// Cleanup (T26): one taskkill per pid is slow on a busy machine, so only live leftovers are killed; temp dirs
// are deleted with a bounded retry; the hook gets a timeout sized for load.
afterAll(() => {
  killAll(leftovers.filter(isAlive));
  for (const t of temps) removeDir(t);
}, 60_000);

function cwd(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t25 ")));
  temps.push(d);
  return d;
}

const exec = (name: string) => exported(name, "src", "runtime", "exec.ts");

describe("T25 snapshotTree: every descendant by parent pid (decision 41)", () => {
  it("lists the child and the grandchild of the top process, not the top itself", async () => {
    const snapshotTree = (await exec("snapshotTree")) as Snapshot;
    const t = await startTree(cwd());
    leftovers.push(t.top, t.mid, t.leaf);
    const s = await snapshotTree(t.top);
    expect(s).toEqual(expect.arrayContaining([t.mid, t.leaf]));
    expect(s).not.toContain(t.top);
    expect(await snapshotTree(t.leaf), "a process with no children").toEqual([]);
  }, 60_000);
});

describe("T25 killTree with a snapshot (decision 41)", () => {
  it("a grandchild whose parent exits after the snapshot is still killed", async () => {
    const snapshotTree = (await exec("snapshotTree")) as Snapshot;
    const killTree = (await exec("killTree")) as KillTree;
    const t = await startTree(cwd());
    leftovers.push(t.top, t.mid, t.leaf);
    const snap = await snapshotTree(t.top);
    expect(snap).toEqual(expect.arrayContaining([t.mid, t.leaf]));
    await killOne(t.mid); // the parent exits between the snapshot and the kill
    expect(isAlive(t.leaf)).toBe(true);
    await killTree(t.top, snap);
    expect(await waitUntil(() => !isAlive(t.top), 10_000), "top dies").toBe(true);
    expect(await waitUntil(() => !isAlive(t.leaf), 10_000), "the orphaned grandchild dies too").toBe(true);
  }, 60_000);

  it("killTree(pid) with no snapshot takes one itself: a whole live tree dies", async () => {
    const killTree = (await exec("killTree")) as KillTree;
    const t = await startTree(cwd());
    leftovers.push(t.top, t.mid, t.leaf);
    await killTree(t.top);
    for (const pid of [t.top, t.mid, t.leaf]) {
      expect(await waitUntil(() => !isAlive(pid), 10_000), `pid ${pid} dies`).toBe(true);
    }
  }, 60_000);
});
