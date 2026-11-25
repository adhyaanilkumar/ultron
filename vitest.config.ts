import { configDefaults, defineConfig } from "vitest/config";

// T26: test files that spawn, time or kill real processes (exec timeouts, tree kills, lock owner start times,
// PowerShell process listings). They run in their own project, one file at a time and before everything else,
// so they never compete with each other or with the parallel suite for the CPU (an exec timeout measured
// under that contention overran its bound). Every other file runs in parallel as before. No file is left out
// of `npm test`: the three projects split `tests/**/*.test.ts` between them.
const PROCESS_FILES = [
  "tests/acceptance/T11/exec.test.ts",
  "tests/acceptance/T11/round1-verify.test.ts",
  "tests/acceptance/T22/adversarial.test.ts",
  "tests/acceptance/T23/**/*.test.ts",
  "tests/acceptance/T25/helpers-proof.test.ts",
  "tests/acceptance/T25/tree-kill.test.ts",
  "tests/acceptance/T25/locks.test.ts",
  "tests/acceptance/T25/round1-verify.test.ts",
  "tests/acceptance/T25/round2-verify.test.ts",
  "tests/acceptance/integration-w6/exec-runner.test.ts",
  "tests/unit/session/manager-r2.test.ts",
  "tests/unit/runtime-exec.test.ts",
  "tests/unit/runtime-locks.test.ts",
  "tests/unit/t25-followups.test.ts",
];

// T26's own stability check is a load generator (3 child Vitest runs and CPU spinners). It runs last and
// alone: next to the spawn-heavy T16/T24 files it once exhausted Windows process resources (a T16 child CLI
// exited 0xC0000142, STATUS_DLL_INIT_FAILED, and all three child runs hung until killed).
const LOAD_FILES = ["tests/acceptance/T26/stability.test.ts"];

export default defineConfig({
  test: {
    environment: "node",
    projects: [
      {
        extends: true,
        test: {
          name: "process",
          include: PROCESS_FILES,
          fileParallelism: false,
          // Sized for a loaded machine; only this group (spawned processes), never globally.
          testTimeout: 30_000,
          hookTimeout: 60_000,
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          name: "default",
          include: ["tests/**/*.test.ts"],
          exclude: [...configDefaults.exclude, ...PROCESS_FILES, ...LOAD_FILES],
          sequence: { groupOrder: 1 },
        },
      },
      {
        extends: true,
        test: {
          name: "load",
          include: LOAD_FILES,
          sequence: { groupOrder: 2 },
        },
      },
    ],
  },
});
