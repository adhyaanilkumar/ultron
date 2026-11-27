// T32 (lesson LIVE-1): the opt-in recorder of real CLI messages. Never run by `npm test`.
//
//   npm run build
//   ULTRON_LIVE=1 node scripts/record-live.mjs [case ...]
//
// It makes at most 8 tiny live calls (the live smoke rule: haiku, 1 turn budget per case, an isolated temp folder
// without spaces, the plan login and no API key: SdkDriver's Max-plan check runs before every call). Each call goes
// through ultron's own SessionManager + SdkDriver + buildOptions (from dist/), with query() teed so every raw SDK
// message is kept. The messages are scrubbed (scrub() below) and written to tests/fixtures/live/<case>.jsonl. A
// throw from query() after the result is recorded as a last `{"type":"thrown","message":...}` line. Read every
// written file in full before committing it; the T32 scan test fails the build on a key, an e-mail or a home path.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LIVE_DIR = join(REPO, "tests", "fixtures", "live");
const PROGRAM = join(LIVE_DIR, "t32live.ult");
const NOTE = "# Garden\n\nTomatoes need sun. Water them in the morning. Pick them when they are red.\n";

/** The recorded cases (at most 8: the live smoke rule). Each is one call on a class of t32live.ult. */
export const CASES = Object.freeze([
  { name: "hello-summary", cls: "Summarizer", method: "summarize", args: "note" },
  { name: "wrapped-list", cls: "Lister", method: "names", args: "none" },
  { name: "hook-denied", cls: "Prober", method: "flag", args: "none" },
  { name: "error-max-turns", cls: "Short", method: "summarize", args: "note" },
]);

// ------------------------------------------------------------------ the scrubber (pure)

const FIXED_TIME = "2000-01-01T00:00:00.000Z";
/** Cost and timing numbers: set to 0. */
const ZERO_KEYS = new Set(["total_cost_usd", "costUSD", "duration_ms", "duration_api_ms", "resetsAt", "utilization"]);
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const API_KEY = /sk-ant-[A-Za-z0-9_-]*/g;
/** Any Windows home folder (`C:\Users\x`, `c:/users/x`, `C:\\Users\\x`, 8.3 names included). */
const WIN_HOME = /[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)[^\\/"<>\s][^\\/"<>]*/gi;
const POSIX_HOME = /(^|[^A-Za-z0-9.])\/(?:home|Users)\/[^/"<>\s]+/g;
const SHORT_NAME = /[A-Za-z0-9]{1,6}~[0-9](?=[\\/])/g;
/** The CLI's projects-folder name for a home path, e.g. `C--Users-Jane-Q-Doe-proj`. */
const PROJECTS_HOME = /[A-Za-z]--Users-[^"\\/<>\s][^"\\/<>]*/g;

function isRecord(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Every written form of an absolute path: as is, forward slashes, doubled backslashes, %20, the projects dash form. */
function pathForms(p) {
  const fwd = p.replace(/\\/g, "/");
  const forms = [p, fwd, p.replace(/\\/g, "\\\\"), fwd.replace(/ /g, "%20"), p.replace(/[^A-Za-z0-9]/g, "-")];
  return [...new Set(forms)].filter((f) => f.length > 3);
}

function collectSessionIds(v, ids) {
  if (Array.isArray(v)) for (const x of v) collectSessionIds(x, ids);
  else if (isRecord(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (k === "session_id" && typeof x === "string" && x !== "" && !ids.has(x)) ids.set(x, `session-${ids.size + 1}`);
      collectSessionIds(x, ids);
    }
  }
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
 * stable `session-N` per id), the init message's cwd (`<CWD>`), `ctx.named` paths (placeholder -> path),
 * `ctx.paths` (`<PATH>`), the home folder (`<HOME>`, any written form or case, and any other home folder), the
 * user name (`<USER>`, also dashed), e-mails and `sk-ant-` keys. Cost and timing numbers become 0, timestamps a
 * fixed time. Everything else is kept. Pure: the input is not changed.
 * @param {unknown[]} messages
 * @param {{home: string, user: string, paths?: string[], named?: Record<string, string>}} ctx
 * @returns {unknown[]}
 */
export function scrub(messages, ctx) {
  const ids = new Map();
  collectSessionIds(messages, ids);
  /** [pattern, replacement], longest literal first so a path inside another is not cut short. */
  const literals = [];
  const addPath = (p, ph) => {
    if (typeof p === "string" && p !== "") for (const f of pathForms(p)) literals.push([f, ph]);
  };
  for (const c of collectInitCwds(messages)) addPath(c, "<CWD>");
  for (const [ph, p] of Object.entries(ctx.named ?? {})) addPath(p, ph);
  for (const p of ctx.paths ?? []) addPath(p, "<PATH>");
  addPath(ctx.home, "<HOME>");
  literals.sort((a, b) => b[0].length - a[0].length);
  const pathRes = literals.map(([f, ph]) => [new RegExp(escapeRe(f), "gi"), ph]);
  const users = [ctx.user, ctx.user.replace(/\s+/g, "-")].filter((u) => typeof u === "string" && u.length >= 3);
  const userRes = [...new Set(users)].map((u) => new RegExp(escapeRe(u), "gi"));
  const idList = [...ids.entries()].sort((a, b) => b[0].length - a[0].length);

  const text = (s) => {
    let out = s;
    for (const [id, ph] of idList) if (id !== ph) out = out.split(id).join(ph);
    for (const [re, ph] of pathRes) out = out.replace(re, ph);
    out = out.replace(API_KEY, "<KEY>").replace(EMAIL, "<EMAIL>");
    out = out.replace(WIN_HOME, "<HOME>").replace(POSIX_HOME, "$1<HOME>");
    out = out.replace(PROJECTS_HOME, "<PROJECT>").replace(SHORT_NAME, "<SHORT>");
    for (const re of userRes) out = out.replace(re, "<USER>");
    return out;
  };

  const walk = (v, key) => {
    if (typeof v === "string") {
      if (key === "timestamp" || key?.endsWith("_at")) return FIXED_TIME;
      if (key === "signature") return "<SIGNATURE>";
      return text(v);
    }
    if (typeof v === "number") {
      if (key !== undefined && (ZERO_KEYS.has(key) || key.endsWith("_ms"))) return 0;
      return v;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, undefined));
    if (isRecord(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), walk(x, k)]));
    return v;
  };
  return messages.map((m) => walk(m, undefined));
}

