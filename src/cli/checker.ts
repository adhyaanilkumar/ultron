// T28: T03's checker (src/checker, a pure function) as the CLI's CheckFn. `main` uses it unless a test injects its
// own `deps.check`. loadProject calls it once per loaded module, with that module's imports already resolved to
// absolute paths, so T03 reads exactly the files the loader loaded. Design: sdlc/v0/tasks/T28/plan.md.
import { check } from "../checker/index.js";
import type { CheckDiagnostic, CheckFn } from "./project.js";

export const checkModule: CheckFn = (ast, file) =>
  check(ast, { path: file }).map(
    (d): CheckDiagnostic => ({
      severity: d.severity,
      code: d.code,
      message: d.message,
      line: d.line,
      column: d.column,
      ...(d.file ? { file: d.file } : {}),
    }),
  );
