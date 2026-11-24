// Minimal glob support for workspace rules (spec section 4 Workspace, decision 22).
// Globs are relative to the workspace root and use "/" separators.
// `**` = any number of segments (also zero), `*` = any chars in one segment, `?` = one char in one segment.
// `x/**` also matches `x` itself, so a deny on `tests/acceptance/**` covers the directory too.

const WILD = /[*?[{]/;
const SPECIAL = /[.+^${}()|[\]\\]/;

function segmentToRegex(seg: string): string {
  let out = "";
  for (const ch of seg) {
    if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else if (SPECIAL.test(ch)) out += `\\${ch}`;
    else out += ch;
  }
  return out;
}

export function globToRegExp(glob: string, foldCase: boolean): RegExp {
  const segs = splitGlob(glob);
  let re = "";
  let needSep = false; // a "/" must precede the next literal segment
  segs.forEach((seg, i) => {
    const last = i === segs.length - 1;
    if (seg === "**") {
      if (i === 0) {
        re += last ? ".*" : "(?:.*/)?";
        needSep = false;
      } else {
        re += "(?:/.*)?";
        needSep = true;
      }
      return;
    }
    re += (needSep ? "/" : "") + segmentToRegex(seg);
    needSep = true;
  });
  return new RegExp(`^${re}$`, foldCase ? "i" : "");
}

function splitGlob(glob: string): string[] {
  return glob.split(/[\\/]+/).filter((s) => s.length > 0 && s !== ".");
}

/** Leading segments with no wildcard, joined with the original separators. */
export function staticPrefix(glob: string): string {
  const parts = glob.split(/(?=[\\/])/); // keep separators attached to the following segment
  let out = "";
  for (const p of parts) {
    const seg = p.replace(/^[\\/]+/, "");
    if (WILD.test(seg)) break;
    out += p;
  }
  return out.replace(/[\\/]+$/, "");
}

/** Could `glob` match `dir` itself or any path below it? (`dir` relative, "/" separated, "" = root.) */
export function couldMatchUnder(glob: string, dir: string, foldCase: boolean): boolean {
  const re = globToRegExp(glob, foldCase);
  if (re.test(dir)) return true;
  const g = splitGlob(glob);
  const d = dir.split("/").filter((s) => s.length > 0);
  // Walk dir segments against the glob's leading segments; a `**` can absorb the rest.
  for (let i = 0; i < d.length; i++) {
    const gs = g[i];
    if (gs === undefined) return false; // glob is shorter than dir and did not match
    if (gs === "**") return true;
    if (!new RegExp(`^${segmentToRegex(gs)}$`, foldCase ? "i" : "").test(d[i] as string)) return false;
  }
  return true; // dir is a strict prefix-match of the glob: something below dir may match
}
