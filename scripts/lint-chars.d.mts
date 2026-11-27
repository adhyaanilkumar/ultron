export interface CharProblem {
  line: number;
  col: number;
  code: string;
  codePoint: number;
}
export interface FileCharProblem extends CharProblem {
  file: string;
}
/** The one definition of a bad character: src/char-class.js (TAB, LF and CR are not bad in a source file). */
export { type CharClass, classify } from "../src/char-class.js";
export const SCAN_DIRS: string[];
export const ROOT_FILES: string[];
export const EXCLUDE_PREFIXES: string[];
export function scanText(text: string): CharProblem[];
export function scanFiles(files: string[]): FileCharProblem[];
export function defaultFiles(): string[];
