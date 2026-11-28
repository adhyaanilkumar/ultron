// T37a tester helper: the pre-publish personal-data scan (T37 "Pre-publish scan"). Not a test file.
//
// scanEntry(path, bytes) checks one shipped file: its path (a `.local.md` note, `.env`, anything under `.agents/`
// or `.ultron/`, a `*.log`) and its bytes. The bytes are read four ways so a hit cannot hide in an encoding:
//   latin1     every byte as one char: binary safe, ASCII patterns match inside any binary file
//   utf16le    at byte offset 0 and 1: wide strings in a binary or a UTF-16 text file
//   urldecoded %XX sequences decoded (C%3A%5CUsers%5C..., name%40host)
// Patterns are case-insensitive. Out of scope (owner brief): a value split across lines, base64-wrapped text.
//
// scanTree(dir) scans every file under a folder (nested at any depth); readTarball(tgz) lists every file of an npm
// tarball (gzip + ustar, pax and GNU long names) with its bytes, so a tarball is scanned file by file.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { gunzipSync } from "node:zlib";

export interface Finding {
  file: string;
  rule: string;
  match: string;
  view: string;
}

/** Placeholder names a doc or the code may use in a home path (`/home/you/...`); compared lowercased. */
export const HOME_NAME_ALLOW = new Set([
  "you",
  "me",
  "user",
  "username",
  "name",
  "someone",
  "public",
  "default",
  "runner",
  "example",
]);
/** Placeholder Jira sites: the facts.yaml placeholder (T37a criterion 4) and doc forms. */
export const SITE_ALLOW = new Set(["example", "your-site", "yoursite", "your-org", "your-company", "mycompany"]);
/** E-mail domains reserved for examples (RFC 2606 / 6761). */
const EMAIL_DOMAIN_OK = /(^|\.)(example\.(com|org|net)|example|test|invalid|localhost)$/i;

/** A name char run in a path segment (stops at separators, quotes, brackets, wildcards and whitespace). */
const SEG = String.raw`[^\\/\s"'\x60<>*?|:;,()\[\]{}]+`;

interface Rule {
  name: string;
  re: RegExp;
  /** True when this match is a reviewed placeholder. */
  ok?: (m: RegExpExecArray) => boolean;
}

const placeholderName = (n: string) => /^[%$<{.~*]/.test(n) || HOME_NAME_ALLOW.has(n.toLowerCase());

export const RULES: readonly Rule[] = [
  { name: "jira site (owner)", re: /adhyasworkspace/gi },
  {
    name: "atlassian host",
    re: /(?<![a-z0-9-])([a-z0-9][a-z0-9-]*)\.atlassian\.net/gi,
    ok: (m) => SITE_ALLOW.has(String(m[1]).toLowerCase()),
  },
  {
    name: "e-mail address",
    re: /[a-z0-9._%+-]+@((?:[a-z0-9-]+\.)+[a-z]{2,})(?![a-z0-9-])/gi,
    ok: (m) => EMAIL_DOMAIN_OK.test(String(m[1])),
  },
  { name: "owner name (adhya)", re: /adhya/gi },
  { name: "owner name (anil kumar)", re: /anil[\s._-]*kumar/gi },
  { name: "windows user folder (8.3)", re: /aniLKU~1/gi },
  {
    name: "windows home path",
    re: new RegExp(String.raw`[a-z]:(?:\\|/)+users(?:\\|/)+(${SEG})`, "gi"),
    ok: (m) => placeholderName(String(m[1])),
  },
  {
    name: "posix home path",
    re: new RegExp(String.raw`(?<![a-z0-9._-])/(?:users|home)/(${SEG})`, "gi"),
    ok: (m) => placeholderName(String(m[1])),
  },
  { name: "anthropic key", re: /sk-ant-[a-z0-9_-]{8,}/gi },
  { name: "github token", re: /\bgh[pousr]_[a-z0-9]{20,}|github_pat_\w{20,}/gi },
  { name: "slack token", re: /\bxox[abposr]-[a-z0-9-]{8,}/gi },
  { name: "aws access key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "private key", re: /-----BEGIN [A-Z ]*PRIVATE KEY/g },
  {
    name: "token-like secret",
    re: /\b(?:bearer|token|secret|api[_-]?key|password|passwd)\b["'\s:=]{1,6}(?:bearer\s+)?[a-z0-9+/_-]{32,}={0,2}/gi,
  },
];

/** Path rules: a shipped file must never be one of these. `rel` is a posix path. */
export function pathProblems(rel: string): string[] {
  const out: string[] = [];
  const parts = rel.split("/");
  const base = parts[parts.length - 1] ?? "";
  if (/\.local\.md$/i.test(base)) out.push(".local.md note");
  if (/^\.env(\..*)?$/i.test(base)) out.push(".env file");
  if (parts.slice(0, -1).some((p) => p.toLowerCase() === ".agents")) out.push(".agents/ folder");
  if (parts.slice(0, -1).some((p) => p.toLowerCase() === ".ultron")) out.push(".ultron/ folder");
  if (/\.log$/i.test(base)) out.push("*.log file");
  return out;
}

function urlDecoded(s: string): string {
  return s.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)));
}