// ------------------------------------------------------------------ the live run (opt-in)

async function main(argv) {
  if (process.env.ULTRON_LIVE !== "1") {
    process.stderr.write(
      "record-live: refusing to make live calls. Set ULTRON_LIVE=1 to record (at most 8 tiny calls on the plan login, haiku, no API key).\n",
    );
    return 2;
  }
  const wanted = argv.length > 0 ? CASES.filter((c) => argv.includes(c.name)) : [...CASES];
  if (wanted.length === 0 || wanted.length > 8) {
    process.stderr.write(`record-live: pick 1 to 8 of: ${CASES.map((c) => c.name).join(", ")}\n`);
    return 2;
  }
  const dist = (p) => import(pathToFileURL(join(REPO, "dist", ...p.split("/"))).href);
  const { loadProject } = await dist("cli/project.js");
  const { loadFacts } = await dist("facts.js");
  const { SdkDriver, SessionManager } = await dist("session/index.js");
  const { query } = await import("@anthropic-ai/claude-agent-sdk");

  const base = process.env.ULTRON_LIVE_DIR ?? tmpdir();
  const root = mkdtempSync(join(base, "ultron-live-"));
  if (/\s/.test(root)) {
    rmSync(root, { recursive: true, force: true });
    process.stderr.write(
      `record-live: the temp folder ${root} has a space; set ULTRON_LIVE_DIR to a folder without one\n`,
    );
    return 2;
  }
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
      const teed = (args) => {
        const stream = query(args);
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
      const clean = scrub(messages, {
        home: homedir(),
        user: userInfo().username,
        named: { "<CWD>": objectDir, "<ROOT>": root, "<REPO>": REPO },
      });
      const file = join(LIVE_DIR, `${c.name}.jsonl`);
      writeFileSync(file, `${clean.map((m) => JSON.stringify(m)).join("\n")}\n`, "utf8");
      process.stdout.write(`${c.name}: ${outcome}; ${messages.length} messages -> ${file}\n`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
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
