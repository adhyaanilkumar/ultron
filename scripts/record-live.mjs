// T32 (lesson LIVE-1): the opt-in recorder of real CLI messages. Never run by `npm test`.
//
//   npm run build
//   ULTRON_LIVE=1 node scripts/record-live.mjs [case ...]
//
// It makes at most 8 tiny live calls (the live smoke rule: haiku, 1 turn budget per case, an isolated temp folder
// without spaces, the plan login and no API key). The cap is on real query() calls, repairs included: every call
// goes through one meter and the 9th is refused. A billing variable stops the run before anything is created.
// Each call goes through ultron's own SessionManager + SdkDriver + buildOptions (from dist/), with query() teed so
// every raw SDK message is kept. The messages are scrubbed (scrub() below) and written to
// tests/fixtures/live/<case>.jsonl, but only a recording of exactly one call that shows everything its case is kept
// for (CASES below: the end subtype, the answer's shape, the denied tool): an empty, failed or repaired recording,
// or one without its case's point, never replaces a committed fixture, and the run exits non-zero. A throw from
// query() after the result is recorded as a last `{"type":"thrown","message":...}` line. Read every written file
// in full before committing it; the T32 scan test fails the build on a key, an e-mail or a home path.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LIVE_DIR = join(REPO, "tests", "fixtures", "live");
const PROGRAM = join(LIVE_DIR, "t32live.ult");
const NOTE = "# Garden\n\nTomatoes need sun. Water them in the morning. Pick them when they are red.\n";

/** The live smoke rule: at most this many real query() calls in one run, whatever makes them. */
export const LIVE_CALL_CAP = 8;

/**
 * The recorded cases (at most 8: the live smoke rule). Each is one call on a class of t32live.ult, and each says,
 * as data, what its recording must show to be kept (recordingProblem below checks all of it):
 * - `expect`: the result subtype the one call must end with;
 * - `output`: the shape of the result's `structured_output`: "object" (a plain object), "wrapped-array" or
 *   "wrapped-boolean" (the T30 wrapper `{"value": ...}` around a list or a bool); left out when the case has none;
 * - `denied`: a tool the call must have asked for (an assistant `tool_use` block, which is what the replay's hooks
 *   decide) and been refused (an entry of the result's `permission_denials`).
 */
export const CASES = Object.freeze([
  { name: "hello-summary", cls: "Summarizer", method: "summarize", args: "note", expect: "success", output: "object" },
  { name: "wrapped-list", cls: "Lister", method: "names", args: "none", expect: "success", output: "wrapped-array" },
  {
    name: "hook-denied",
    cls: "Prober",
    method: "flag",
    args: "none",
    expect: "success",
    output: "wrapped-boolean",
    denied: "ToolSearch",
  },
  { name: "error-max-turns", cls: "Short", method: "summarize", args: "note", expect: "error_max_turns" },
]);

// ------------------------------------------------------------------ the scrubber (pure)
//
// The model (round 2): a personal value is a list of WORDS (runs of letters and digits) with separators between
// them. Only the words are personal; the separators are whatever the writer made of them. So each value is matched
// as its words, every character plain or percent-encoded (any depth: %20, %2520), in any letter case, joined by ANY
// separator run: a backslash run of any length (JSON inside JSON), `/`, `:`, space, `-`, `_`, `+`, `.`, a percent
// escape (%20 %3A %5C), a backslash u or x escape, an HTML entity. One rule covers `C:\Users\Jane Q Doe`,
// `c:/users/jane q doe`, `file:///c%3A/Users/Jane%20Q%20Doe`, `C:%5CUsers%5CJane%20Q%20Doe`, the CLI's projects form
// `C--Users-Jane-Q-Doe`, `/mnt/c/Users/Jane Q Doe`, `Jane+Q+Doe` and `Jane_Q_Doe`: no list of spellings to keep up.
// Object keys are judged by their words as well (`session_id` = `sessionId` = `Session-ID`), and an array's items
// are judged under the array's key.
//
// Round 3: a personal value is matched only as WHOLE words. A match must start where a word starts (the start of
// the text, after a character that is no letter or digit, or after an escape such as %20 or a backslash n) and
// end where a word ends, so user `Ken` never matches inside `tokens` and `Tom` never inside `Tomatoes`. And the
// rules differ by how sure the position is:
// - STRUCTURAL rules need more than the name: a path (drive or root, folders, separators), an e-mail, a key, a
//   session id, an 8.3 short name (`JANEQD~1`). They apply everywhere, object keys included.
// - The BARE user-name rule has only the name to go on, so it applies to free text only. It skips (a) object keys
//   that are identifiers (`input_tokens`, `max_tokens`, `claude-haiku-5-5`: protocol names; a key with any other
//   character, such as a space or a slash, is data and is scrubbed) and (b) the protocol's fixed vocabulary: an
//   identifier-shaped value of `type`, `subtype`, `role`, `stop_reason`, `terminal_reason`, `tool_name`, `tools`,
//   `model`, `status`, `permission_mode`, and a tool_use block's `name`. So user `Max` leaves `error_max_turns` and
//   `max_tokens` alone.
// Known limits, on purpose: a short user name that is also an ordinary word (`Max`, `Put`) is still replaced where
// it stands as a whole word in free text (`high|max|ultra` becomes `high|<USER>|ultra`); a user name glued to other
// letters or digits (`TomSmith`, `tom2`) or used alone as an identifier key or as a vocabulary value is kept. Read
// every new recording in full before committing it.

