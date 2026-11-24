// T08: parsing the would-be content of a state file (spec section 4 State row, 3.3 docs).
// - Docs: YAML frontmatter (the first `---` block) parsed with a locked-down yaml 2.x config.
// - Struct state: the whole file as strict JSON.
// Anything that cannot be parsed safely is a failure (the hook denies it): no anchors or aliases (so no
// billion-laughs expansion), no merge keys, no custom tags, no duplicate keys, no `__proto__` keys.
import { isAlias, isMap, isNode, isScalar, isSeq, type Node, parseDocument } from "yaml";

export type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

const fail = <T>(reason: string): Parsed<T> => ({ ok: false, reason });

const BOM = String.fromCodePoint(0xfeff);
const FENCE = "---";
const CORE_TAG = "tag:yaml.org,2002:";
/**
 * Hard limits checked before the YAML parser runs: parsing is synchronous (no hook timeout can stop it) and
 * costs about 10 us per line, so these keep the worst case near one second.
 */
export const MAX_FRONTMATTER_CHARS = 1024 * 1024;
export const MAX_FRONTMATTER_LINES = 100_000;

/** Next line of `text` from `pos` without its CR/LF, plus where the line after it starts (-1 at the end). */
function lineAt(text: string, pos: number): { line: string; next: number } {
  const nl = text.indexOf("\n", pos);
  const raw = nl < 0 ? text.slice(pos) : text.slice(pos, nl);
  return { line: raw.endsWith("\r") ? raw.slice(0, -1) : raw, next: nl < 0 ? -1 : nl + 1 };
}

/**
 * The YAML text of the frontmatter: the file (after one optional BOM) must start with a `---` line, and the
 * block ends at the next line that is exactly `---`. Lines are re-joined with LF so CR never leaks into values.
 */
export function splitFrontmatter(content: string): Parsed<string> {
  const text = content.startsWith(BOM) ? content.slice(1) : content;
  const first = lineAt(text, 0);
  if (first.line !== FENCE || first.next < 0) return fail("no YAML frontmatter: the file must start with a `---` line");
  const lines: string[] = [];
  let pos = first.next;
  while (pos >= 0 && pos <= text.length) {
    const { line, next } = lineAt(text, pos);
    if (line === FENCE) return { ok: true, value: lines.join("\n") };
    lines.push(line);
    if (next < 0) break;
    pos = next;
  }
  return fail("frontmatter is never closed by a `---` line");
}

/** Walks the parsed YAML nodes; returns a reason to refuse, or null. */
function checkNode(node: unknown, depth: number): string | null {
  if (depth > 200) return "YAML nested too deep";
  if (node === null || node === undefined) return null;
  if (isAlias(node)) return "YAML aliases (*name) are not allowed";
  if (!isNode(node)) return "unexpected YAML node";
  const n = node as Node;
  if (n.anchor) return "YAML anchors (&name) are not allowed";
  if (n.tag && !n.tag.startsWith(CORE_TAG)) return `YAML tag ${n.tag} is not allowed`;
  if (isScalar(n)) return null;
  if (isSeq(n)) {
    for (const item of n.items) {
      const r = checkNode(item, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (isMap(n)) {
    const seen = new Set<string>();
    for (const pair of n.items) {
      const key = pair.key;
      if (isAlias(key)) return "YAML aliases (*name) are not allowed";
      if (!isScalar(key)) return "YAML keys must be plain strings or numbers";
      if (key.anchor) return "YAML anchors (&name) are not allowed";
      if (key.tag && !key.tag.startsWith(CORE_TAG)) return `YAML tag ${key.tag} is not allowed`;
      const kv = key.value;
      if (typeof kv !== "string" && typeof kv !== "number") return "YAML keys must be plain strings or numbers";
      const k = String(kv);
      if (k === "<<") return "YAML merge keys (<<) are not allowed";
      if (k === "__proto__") return "the key __proto__ is not allowed";
      if (seen.has(k)) return `duplicate key: ${k}`;
      seen.add(k);
      const r = checkNode(pair.value, depth + 1);
      if (r) return r;
    }
    return null;
  }
  return "unexpected YAML node";
}

/** Parses one YAML mapping (YAML 1.2 core schema) with every hazardous feature refused. */
export function parseYamlSafe(src: string): Parsed<Record<string, unknown>> {
  if (src.length > MAX_FRONTMATTER_CHARS)
    return fail(`frontmatter is larger than ${MAX_FRONTMATTER_CHARS} characters (limit)`);
  let lines = 1;
  for (let i = src.indexOf("\n"); i >= 0; i = src.indexOf("\n", i + 1)) lines++;
  if (lines > MAX_FRONTMATTER_LINES) return fail(`frontmatter has more than ${MAX_FRONTMATTER_LINES} lines (limit)`);
  const doc = parseDocument(src, {
    version: "1.2",
    schema: "core",
    merge: false,
    uniqueKeys: false, // yaml's own check is pairwise (quadratic); checkNode does it with a Set per mapping
    strict: true,
    prettyErrors: false,
    customTags: [],
    keepSourceTokens: false,
  });
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem) return fail(`YAML error: ${problem.message.split("\n")[0]}`);
  if (!isMap(doc.contents)) return fail("frontmatter must be a YAML mapping (key: value lines)");
  const bad = checkNode(doc.contents, 0);
  if (bad) return fail(bad);
  const value: unknown = doc.toJS({ maxAliasCount: 0 });
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return fail("frontmatter must be a YAML mapping (key: value lines)");
  return { ok: true, value: value as Record<string, unknown> };
}

/** Returns a reason when a (syntactically valid) JSON text has duplicate or `__proto__` keys, else null. */
function checkJsonKeys(text: string): string | null {
  const stack: ({ keys: Set<string>; expectKey: boolean } | null)[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.expectKey) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (key === "__proto__") return "the key __proto__ is not allowed";
        if (top.keys.has(key)) return `duplicate key: ${key}`;
        top.keys.add(key);
        top.expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (c === "{") stack.push({ keys: new Set(), expectKey: true });
    else if (c === "[") stack.push(null);
    else if (c === "}" || c === "]") stack.pop();
    else if (c === ",") {
      const top = stack[stack.length - 1];
      if (top) top.expectKey = true;
    }
    i++;
  }
  return null;
}

/** Strict JSON (no JSON5, no YAML), with duplicate and `__proto__` keys refused. */
export function parseJsonSafe(content: string): Parsed<unknown> {
  const text = content.startsWith(BOM) ? content.slice(1) : content;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    return fail(`JSON syntax error: ${(e as Error).message}`);
  }
  const bad = checkJsonKeys(text);
  return bad ? fail(bad) : { ok: true, value };
}

