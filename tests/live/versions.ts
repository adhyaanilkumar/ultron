// T33: the CLI and SDK versions the live smoke test ran against, and the offline warning when they changed.
// Not a test file (never selected by `npm test`); shared by smoke.ts and tests/unit/t33-live-versions.test.ts.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** The committed record, rewritten by every `npm run test:live` that was not refused. */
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