const FIXED_TIME = "2000-01-01T00:00:00.000Z";
/** A percent sign as written at any encoding depth: `%`, `%25`, `%2525`. */
const PCT = "%(?:25)*";
const HEX2 = "[0-9A-Fa-f]{2}";
/** One separator unit between two words of a personal value (never `<` or `>`: a placeholder is not crossed). */
const SEP_UNIT = `(?:${PCT}${HEX2}|\\\\+[uUx][0-9A-Fa-f]{2,4}|&#?[A-Za-z0-9]{1,8};|[^\\p{L}\\p{N}%<>])`;
/** A path separator in any written form: a backslash run, a slash, or either percent-encoded. */
const SLASH = `(?:\\\\+|\\/|${PCT}(?:5[Cc]|2[Ff]))`;
const COLON = `(?::|${PCT}3[Aa])`;
const AT = `(?:@|${PCT}40)`;
const EMAIL = new RegExp(`[A-Za-z0-9._%+-]+${AT}[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.[A-Za-z]{2,}`, "g");
const API_KEY = /sk-ant-[A-Za-z0-9_-]*/g;
/** Any other Windows home folder (`X:\Users\name` in every separator form above, 8.3 names included). */
const WIN_HOME = new RegExp(
  `[A-Za-z]${COLON}${SLASH}+Users${SLASH}+(?:(?!${SLASH})[^"<>\\s])(?:(?!${SLASH})[^"<>])*`,
  "gi",
);
const POSIX_HOME = new RegExp(`(^|[^A-Za-z0-9.])${SLASH}(?:home|Users)${SLASH}(?:(?!${SLASH})[^"<>\\s])+`, "g");
const SHORT_NAME = /[A-Za-z0-9]{1,6}~[0-9](?=[\\/%])/g;
/** A word starts here: the start, after a non-letter/digit, or after an escape (%20, backslash u/x/n/t...). */
const WORD_START = `(?<=^|[^\\p{L}\\p{N}]|${PCT}${HEX2}|\\\\+[uU][0-9A-Fa-f]{4}|\\\\+x${HEX2}|\\\\+[nrtbfv0])`;
/** A word ends here: no letter or digit follows. */
const WORD_END = "(?![\\p{L}\\p{N}])";
/** A key that is a protocol name, not data: the bare user-name rule leaves it alone. */
const IDENTIFIER_KEY = /^[A-Za-z0-9_$.-]+$/;
/** A value shaped like protocol vocabulary (`error_max_turns`, `claude-haiku-5-5`, `mcp__x__y`). */
const VOCABULARY_VALUE = /^[A-Za-z0-9_.:-]+$/;
/** Keys (their words run together) whose values are fixed protocol vocabulary. */
const VOCABULARY_KEYS = new Set([
  "type",
  "subtype",
  "role",
  "stopreason",
  "terminalreason",
  "toolname",
  "tools",
  "model",
  "status",
  "permissionmode",
]);
/** What scrub() writes; a second scrub must not read one as a name (user `user` and `<USER>`). */
const PLACEHOLDER_WORD = /^[A-Z]+$/;
/** The CLI's projects-folder name for any other home path, e.g. `C--Users-Jane-Q-Doe-proj`. */
const PROJECTS_HOME = /[A-Za-z]--Users-[^"\\/<>\s][^"\\/<>]*/g;

