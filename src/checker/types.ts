export interface Diagnostic {
  /** Stable kebab-case code, e.g. `unknown-name` (see tests/acceptance/T03 for the list). */
  code: string;
  message: string;
  /** 1-based line of the offending token's start. */
  line: number;
  /** 1-based column of the offending token's start. */
  column: number;
  severity: "error" | "warning";
  /** Set when the diagnostic is in an imported file. */
  file?: string;
}

export interface CheckOptions {
  /** Path of the module being checked: its directory resolves relative imports and is the default package. */
  path?: string;
  /** Directory that `import "std/<x>.vis"` resolves against; `<stdDir>/core.vis` is the implicit prelude. */
  stdDir?: string;
}
