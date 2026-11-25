// T16 `--fixtures <dir>`: one `<Class>.<method>.json` per FakeDriver key, holding `FakeStep[][]` (one step list
// per call index, spec 6.1). Any problem is a usage error (exit 2) naming the file.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { FakeStep } from "../session/index.js";
import { UsageError } from "./args.js";

const KEY = /^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/;

export function loadFixtures(dir: string): Record<string, FakeStep[][]> {
  let isDir = false;
  try {
    isDir = statSync(dir).isDirectory();
  } catch {
    throw new UsageError(`--fixtures ${dir}: no such folder.`);
  }
  if (!isDir) throw new UsageError(`--fixtures ${dir}: not a folder.`);
  const out: Record<string, FakeStep[][]> = {};
  for (const name of readdirSync(dir).sort()) {
    if (!name.toLowerCase().endsWith(".json")) continue;
    const key = name.slice(0, -".json".length);
    const file = join(dir, name);
    if (!KEY.test(key)) throw new UsageError(`fixture ${file}: the name must be <Class>.<method>.json.`);
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      throw new UsageError(`fixture ${key} (${file}) is not valid JSON: ${(e as Error).message}`);
    }
    const ok =
      Array.isArray(data) &&
      data.every((calls) => Array.isArray(calls) && calls.every((s) => s !== null && typeof s === "object"));
    if (!ok) throw new UsageError(`fixture ${key} (${file}) must hold a list of step lists (FakeStep[][]).`);
    Object.defineProperty(out, key, { value: data, enumerable: true, writable: true, configurable: true });
  }
  return out;
}
