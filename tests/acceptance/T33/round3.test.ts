// T33 tester VERIFY of round 3 (8e554f3): liveTempRoot on real paths. Independent tester; developers never edit
// this folder. Offline. The links made here live next to the repo (no spaces) and are removed with unlinkSync,
// which removes a link only, never its target.
import { mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { REPO } from "./helpers.js";

const ENV_MODULE = join(REPO, "tests", "live", "env.ts");
type Result = { dir: string; problem?: undefined } | { dir?: undefined; problem: string };
async function liveTempRoot(dir: string, repo: string = REPO): Promise<Result> {
  const m = (await import(pathToFileURL(ENV_MODULE).href)) as {
    liveTempRoot(repo: string, env: Record<string, string | undefined>): Result;
  };
  return m.liveTempRoot(repo, { ULTRON_LIVE_DIR: dir });
}

const BESIDE = join(REPO, "..");
const tag = `${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
const links: string[] = [];
const folders: string[] = [];

/** A junction (Windows) or a dir symlink, or undefined when this machine cannot make one. */
function link(name: string, target: string): string | undefined {
  const p = join(BESIDE, `zz-t33r3-${name}-${tag}`);
  try {
    symlinkSync(target, p, process.platform === "win32" ? "junction" : "dir");
  } catch {
    return undefined;
  }
  links.push(p);
  return p;
}

afterEach(() => {
  for (const l of links.splice(0)) {
    try {
      unlinkSync(l);
    } catch {
      // already gone
    }
  }
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});

function refused(r: Result): void {
  expect(r.dir, "refused: no folder").toBeUndefined();
  expect(r.problem).toMatch(/^REFUSED/);
  expect(r.problem).toContain("ULTRON_LIVE_DIR");
}

describe("T33 r3 the live folder on real paths", () => {
  it("[indirection] a chain of two links ending in the repo: refused", async () => {
    const inner = link("inner", REPO);
    const outer = inner && link("outer", inner);
    if (!outer) return;
    refused(await liveTempRoot(join(outer, "zz-live")));
  });

  it("[indirection] a link to the repo's PARENT: inside the repo refused, beside it allowed (real path back)", async () => {
    const up = link("parent", BESIDE);
    if (!up) return;
    const name = REPO.split(/[\\/]/).pop() ?? "";
    refused(await liveTempRoot(join(up, name, "zz-live")));
    const ok = await liveTempRoot(join(up, `zz-t33r3-free-${tag}`));
    expect(ok.problem).toBeUndefined();
    expect(ok.dir?.toLowerCase()).toBe(join(BESIDE, `zz-t33r3-free-${tag}`).toLowerCase());
  });

  it("[missing] a link whose target does not exist: refused (it cannot be checked)", async () => {
    const dangling = link("dangling", join(BESIDE, `zz-t33r3-nowhere-${tag}`));
    if (!dangling) return;
    refused(await liveTempRoot(join(dangling, "zz-live")));
  });

  it("[repeated] the folder IS the repo through a link: refused", async () => {
    const same = link("same", REPO);
    if (!same) return;
    refused(await liveTempRoot(same));
  });

  it("[consumer] the repo itself given through a link: a folder inside the real repo is still refused", async () => {
    const viaLink = link("repo", REPO);
    if (!viaLink) return;
    refused(await liveTempRoot(join(REPO, "zz-live"), viaLink));
  });

  it("[casing] the repo's folder name in another case: refused on win32 and darwin", async () => {
    if (process.platform !== "win32" && process.platform !== "darwin") return;
    const name = REPO.split(/[\\/]/).pop() ?? "";
    refused(await liveTempRoot(join(BESIDE, name.toLowerCase(), "zz-live")));
    refused(await liveTempRoot(join(BESIDE, name.toUpperCase())));
  });

  it("[wrong type] an existing FILE, or a path below a file: refused (a folder cannot be made there)", async () => {
    const file = join(BESIDE, `zz-t33r3-file-${tag}.txt`);
    writeFileSync(file, "x", "utf8");
    folders.push(file);
    refused(await liveTempRoot(file));
    refused(await liveTempRoot(join(file, "zz-live")));
  });

  it("a long folder outside the repo (over 260 characters) is judged, not crashed on", async () => {
    const long = join(BESIDE, `zz-t33r3-long-${tag}`, ...("a".repeat(300).match(/.{1,50}/g) ?? []));
    const r = await liveTempRoot(long);
    expect(r.dir !== undefined || r.problem !== undefined).toBe(true);
    if (r.problem) expect(r.problem).not.toContain(long);
  });

  it("an existing plain folder beside the repo: allowed, the real path is returned", async () => {
    const f = join(BESIDE, `zz-t33r3-plain-${tag}`);
    mkdirSync(f, { recursive: true });
    folders.push(f);
    const r = await liveTempRoot(f);
    expect(r.problem).toBeUndefined();
    expect(r.dir?.toLowerCase()).toBe(f.toLowerCase());
  });
});