function isRecord(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** One character of a word: itself, or its UTF-8 percent-encoding at any depth. */
function charForm(ch) {
  const bytes = [...new TextEncoder().encode(ch)].map((b) => `${PCT}${b.toString(16).padStart(2, "0")}`).join("");
  return `(?:${escapeRe(ch)}|${bytes})`;
}

/**
 * The pattern source for a personal value in any written form, or undefined when it has under 3 letters and
 * digits (too short to tell from ordinary text). `joined: true` (a name) also matches the words run together;
 * a path needs a separator between two words. A path that starts at the root keeps its leading slash inside
 * the match. The match is whole words only: it starts at a word start and ends at a word end.
 */
function formsOf(value, { joined }) {
  const words = value.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.join("").length < 3) return undefined;
  const inner = words.map((w) => [...w].map(charForm).join("")).join(`${SEP_UNIT}${joined ? "{0,16}" : "{1,16}"}`);
  const body = `${WORD_START}${inner}${WORD_END}`;
  if (!/^[\\/]/.test(value)) return body;
  return `${SLASH}${words.length > 1 ? "?" : ""}${body}`; // one word alone (/tmp) is a path only with its slash
}

/**
 * The pattern source for the 8.3 short names Windows may give the folders of `values` (`Jane Q Doe` ->
 * `JANEQD~1`; after four clashes `JA1F3C~1`), as a token of their own, or undefined when no folder has two usable
 * characters. Windows drops spaces and dots, turns `+,;=[]` into `_`, keeps the first six characters and adds
 * `~N`; the clash form keeps two and adds four hex digits.
 */
function shortFormsOf(values) {
  const alts = new Set();
  for (const v of values) {
    for (const seg of v.split(/[\\/]+/)) {
      if (seg.includes(":")) continue; // a drive
      const base = seg.replace(/[\s.]/g, "").replace(/[+,;=[\]]/g, "_");
      if (base.length < 2) continue;
      alts.add(escapeRe(base.slice(0, 6)));
      alts.add(`${escapeRe(base.slice(0, 2))}[0-9A-Fa-f]{4}`);
    }
  }
  if (alts.size === 0) return undefined;
  return `${WORD_START}(?:${[...alts].join("|")})~[0-9]+${WORD_END}`;
}

/**
 * True when a string value under `key` (in the object `parent`) is the protocol's fixed vocabulary: message and
 * result types and subtypes, roles, stop reasons, model and tool names. The bare user-name rule skips it.
 */
function isVocabulary(value, key, parent) {
  if (key === undefined || !VOCABULARY_VALUE.test(value)) return false;
  const joined = keyWords(key).join("");
  if (VOCABULARY_KEYS.has(joined)) return true;
  return joined === "name" && isRecord(parent) && typeof parent.type === "string" && /tool_use$/.test(parent.type);
}

/** A key's words, lower case: `session_id`, `sessionId` and `Session-ID` are all `["session", "id"]`. */
function keyWords(key) {
  const spaced = key.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2").replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2");
  return spaced.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** What a key says about its value, whatever the key's case or style. */
function keyKind(key) {
  if (key === undefined) return {};
  const w = keyWords(key);
  const joined = w.join("");
  const last = w[w.length - 1];
  const stamp = joined === "timestamp" || (w.length > 1 && last === "at");
  return {
    sessionId: joined === "sessionid",
    signature: joined === "signature",
    /** A time: a string becomes the fixed time. */
    stamp,
    /** Cost and timing numbers: set to 0. */
    zero: stamp || last === "ms" || joined === "utilization" || w.some((x) => x === "cost" || x === "duration"),
  };
}

function collectSessionIds(v, ids, key) {
  if (typeof v === "string") {
    if (keyKind(key).sessionId && v !== "" && !ids.has(v)) ids.set(v, `session-${ids.size + 1}`);
  } else if (Array.isArray(v)) for (const x of v) collectSessionIds(x, ids, key);
  else if (isRecord(v)) for (const [k, x] of Object.entries(v)) collectSessionIds(x, ids, k);
}

function collectInitCwds(messages) {
  const out = [];
  for (const m of messages) {
    if (isRecord(m) && m.type === "system" && m.subtype === "init" && typeof m.cwd === "string" && m.cwd !== "") {
      out.push(m.cwd);
    }
  }
  return out;
}

