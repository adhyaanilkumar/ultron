import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // T24: the default 5 s is too short for tests that copy the working tree while the full suite runs
    // (T24 helpers-proof "copies the whole working tree ..." took over 5 s under load).
    testTimeout: 30_000,
  },
});
