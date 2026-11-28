import { configDefaults, defineConfig } from "vitest/config";

// T26: test files that spawn, time or kill real processes (exec timeouts, tree kills, lock owner start times,
// PowerShell process listings, CLI child runs). They run in their own project, two files at a time and before
// everything else, so they never compete with the parallel suite for the CPU (an exec timeout measured under
// that contention overran its bound). Every other file runs in parallel as before. The three projects split
// `tests/**/*.test.ts` between them; `npm test` runs `process` and `default`, `npm run test:stress` runs `load`.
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
  // T17: CLI child runs and `node --test` in the toy repo.
  "tests/acceptance/T17/**/*.test.ts",
  "tests/unit/t17-round2.test.ts",
  "tests/unit/t17-round3.test.ts",
  // T27: CLI child runs of the SDLC program with a scripted HumanGate.
  "tests/acceptance/T27/**/*.test.ts",
  "tests/unit/t27-sdlc-resume.test.ts",
  // T28: CLI child runs (dist/cli/bin.js check, build and run --driver fake) in temp projects.
  "tests/acceptance/T28/**/*.test.ts",
  // T34: `npm pack` (dry run and real), `npm install` of the tarball into a temp prefix, CLI child runs from the
  // install; the unit file runs the CLI in a T29 package copy. Round 2: the pack-files unit file runs git and
  // `npm pack` in temp packages.
  "tests/acceptance/T34/**/*.test.ts",
  "tests/unit/t34-package.test.ts",
  "tests/unit/t34-pack-files.test.ts",
  // T36: CLI child runs of every command in INSTALL.md, `npm pack --dry-run`, and (opt-in) the real install.
  "tests/acceptance/T36/**/*.test.ts",
  // T38: CLI child runs of the demo (fake driver, scripted gate answers, `node --test` in the toy project) and of
  // every command in examples/demo/DEMO.md.
  "tests/acceptance/T38/**/*.test.ts",
  // T37a: `npm pack` WITH scripts and `npm run prepublishOnly` (two builds) in a tracked copy, CLI runs in-process.
  "tests/acceptance/T37a/**/*.test.ts",
];

// T26's own stability check is a load generator (3 child Vitest runs and CPU spinners). It is not part of
// `npm test`; `npm run test:stress` runs it alone, before a wave is merged. Never next to other files: next to the spawn-heavy T16/T24 files it once exhausted Windows process resources (a T16 child CLI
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
          // Two at a time: 1 took 127-167 s, 2 took about 66 s and stayed green under load (T26 round 2).
          maxWorkers: 2,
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
