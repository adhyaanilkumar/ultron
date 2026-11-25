// T26 helper-proof fixture: a child Vitest root with one test that fails on purpose.
import { defineConfig } from "vitest/config";

export default defineConfig({ test: { include: ["*.t26.mjs"], environment: "node" } });
