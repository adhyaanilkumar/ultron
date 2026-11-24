// Minimal glob support for workspace rules (spec section 4 Workspace, decision 22).
// Globs are relative to the workspace root and use "/" separators.
// `**` = any number of segments (also zero), `*` = any chars in one segment, `?` = one char in one segment.
// `x/**` also matches `x` itself, so a deny on `tests/acceptance/**` covers the directory too.

// Anything a glob engine may treat as magic ends the static prefix (a shorter prefix only makes the check stricter).
const WILD = /[*?[\]{}()|!@+]/;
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

const MAX_EXPANSIONS = 256;

/** Expands `{a,b}` alternations (nested too). Returns null when there are more than MAX_EXPANSIONS. */
export function expandBraces(glob: string): string[] | null {
  let depth = 0;
  let open = -1;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "{") {
      if (depth === 0) open = i;
      depth++;
    } else if (ch === "}" && depth > 0) {
      depth--;
      if (depth === 0) {
        const head = glob.slice(0, open);
        const body = glob.slice(open + 1, i);
        const tail = glob.slice(i + 1);
        const alts: string[] = [];
        let d = 0;
        let start = 0;
        for (let j = 0; j < body.length; j++) {
          if (body[j] === "{") d++;
          else if (body[j] === "}") d--;
          else if (body[j] === "," && d === 0) {
            alts.push(body.slice(start, j));
            start = j + 1;
          }
        }
        alts.push(body.slice(start));
        const out: string[] = [];
        for (const a of alts) {
          const sub = expandBraces(head + a + tail);
          if (sub === null) return null;
          out.push(...sub);
          if (out.length > MAX_EXPANSIONS) return null;
        }
        return out;
      }
    }
  }
  return [glob]; // no (balanced) braces left: the rest is literal for this check
}

/** Regex for one segment as a glob engine reads it: `\x` escapes, `[...]` classes, `?` any char.
 *  `*` never matches `.` or `..` entries (engines do not list them), so it is "empty or not starting with a dot". */
function climbSegmentRegex(seg: string): RegExp {
  let re = "";
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i] as string;
    if (ch === "\\" && i + 1 < seg.length) {
      const next = seg[++i] as string;
      re += SPECIAL.test(next) ? `\\${next}` : next;
    } else if (ch === "*") re += "(?:[^/.][^/]*)?";
    else if (ch === "?") re += "[^/]";
    else if (ch === "[") {
      const end = seg.indexOf("]", i + 2);
      if (end < 0) re += "\\[";
      else {
        const body = seg.slice(i + 1, end).replace(/^!/, "^");
        re += `[${body.replace(/\\/g, "\\\\")}]`;
        i = end;
      }
    } else re += SPECIAL.test(ch) ? `\\${ch}` : ch;
  }
  try {
    return new RegExp(`^${re}$`);
  } catch {
    return /^\.\.$|[\s\S]*/; // unparseable class: fail closed (matches "..")
  }
}

/** Could this glob (or the part after its static prefix) walk up a directory with `..` in any engine syntax?
 *  Extglobs (`@(..)`, `+(.)`, `|`) are not supported and count as climbing (fail closed). */
export function globMayClimb(glob: string): boolean {
  if (/[()|]/.test(glob)) return true;
  const expanded = expandBraces(glob);
  if (expanded === null) return true;
  for (const e of expanded) {
    // Read `\` both as an escape (posix engines) and as a separator (Windows paths).
    const asEscape = e.split("/");
    const asSep = e.split(/[\\/]/);
    for (const seg of [...asEscape, ...asSep]) {
      if (seg.length === 0) continue;
      if (seg.includes("..") || climbSegmentRegex(seg).test("..")) return true;
    }
  }
  return false;
}