/**
 * Removes personal values from recorded SDK messages, at any depth, in strings and object keys: session ids (one
 * stable `session-N` per id, under any spelling of the key), the init message's cwd (`<CWD>`), `ctx.named` paths
 * (placeholder -> path), `ctx.paths` (`<PATH>`), the home folder (`<HOME>`) and the user name (`<USER>`) in every
 * written form (see the model above), any other home folder, e-mails (also with an encoded `@`) and `sk-ant-`
 * keys. Cost and timing numbers become 0, timestamps a fixed time; an array's items count under the array's key.
 * Everything else is kept. Pure: the input is not changed.
 * @param {unknown[]} messages
 * @param {{home: string, user: string, paths?: string[], named?: Record<string, string>}} ctx
 * @returns {unknown[]}
 */
export function scrub(messages, ctx) {
  const ids = new Map();
  collectSessionIds(messages, ids, undefined);
  /** [path, placeholder], longest path first so a path inside another is not cut short. */
  const paths = [];
  const addPath = (p, ph) => {
    // A value holding < or > is a placeholder from an earlier scrub, not a path: scrubbing twice changes nothing.
    if (typeof p === "string" && p !== "" && !/[<>]/.test(p)) paths.push([p, ph]);
  };
  for (const c of collectInitCwds(messages)) addPath(c, "<CWD>");
  for (const [ph, p] of Object.entries(ctx.named ?? {})) addPath(p, ph);
  for (const p of ctx.paths ?? []) addPath(p, "<PATH>");
  addPath(ctx.home, "<HOME>");
  paths.sort((a, b) => b[0].length - a[0].length);
  const pathRes = [];
  for (const [p, ph] of paths) {
    const src = formsOf(p, { joined: false });
    if (src !== undefined) pathRes.push([new RegExp(src, "giu"), ph]);
  }
  const userSrc = typeof ctx.user === "string" ? formsOf(ctx.user, { joined: true }) : undefined;
  const userRe = userSrc === undefined ? undefined : new RegExp(userSrc, "giu");
  const idList = [...ids.entries()].sort((a, b) => b[0].length - a[0].length);
  const shortSrc = shortFormsOf([ctx.home, ctx.user].filter((x) => typeof x === "string" && !/[<>]/.test(x)));
  const shortRe = shortSrc === undefined ? undefined : new RegExp(shortSrc, "giu");
  /** `<USER>` itself is not a name (user `user`): a placeholder scrub() wrote is kept as it is. */
  const userOrKept = (m, at, whole) =>
    PLACEHOLDER_WORD.test(m) && whole[at - 1] === "<" && whole[at + m.length] === ">" ? m : "<USER>";

  /** `bare`: also apply the bare user-name rule (free text only; see the model above). */
  const text = (s, bare) => {
    let out = s;
    for (const [id, ph] of idList) if (id !== ph) out = out.split(id).join(ph);
    for (const [re, ph] of pathRes) out = out.replace(re, ph);
    out = out.replace(API_KEY, "<KEY>").replace(EMAIL, "<EMAIL>");
    out = out.replace(WIN_HOME, "<HOME>").replace(POSIX_HOME, "$1<HOME>");
    out = out.replace(PROJECTS_HOME, "<PROJECT>").replace(SHORT_NAME, "<SHORT>");
    if (shortRe) out = out.replace(shortRe, "<SHORT>");
    if (bare && userRe) out = out.replace(userRe, userOrKept);
    return out;
  };

  const walk = (v, key, parent) => {
    if (typeof v === "string") {
      const kind = keyKind(key);
      if (kind.stamp) return FIXED_TIME;
      if (kind.signature) return "<SIGNATURE>";
      return text(v, !isVocabulary(v, key, parent));
    }
    if (typeof v === "number") return keyKind(key).zero ? 0 : v;
    if (Array.isArray(v)) return v.map((x) => walk(x, key, parent)); // the items count under the array's key
    if (isRecord(v)) {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k, !IDENTIFIER_KEY.test(k)), walk(x, k, v)]));
    }
    return v;
  };
  return messages.map((m) => walk(m, undefined, undefined));
}

// ------------------------------------------------------------------ the call meter and the keep rule (pure)

/** Thrown in place of the call that would pass the cap; no query() is made for it. */
export class LiveCapError extends Error {
  constructor(cap) {
    super(`record-live: refusing live call ${cap + 1}: the cap is ${cap} query() calls in one run`);
    this.name = "LiveCapError";
  }
}

/**
 * Wraps the real query() so every call is counted where it is made: repairs, resumes and retries count as much as
 * a case's first call. The call past `cap` throws LiveCapError before query() is reached, and so does every call
 * after it.
 * @template {(args: any) => any} Q
 * @param {Q} query
 * @param {number} [cap]
 * @returns {{ query: Q, calls: () => number, refused: () => boolean }}
 */
