import { configDefaults, defineConfig } from "vitest/config";

// T24: these files make temp copies of the working tree in .t24-build/ (the build and lint checks build there).
// They run in their own group before everything else, so no other test (some snapshot the whole tree) sees a copy.
const BUILD_CHECKS = [
  "tests/acceptance/T01/scaffold.test.ts",
  "tests/acceptance/T02/build.test.ts",
  "tests/unit/build-copy.test.ts",
];

export default defineConfig({
  test: {
    environment: "node",
    projects: [
      {
        extends: true,
        test: { name: "build", include: BUILD_CHECKS, sequence: { groupOrder: 0 } },
      },
      {
        extends: true,
        test: {
          name: "rest",
          include: ["tests/**/*.test.ts"],
          exclude: [...configDefaults.exclude, ...BUILD_CHECKS],
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
