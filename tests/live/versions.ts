// T33: the CLI and SDK versions the live smoke test ran against, and the offline warning when they changed.
// Not a test file (never selected by `npm test`); shared by smoke.ts and tests/unit/t33-live-versions.test.ts.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/**
 * The committed record, rewritten by every `npm run test:live` that was not refused. A version that could not be
 * read never replaces a recorded one (mergeVersions), and the record says whether that run passed (`result`).
 */
export const VERSIONS_FILE = join(REPO, "tests", "fixtures", "live", "versions.json");

export interface Versions {
  /** @anthropic-ai/claude-agent-sdk */
  sdk: string;
  /** The installed `claude` program. */
  cli: string;
  /** The CLI bundled with the SDK. */
  bundledCli: string;
}

const FIELDS: readonly (keyof Versions)[] = ["sdk", "cli", "bundledCli"];
const LABEL: Record<keyof Versions, string> = { sdk: "SDK", cli: "installed CLI", bundledCli: "bundled CLI" };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A version as shown in a warning: text only, short, no control characters. */
function shown(v: unknown): string {
  if (typeof v !== "string") return v === undefined ? "missing" : `not text (${v === null ? "null" : typeof v})`;
  const clean = [...v].filter((c) => (c.codePointAt(0) ?? 0) >= 0x20 && (c.codePointAt(0) ?? 0) !== 0x7f).join("");
  return clean.length > 40 ? `${clean.slice(0, 40)}...` : clean;
}

/**
 * One warning per field of `installed` that differs from `recorded` (naming both versions); [] when all three are
 * equal. Extra recorded fields are ignored. An unreadable record (not an object) is one warning. Never throws.
 */
export function versionWarnings(recorded: unknown, installed: Versions): string[] {
  if (!isRecord(recorded)) {
    return [`the recorded versions are unreadable (${shown(recorded)}); run npm run test:live to record them`];
  }
  const out: string[] = [];
  for (const f of FIELDS) {
    const was = recorded[f];
    const now = installed[f];
    if (typeof was === "string" && was === now) continue;
    out.push(`${LABEL[f]} changed: recorded ${shown(was)}, installed ${shown(now)}; run npm run test:live`);
  }
  return out;
}

/** A version as a program or package states it: `1.2.3` and an optional short suffix. Never "unknown". */
export function isVersion(v: unknown): v is string {
  return typeof v === "string" && v.length <= 40 && /^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/.test(v);
}

export interface MergedVersions {
  /** What versions.json gets: per field this run's version, else the last recorded one, else nothing. */
  record: Partial<Versions>;
  /** The fields this run could not read (the program failed, did not start or printed no version). */
  unread: (keyof Versions)[];
}

/**
 * The versions to record after a run. A field this run read as a version is recorded; a field it could not read
 * keeps the last recorded version (when that is a version) and is otherwise left out. So "unknown" or any other
 * non-version text is never written, whichever of the three fields it is. Never throws.
 */
export function mergeVersions(previous: unknown, now: Versions): MergedVersions {
  const record: Partial<Versions> = {};
  const unread: (keyof Versions)[] = [];
  for (const f of FIELDS) {
    const read: unknown = now[f];
    if (isVersion(read)) {
      record[f] = read;
      continue;
    }
    unread.push(f);
    const was = isRecord(previous) ? previous[f] : undefined;
    if (isVersion(was)) record[f] = was;
  }
  return { record, unread };
}

/** The label of a field in a report line ("installed CLI"). */
export function labelOf(f: keyof Versions): string {
  return LABEL[f];
}

/**
 * A warning when the recorded live run did not pass (`result: "failed"`) or could not read a version (`unread`):
 * the recorded versions are then not proof that the boundary works on them. undefined for a clean record (and for
 * a record written before these fields existed).
 */
export function runWarning(recorded: unknown): string | undefined {
  if (!isRecord(recorded)) return undefined;
  if (recorded.result === "failed") return "the last recorded live run failed; run npm run test:live";
  if (Array.isArray(recorded.unread) && recorded.unread.length > 0) {
    return "the last recorded live run could not read every version; run npm run test:live";
  }
  return undefined;
}

/** The recorded versions file, parsed; undefined when it is missing or not JSON. */
export function readRecorded(file: string = VERSIONS_FILE): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/** The SDK package folder (resolved the way ultron imports it). */
export function sdkDir(): string {
  return dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"));
}

/** The SDK's own version and the CLI version it bundles (`claudeCodeVersion`), read from its package.json. */
export function sdkVersions(): { sdk: string; bundledCli: string } {
  try {
    const pkg = JSON.parse(readFileSync(join(sdkDir(), "package.json"), "utf8")) as Record<string, unknown>;
    return {
      sdk: typeof pkg.version === "string" ? pkg.version : "unknown",
      bundledCli: typeof pkg.claudeCodeVersion === "string" ? pkg.claudeCodeVersion : "unknown",
    };
  } catch {
    return { sdk: "unknown", bundledCli: "unknown" };
  }
}
