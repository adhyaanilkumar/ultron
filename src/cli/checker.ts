// T28: T03's checker (src/checker, a pure function) as the CLI's CheckFn. `main` uses it unless a test injects its
// own `deps.check`. loadProject calls it once per loaded module. Round 2: loadProject is the only loader. T03 gets
// the modules loadProject already read, parsed and resolved (`loadedImportsOf`: this module's imports, theirs, and
// the prelude), so here it never reads a file or resolves an import, and it judges exactly what is compiled and run.
// An AST loadProject did not load has nothing loaded: no imports and no prelude (its own rules still apply; a name
// from an import or from core is unknown). That fails closed; the CLI never gets there.
// Design: sdlc/v0/tasks/T28/plan.md.
import { check } from "../checker/index.js";
import { type CheckDiagnostic, type CheckFn, loadedImportsOf } from "./project.js";

export const checkModule: CheckFn = (ast, file) =>
  check(ast, { path: file, imports: [], ...loadedImportsOf(ast) }).map(
    (d): CheckDiagnostic => ({
      severity: d.severity,
      code: d.code,
      message: d.message,
      line: d.line,
      column: d.column,
      ...(d.file ? { file: d.file } : {}),
    }),
  );
