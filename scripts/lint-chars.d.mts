export interface CharProblem {
  line: number;
  col: number;
  code: string;
  codePoint: number;
}
export interface FileCharProblem extends CharProblem {
  file: string;
}
/** What `classify` calls a bad code point (TAB, LF and CR are not bad in a source file). */
export type CharClass =
  | "invisible"
  | "bidi"
  | "line-separator"
  | "paragraph-separator"
  | "replacement-char"
  | "control";
export function classify(cp: number): CharClass | null;
export const SCAN_DIRS: string[];
export const ROOT_FILES: string[];
export const EXCLUDE_PREFIXES: string[];
export function scanText(text: string): CharProblem[];
export function scanFiles(files: string[]): FileCharProblem[];
export function defaultFiles(): string[];
