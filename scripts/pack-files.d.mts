export const SHIPPED_DIRS: string[];
export const BUILD_DIR: string;
export const README: string;
/** Root documents that ship when git tracks them (INSTALL.md). */
export const ROOT_DOCS: string[];
export const BACKUP_DIR: string;
/** What git tracks of a package: files under the shipped folders, tracked root license files, entries that cannot ship. */
export interface Tracked {
  git: true;
  shipped: string[];
  rootExtras: string[];
  refused: string[];
}
/** Git cannot be asked here (no git, no work tree, or a folder inside another repo). */
export interface NoGit {
  git: false;
  why: string;
}
export function trackedFiles(root: string): Tracked | NoGit;
export function filesList(t: Pick<Tracked, "shipped" | "rootExtras">): string[];
export function packedByNpm(root: string, env?: NodeJS.ProcessEnv): string[];
export function main(argv: string[], root?: string, env?: NodeJS.ProcessEnv): number;
