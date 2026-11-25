// The one source of truth for names that become files (spec 3.3, 4 State row): state path segments (T05),
// object ids and class dir names (T09). `parseRef` (schema.ts), the compiler, T09 objects, T10 `checkDocRef`
// and the T11 interpreter all use these allowlists. No imports, so nothing can cycle through this module.

/**
 * One path segment: ASCII letters, digits, `_` and `-`, in dot-separated runs. An allowlist, so no
 * whitespace, `%`, `\`, `:`, control characters, leading or trailing dots (Windows strips those), `.` or `..`.
 * Every match also matches a segment of T04's REF_PATTERN, so a vis:// ref can always name the file.
 */
const SAFE_SEGMENT = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

/** Windows device names: `NUL`, `con.md` and `Aux.tar.gz` all open the device, not a file. */
const DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const CLASS_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
export const MAX_ID_LENGTH = 64;
const MAX_CLASS_LENGTH = 128;

/**
 * Why a state file path is unsafe, or undefined when it is a relative path inside the access dir made of
 * SAFE_SEGMENTs joined by "/", none of them a Windows device name.
 */
export function statePathProblem(path: string): string | undefined {
  if (path.length === 0) return "is empty";
  for (const seg of path.split("/")) {
    if (!SAFE_SEGMENT.test(seg)) {
      return `has the segment ${JSON.stringify(seg)}; segments may use only A-Z, a-z, 0-9, '_', '-' and inner dots`;
    }
    if (DEVICE.test(seg.split(".")[0] ?? "")) return `has the segment "${seg}", a Windows device name`;
  }
  return undefined;
}

/** Why `name` cannot be a class dir name, or undefined when it can. */
export function classNameProblem(name: unknown): string | undefined {
  if (typeof name !== "string" || !CLASS_NAME.test(name)) return "is not an ASCII identifier";
  if (name.length > MAX_CLASS_LENGTH) return `is longer than ${MAX_CLASS_LENGTH} characters`;
  if (DEVICE.test(name)) return "is a Windows device name";
  return undefined;
}

/** Why `id` cannot be an object id (one safe path segment), or undefined when it can. */
export function idProblem(id: unknown): string | undefined {
  if (typeof id !== "string" || id.length === 0) return "is empty";
  if (id.length > MAX_ID_LENGTH) return `is longer than ${MAX_ID_LENGTH} characters`;
  if (!ID.test(id)) return "may use only A-Z, a-z, 0-9, '_', '-' and '.', and may not start with '.'";
  if (id.endsWith(".")) return "ends with a dot";
  if (DEVICE.test(id.split(".")[0] ?? "")) return "is a Windows device name";
  return undefined;
}
