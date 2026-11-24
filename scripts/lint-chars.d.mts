export interface CharProblem {
  line: number;
  col: number;
  code: string;
  codePoint: number;
}
export interface FileCharProblem extends CharProblem {
  file: string;
}
export const SCAN_DIRS: string[];
export const ROOT_FILES: string[];
export const EXCLUDE_PREFIXES: string[];
export function scanText(text: string): CharProblem[];
export function scanFiles(files: string[]): FileCharProblem[];
export function defaultFiles(): string[];
