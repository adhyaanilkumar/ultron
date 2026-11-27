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

/** A module its caller already read, parsed and resolved (T28): the checker reads nothing from disk for it. */
export interface LoadedModule {
  /** Absolute path of its file (the file's directory is the module's default package). */
  file: string;
  ast: unknown;
  /** The modules its `import` lines resolved to. A module may be listed twice, and cycles are fine. */
  imports: readonly LoadedModule[];
}

export interface CheckOptions {
  /** Path of the module being checked: its directory resolves relative imports and is the default package. */
  path?: string;
  /** Directory that `import "std/<x>.ult"` resolves against; `<stdDir>/core.ult` is the implicit prelude. */
  stdDir?: string;
  /**
   * The modules this module's `import` lines resolved to, already loaded by the caller (T28). When given, the
   * caller is the only loader: the checker reads no file and resolves no import path. The module's imports are
   * exactly these (and theirs, transitively), `prelude` is every module's implicit prelude, and `stdDir` is not
   * used. A missing import or a syntax error in an imported file is the caller's to report.
   */
  imports?: readonly LoadedModule[];
  /** With `imports`: the already-loaded implicit prelude (none when left out). */
  prelude?: LoadedModule;
}