/** The text views of one file's bytes. */
export function views(bytes: Buffer): [string, string][] {
  const latin1 = bytes.toString("latin1");
  const out: [string, string][] = [["latin1", latin1]];
  out.push(["utf16le", bytes.toString("utf16le")]);
  if (bytes.length > 1) out.push(["utf16le+1", bytes.subarray(1).toString("utf16le")]);
  if (/%[0-9a-f]{2}/i.test(latin1)) out.push(["urldecoded", urlDecoded(latin1)]);
  return out;
}

/** Every finding in one shipped file. */
export function scanEntry(rel: string, bytes: Buffer): Finding[] {
  const file = rel.split("\\").join("/");
  const found: Finding[] = pathProblems(file).map((rule) => ({ file, rule, match: file, view: "path" }));
  const seen = new Set<string>();
  for (const [view, text] of views(bytes)) {
    for (const r of RULES) {
      r.re.lastIndex = 0;
      for (const m of text.matchAll(r.re)) {
        if (r.ok?.(m)) continue;
        const key = `${r.name}\0${m[0].toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        found.push({ file, rule: r.name, match: m[0].slice(0, 80), view });
      }
    }
  }
  return found;
}

/** Every file under `dir` (posix paths relative to it), nested at any depth. */
export function treeFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(relative(dir, p).split(sep).join("/"));
    }
  };
  walk(dir);
  return out.sort();
}

export function scanTree(dir: string): Finding[] {
  return treeFiles(dir).flatMap((rel) => scanEntry(rel, readFileSync(join(dir, ...rel.split("/")))));
}

export interface TarFile {
  path: string;
  data: Buffer;
}

const cstr = (b: Buffer) => {
  const z = b.indexOf(0);
  return (z < 0 ? b : b.subarray(0, z)).toString("utf8");
};

/** Every regular file of a .tgz (npm's gzip + ustar), with pax `path=` and GNU `L` long names honoured. */
export function readTarball(bytes: Buffer): TarFile[] {
  const tar = gunzipSync(bytes);
  const files: TarFile[] = [];
  let off = 0;
  let longName: string | undefined;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const name = cstr(h.subarray(0, 100));
    const size = Number.parseInt(cstr(h.subarray(124, 136)).trim() || "0", 8);
    const type = String.fromCharCode(h[156] ?? 0);
    const prefix = h.subarray(257, 263).toString("latin1").startsWith("ustar") ? cstr(h.subarray(345, 500)) : "";
    const body = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"));
      if (m) longName = m[1];
      continue;
    }
    if (type === "L") {
      longName = cstr(body);
      continue;
    }
    if (type === "g") continue;
    const path = longName ?? (prefix !== "" ? `${prefix}/${name}` : name);
    longName = undefined;
    if (type === "0" || type === "\0" || type === "7") files.push({ path, data: Buffer.from(body) });
  }
  return files;
}

export function scanTarball(bytes: Buffer): Finding[] {
  return readTarball(bytes).flatMap((f) => scanEntry(f.path.replace(/^package\//, ""), f.data));
}

export const formatFindings = (fs: Finding[]) => fs.map((f) => `${f.file}\t${f.rule}\t${f.match}\t(${f.view})`);
