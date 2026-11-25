// T26 acceptance, criterion 1: process-heavy tests are stable under load.
// Child `vitest run` processes (the repo's own Vitest config, so the developer's groups and pools apply) run
// while a CPU-load generator keeps part of the machine busy, standing in for other agents' test runs.
//
// Default mode (part of `npm test`): the PROCESS_HEAVY files, 3 child runs started together (three agents
// testing at once), with spinners on half the logical CPUs. Every run must be clean.
// Stress mode (T26_STRESS=1): the full suite minus T26, 10 runs in a row (T26_RUNS), same load. Every run
// must be clean. Run it by hand: `T26_STRESS=1 npx vitest run tests/acceptance/T26/stability.test.ts`.
// Knobs, for measuring only: T26_RUNS, T26_PARALLEL (child runs at once), T26_LOAD (fraction of CPUs busy).
import { afterAll, describe, expect, it } from "vitest";
import {
  describeRun,
  isCleanRun,
  type Load,
  PROCESS_HEAVY,
  type RunResult,
  runVitest,
  SELF_DIR,
  spinnersFor,
  startLoad,
} from "./helpers.js";

const inChild = process.env.T26_CHILD === "1";
const stress = process.env.T26_STRESS === "1";
const runs = Number(process.env.T26_RUNS ?? (stress ? "10" : "3"));
const parallel = Number(process.env.T26_PARALLEL ?? (stress ? "1" : String(runs)));
const loadFraction = Number(process.env.T26_LOAD ?? "0.5");

const args = stress ? ["--exclude", `${SELF_DIR}**`] : [...PROCESS_HEAVY];
const minFiles = stress ? 150 : PROCESS_HEAVY.length;
const perRunMs = stress ? 900_000 : 150_000;
const totalMs = Math.ceil(runs / parallel) * perRunMs + 30_000;

let load: Load | undefined;
afterAll(async () => {
  await load?.stop();
});

async function runAll(): Promise<RunResult[]> {
  const results: RunResult[] = [];
  for (let i = 0; i < runs; i += parallel) {
    const batch = Array.from({ length: Math.min(parallel, runs - i) }, () => runVitest(args, perRunMs));
    results.push(...(await Promise.all(batch)));
  }
  return results;
}

describe.skipIf(inChild)(
  stress
    ? "T26 criterion 1 (stress, T26_STRESS=1): full suite runs in a row under CPU load"
    : "T26 criterion 1: process-heavy suites, 3 concurrent runs under CPU load",
  () => {
    it(
      stress
        ? "every full run is clean (exit 0, no failed test, no worker crash)"
        : "every run of the process-heavy files is clean (exit 0, no failed test, no worker crash)",
      async () => {
        load = startLoad(spinnersFor(loadFraction));
        const results = await runAll();
        await load.stop();
        const clean = results.filter((r) => isCleanRun(r, minFiles)).length;
        const summary = [
          `${clean}/${results.length} clean runs (${stress ? "full suite" : "process-heavy files"}, ` +
            `${parallel} at once, ${load.spinners} CPU spinners)`,
          ...results.map((r, i) => describeRun(i, r)),
        ].join("\n");
        expect(clean, summary).toBe(results.length);
      },
      totalMs,
    );
  },
);
