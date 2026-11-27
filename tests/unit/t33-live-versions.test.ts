// T33: the offline version warning. Reads tests/fixtures/live/versions.json (written by `npm run test:live`) and
// WARNS, never fails, when the installed SDK or its bundled CLI differ from the versions the live smoke test last
// ran against. The installed `claude` program is not started offline (no process in `npm test`); `npm run
// test:live` compares it.
import { describe, expect, it } from "vitest";
import { capOf, MAX_LIVE_CALLS } from "../live/smoke.js";
import { readRecorded, sdkVersions, VERSIONS_FILE, versionWarnings } from "../live/versions.js";

describe("T33 versions.json", () => {
  it("warns (does not fail) when the installed SDK or bundled CLI differ from the recorded versions.json", () => {
    const recorded = readRecorded(VERSIONS_FILE);
    const { sdk, bundledCli } = sdkVersions();
    const cli =
      typeof recorded === "object" && recorded !== null && typeof (recorded as { cli?: unknown }).cli === "string"
        ? (recorded as { cli: string }).cli
        : "unknown";
    const warnings = versionWarnings(recorded, { sdk, cli, bundledCli });
    for (const w of warnings) console.warn(`T33 live versions: ${w}`);
    expect(Array.isArray(warnings)).toBe(true);
  });

  it("names both versions in a warning and ignores extra fields", () => {
    const now = { sdk: "1.0.0", cli: "2.0.0", bundledCli: "2.0.1" };
    expect(versionWarnings({ ...now, recorded: "2031-01-02" }, now)).toEqual([]);
    const [w] = versionWarnings({ ...now, bundledCli: "1.9.9" }, now);
    expect(w).toContain("1.9.9");
    expect(w).toContain("2.0.1");
    expect(versionWarnings(undefined, now)).toHaveLength(1);
  });
});

describe("T33 the call cap", () => {
  it("maxCalls only lowers the cap of 8", () => {
    expect(MAX_LIVE_CALLS).toBe(8);
    expect(capOf(undefined)).toBe(8);
    expect(capOf(3)).toBe(3);
    expect(capOf(0)).toBe(0);
    for (const v of [8, 9, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, "3", null, {}]) expect(capOf(v)).toBe(8);
  });
});
