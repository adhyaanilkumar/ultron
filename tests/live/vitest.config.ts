import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// T33: `npm run test:live` only (`vitest run --config tests/live/vitest.config.ts`). The live smoke test makes real
// model calls on the plan login (opt-in with ULTRON_LIVE=1), so it has its own config: the repo's vitest.config.ts
// (`npm test`, `npm run test:stress`) has no project that selects tests/live, and its files end in .live.ts, which
// the default project's tests/**/*.test.ts never matches.
export default defineConfig({
  root: join(dirname(fileURLToPath(import.meta.url)), "..", ".."),
  test: {
    environment: "node",
    include: ["tests/live/**/*.live.ts"],
    testTimeout: 15 * 60_000,
    fileParallelism: false,
  },
});