export type StateKind = "doc" | "json";

function pointer(path: (string | number)[]): string {
  return path.length === 0 ? "/" : path.map((p) => `/${String(p).replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");
}

/**
 * JSON-pointer path of the first number that is NaN or +/-Infinity (YAML `.nan`/`.inf`, JSON `1e400`), or null.
 * They are not JSON data and Ajv's `number` accepts them. Iterative, so deep nesting cannot overflow the stack.
 */
interface Visit {
  v: unknown;
  key: string | number;
  parent: Visit | null;
}

export function findNonFinite(value: unknown): string | null {
  // Each entry links to its parent, so no path is copied per node (linear even for deep nesting).
  const stack: Visit[] = [{ v: value, key: "", parent: null }];
  while (stack.length > 0) {
    const cur = stack.pop() as Visit;
    const v = cur.v;
    if (typeof v === "number") {
      if (Number.isFinite(v)) continue;
      const path: (string | number)[] = [];
      for (let n: Visit | null = cur; n?.parent; n = n.parent) path.push(n.key);
      return pointer(path.reverse());
    }
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) stack.push({ v: v[i], key: i, parent: cur });
    } else if (typeof v === "object" && v !== null) {
      const keys = Object.keys(v);
      for (let i = keys.length - 1; i >= 0; i--) {
        const k = keys[i] as string;
        stack.push({ v: (v as Record<string, unknown>)[k], key: k, parent: cur });
      }
    }
  }
  return null;
}

/** The value a state file's schema checks: doc frontmatter, or the whole JSON file. */
export function parseState(kind: StateKind, content: string): Parsed<unknown> {
  let parsed: Parsed<unknown>;
  if (kind === "json") parsed = parseJsonSafe(content);
  else {
    const fm = splitFrontmatter(content);
    parsed = fm.ok ? parseYamlSafe(fm.value) : fm;
  }
  if (!parsed.ok) return parsed;
  const bad = findNonFinite(parsed.value);
  return bad === null ? parsed : fail(`${bad} must be a finite number (NaN and Infinity are not JSON data)`);
}

/**
 * Applies an Edit tool call in memory, literally (no `$&` replacement patterns). A CRLF file is matched with
 * LF line ends (old and new strings too), as Claude Code's Edit does; the line-ending style does not change
 * what the frontmatter parses to.
 */
export function applyEdit(current: string, oldStr: string, newStr: string, replaceAll: boolean): Parsed<string> {
  if (oldStr.length === 0) return fail("Edit old_string is empty");
  let text = current;
  let o = oldStr;
  let n = newStr;
  if (text.includes("\r\n")) {
    text = text.replace(/\r\n/g, "\n");
    o = o.replace(/\r\n/g, "\n");
    n = n.replace(/\r\n/g, "\n");
  }
  const first = text.indexOf(o);
  if (first < 0) return fail("Edit old_string not found in the file");
  if (replaceAll) return { ok: true, value: text.split(o).join(n) };
  if (text.indexOf(o, first + o.length) >= 0)
    return fail("Edit old_string is not unique in the file (use a longer string or replace_all)");
  return { ok: true, value: text.slice(0, first) + n + text.slice(first + o.length) };
}