export function meterCalls(query, cap = LIVE_CALL_CAP) {
  let calls = 0;
  let refused = false;
  const metered = (args) => {
    if (calls >= cap) {
      refused = true;
      throw new LiveCapError(cap);
    }
    calls++;
    return query(args);
  };
  return { query: /** @type {Q} */ (metered), calls: () => calls, refused: () => refused };
}

/**
 * Why a case's raw messages must NOT be written over its fixture, or undefined when they may. A fixture is one
 * real call that shows everything its case is kept for, read from the case's own data (see CASES): the end
 * subtype (`expect`), the answer's shape (`output`) and the denied tool (`denied`). Anything else (no call, a
 * refused or repaired call, no result, another subtype, an answer of another shape, no denial) is a failed
 * recording: it would silently lose what the fixture is there to replay.
 * @param {{ expect: string, output?: string, denied?: string }} c
 * @param {unknown[]} messages
 * @param {number} calls the query() calls this case made
 * @returns {string | undefined}
 */
export function recordingProblem(c, messages, calls) {
  if (calls !== 1) return `made ${calls} query() calls, not 1`;
  const results = messages.filter((m) => isRecord(m) && m.type === "result");
  if (results.length !== 1) return `has ${results.length} result messages, not 1`;
  const result = results[0];
  if (result.subtype !== c.expect) return `ended as ${String(result.subtype)}, not ${c.expect}`;
  if (c.expect === "success" && result.is_error === true) return "ended on an API error";
  if (c.output !== undefined) {
    const check = OUTPUT_SHAPES[c.output];
    if (check === undefined) return `the case asks for an unknown output shape ${JSON.stringify(c.output)}`;
    if (!check(result.structured_output)) return `its structured_output is not ${c.output}`;
  }
  if (c.denied !== undefined) {
    const denials = Array.isArray(result.permission_denials) ? result.permission_denials : [];
    if (!denials.some((d) => isRecord(d) && d.tool_name === c.denied)) {
      return `its result has no permission denial for ${c.denied}`;
    }
    if (!toolUseNames(messages).includes(c.denied)) return `no assistant message asks for ${c.denied}`;
  }
  return undefined;
}

/** A T30 wrapper: exactly `{"value": ...}`. */
function isWrapped(v) {
  return isRecord(v) && Object.keys(v).length === 1 && "value" in v;
}

/** The `output` shapes a case may ask of its result's `structured_output`. */
const OUTPUT_SHAPES = {
  object: (v) => isRecord(v),
  "wrapped-array": (v) => isWrapped(v) && Array.isArray(v.value),
  "wrapped-boolean": (v) => isWrapped(v) && typeof v.value === "boolean",
};

/** The tool names of every `tool_use` block in the assistant messages. */
function toolUseNames(messages) {
  const names = [];
  for (const m of messages) {
    if (!isRecord(m) || m.type !== "assistant" || !isRecord(m.message)) continue;
    const content = Array.isArray(m.message.content) ? m.message.content : [];
    for (const b of content) if (isRecord(b) && b.type === "tool_use" && typeof b.name === "string") names.push(b.name);
  }
  return names;
}

// ------------------------------------------------------------------ the live run (opt-in)

