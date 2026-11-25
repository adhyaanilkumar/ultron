// T26 round-1 probe fixture: a child Vitest root whose only test never ends (no test timeout).
import { defineConfig } from "vitest/config";

export default defineConfig({ test: { include: ["*.t26.mjs"], environment: "node", testTimeout: 0 } });