async function main(argv) {
  if (process.env.ULTRON_LIVE !== "1") {
    process.stderr.write(
      `record-live: refusing to make live calls. Set ULTRON_LIVE=1 to record (at most ${LIVE_CALL_CAP} tiny calls on the plan login, haiku, no API key).\n`,
    );
    return 2;
  }
  const wanted = argv.length > 0 ? CASES.filter((c) => argv.includes(c.name)) : [...CASES];
  if (wanted.length === 0 || wanted.length > LIVE_CALL_CAP) {
    process.stderr.write(`record-live: pick 1 to ${LIVE_CALL_CAP} of: ${CASES.map((c) => c.name).join(", ")}\n`);
    return 2;
  }
  const dist = (p) => import(pathToFileURL(join(REPO, "dist", ...p.split("/"))).href);
  // The billing check comes first: before the SDK is loaded, a folder is made or a fixture is touched. It is the
  // CLI's own first-run check (credentials set, provider switches on or unclear); names only, never a value.
  const { billingVars } = await dist("cli/setup.js");
  const billing = billingVars(undefined, process.platform, "sdk");
  const blocked = [...new Set([...billing.set, ...billing.unclear])];
  if (blocked.length > 0) {
    process.stderr.write(
      `record-live: refusing to record: ${blocked.join(", ")} would bill per call (or cannot be read as off). Unset ${blocked.length === 1 ? "it" : "them"}; nothing was called or written.\n`,
    );
    return 2;
  }
  const { loadProject } = await dist("cli/project.js");
  const { loadFacts } = await dist("facts.js");
  const { SdkDriver, SessionManager } = await dist("session/index.js");
  const meter = meterCalls((await import("@anthropic-ai/claude-agent-sdk")).query);

  const base = process.env.ULTRON_LIVE_DIR ?? tmpdir();
  const root = mkdtempSync(join(base, "ultron-live-"));
  if (/\s/.test(root)) {
    rmSync(root, { recursive: true, force: true });
    process.stderr.write(
      `record-live: the temp folder ${root} has a space; set ULTRON_LIVE_DIR to a folder without one\n`,
    );
    return 2;
  }
  let failed = 0;
  try {
    const loaded = await loadProject(REPO, PROGRAM);
    if (!loaded.built) throw new Error(`t32live.ult did not build: ${JSON.stringify(loaded.errors)}`);
    const built = loaded.built;
    const workspace = join(root, "ws");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "note.md"), NOTE, "utf8");
    for (const c of wanted) {
      const ir = built.classes[c.cls];
      if (!ir) throw new Error(`t32live.ult has no class ${c.cls}`);
      const objectDir = join(root, ".agents", c.cls, "o1");
      for (const a of ["public", "protected", "private"]) mkdirSync(join(objectDir, a), { recursive: true });
      writeFileSync(
        join(objectDir, "object.json"),
        `${JSON.stringify({ class: ir.name, package: ir.package, classChain: ir.chain, args: {} })}\n`,
        "utf8",
      );
      const messages = [];
      const callsBefore = meter.calls();
      const teed = (args) => {
        const stream = meter.query(args);
        return (async function* () {
          try {
            for await (const m of stream) {
              messages.push(m);
              yield m;
            }
          } catch (e) {
            messages.push({ type: "thrown", message: e instanceof Error ? e.message : String(e) });
            throw e;
          }
        })();
      };
      const manager = new SessionManager({
        driver: new SdkDriver({ query: teed }),
        classes: built.classes,
        schemas: built.schemas,
        projectRoot: root,
        workspaceRoot: workspace,
        facts: loadFacts(),
        log: (l) => process.stdout.write(`  log ${l}\n`),
      });
      const args = c.args === "note" ? { path: pathToFileURL(join(workspace, "note.md")).href } : {};
      let outcome;
      try {
        const r = await manager.call({ objectDir, className: c.cls, method: c.method, args });
        outcome = `ok ${r.subtype}`;
      } catch (e) {
        outcome = `error ${e instanceof Error ? e.message : String(e)}`;
      }
      const file = join(LIVE_DIR, `${c.name}.jsonl`);
      const problem = meter.refused()
        ? `the ${LIVE_CALL_CAP}-call cap was reached`
        : recordingProblem(c, messages, meter.calls() - callsBefore);
      if (problem !== undefined) {
        // A failed recording never replaces a fixture, and no further call is spent after it.
        failed++;
        process.stderr.write(`${c.name}: NOT written (${problem}); ${outcome}; ${file} is unchanged\n`);
        break;
      }
      const clean = scrub(messages, {
        home: homedir(),
        user: userInfo().username,
        named: { "<CWD>": objectDir, "<ROOT>": root, "<REPO>": REPO },
      });
      writeFileSync(file, `${clean.map((m) => JSON.stringify(m)).join("\n")}\n`, "utf8");
      process.stdout.write(`${c.name}: ${outcome}; ${messages.length} messages -> ${file}\n`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  process.stdout.write(`record-live: ${meter.calls()} of at most ${LIVE_CALL_CAP} live calls made.\n`);
  if (failed > 0) {
    process.stderr.write("record-live: stopped at a failed recording; the cases after it were not run.\n");
    return 1;
  }
  process.stdout.write("record-live: done. Read every written file in full, then run the T32 tests.\n");
  return 0;
}

const fold = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
const invoked =
  process.argv[1] !== undefined && fold(resolve(process.argv[1])) === fold(fileURLToPath(import.meta.url));
if (invoked) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      process.stderr.write(`record-live: ${e instanceof Error ? e.stack : String(e)}\n`);
      process.exitCode = 1;
    },
  );
}
