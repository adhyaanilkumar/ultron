// T15 acceptance (independent tester, written before any implementation).
// Sources: tasks.md T15; spec §4 rows "try … escalate", "Errors (ErrorKind)", "Escalation"; §6.2 try/escalate; §6.3.
//
// ASSUMED PUBLIC API (src/escalation/index.ts):
//   type ErrorKind = "ContractViolation" | "MaxTurns" | "Budget" | "ApiError" | "UsageLimit" | "Stalled"
//                  | "GuardViolation" | "Rejected" | "CommandFailed" | "Raised";
//   interface EscalationRound { round: number; did: string; error: string }
//   interface EscalationInput {
//     runDir: string;             // .ultron/runs/<run>; docs go to <runDir>/escalations/E<n>.md
//     className: string; objectId: string; method: string; kind: ErrorKind;
//     rounds: EscalationRound[];  // every round with what it did
//     lastErrors: string[];
//     links?: string[];
//   }
//   interface EscalationResult { id: string /* "E1" */; path: string; issueKey?: string }
//   writeEscalationDoc(input): EscalationResult | Promise<EscalationResult>
//     Doc = YAML frontmatter { id, class, object, method, kind, rounds: [{round, did, error}], lastErrors,
//     links, issue? } + markdown body. `issue` holds the Jira key once known.
//   interface Escalator { escalate(input: EscalationInput): Promise<EscalationResult> }
//   class FileEscalator implements Escalator          // only writes the doc
//   class JiraEscalator implements Escalator {
//     constructor(opts: { fetch: typeof fetch; env: Record<string, string | undefined>; facts: Facts;
//                         project?: string; epic?: string; log?: (line: string) => void })
//   }
//   JiraEscalator: writes the doc, reads env JIRA_EMAIL + JIRA_API_TOKEN (Basic auth), base URL
//   https://<facts.jira.site>, Jira REST /rest/api/{2|3}/. If the epic's status category is "done"
//   it POSTs /issue/<epic>/transitions (to a non-done status) BEFORE POST /issue. Creates a Bug (any
//   error kind) or Story (Rejected) in the project with parent = epic, then writes the key into the doc.
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  type EscalationInput,
  FileEscalator,
  JiraEscalator,
  writeEscalationDoc,
} from "../../../src/escalation/index.js";
import { type Facts, loadFacts } from "../../../src/facts.js";

const TOKEN = "SECRET-tok3n-ATATT3xFfGF0-do-not-leak";
const EMAIL = "owner@example.com";
const BASIC = Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64");
// T37a: ULTRON_JIRA_SITE, owner decision 2026-11-28
const SITE = "example-site.atlassian.net";
const ENV = { JIRA_EMAIL: EMAIL, JIRA_API_TOKEN: TOKEN, ULTRON_JIRA_SITE: SITE };

function runDir(): string {
  // Space in the path on purpose (owner's user folder has spaces).
  return join(mkdtempSync(join(tmpdir(), "ultron t15 ")), ".ultron", "runs", "run-1");
}

function input(dir: string, over: Partial<EscalationInput> = {}): EscalationInput {
  return {
    runDir: dir,
    className: "Developer",
    objectId: "dev-7",
    method: "build",
    kind: "CommandFailed",
    rounds: [
      { round: 1, did: "wrote src/slugify.js", error: "node --test: 2 failing (alpha-round-1)" },
      { round: 2, did: "handled unicode input", error: "node --test: 1 failing (beta-round-2)" },
      { round: 3, did: "rewrote the regex", error: "node --test: 1 failing (gamma-round-3)" },
    ],
    lastErrors: ["AssertionError: expected 'a-b' got 'a--b'", "exit code 1"],
    ...over,
  } as EscalationInput;
}

function frontmatter(text: string): Record<string, unknown> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  expect(m, "escalation doc starts with YAML frontmatter").not.toBeNull();
  return parse((m as RegExpExecArray)[1] ?? "") as Record<string, unknown>;
}

/** Index that fails the test (not the type checker) when the element is missing. */
function at<T>(xs: readonly T[], i: number): T {
  const v = xs[i];
  if (v === undefined) throw new Error(`expected an element at index ${i}, got ${xs.length} elements`);
  return v;
}

// ---- stub Jira ---------------------------------------------------------------------------------
interface Call {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
  raw: string;
}

interface StubOpts {
  epicCategory?: "new" | "indeterminate" | "done";
  createStatus?: number;
  transitionStatus?: number;
  issueKey?: string;
}

const TRANSITIONS = [
  { id: "11", name: "Backlog", to: { name: "Backlog", statusCategory: { key: "new" } } },
  { id: "21", name: "Selected for development", to: { name: "Selected", statusCategory: { key: "indeterminate" } } },
  { id: "31", name: "In Progress", to: { name: "In Progress", statusCategory: { key: "indeterminate" } } },
  { id: "41", name: "Done", to: { name: "Done", statusCategory: { key: "done" } } },
];
const OPEN_IDS = ["11", "21", "31"];

function headersOf(h: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!h) return out;
  new Headers(h as ConstructorParameters<typeof Headers>[0]).forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
}

function json(status: number, body: unknown): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubJira(opts: StubOpts = {}) {
  const calls: Call[] = [];
  let epicCategory = opts.epicCategory ?? "indeterminate";
  const fetch = vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const raw = typeof init?.body === "string" ? init.body : "";
    let body: unknown = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = raw;
    }
    const path = new URL(url).pathname;
    calls.push({ method, url, path, headers: headersOf(init?.headers), body, raw });

    const api = /^\/rest\/api\/[23]\/issue(?:\/([^/]+))?(\/transitions)?\/?$/.exec(path);
    if (!api) return json(404, { errorMessages: [`stub: no route ${method} ${path}`] });
    const [, key, transitions] = api;
    if (key && transitions && method === "GET") return json(200, { transitions: TRANSITIONS });
    if (key && transitions && method === "POST") {
      const st = opts.transitionStatus ?? 204;
      if (st >= 200 && st < 300) epicCategory = "indeterminate";
      return json(st, st >= 300 ? { errorMessages: ["transition refused"] } : {});
    }
    if (key && method === "GET") {
      return json(200, {
        key,
        fields: {
          issuetype: { name: "Epic" },
          status: { name: epicCategory === "done" ? "Done" : "In Progress", statusCategory: { key: epicCategory } },
        },
      });
    }
    if (!key && method === "POST") {
      const st = opts.createStatus ?? 201;
      if (st >= 300) return json(st, { errorMessages: [], errors: { parent: "Field 'parent' is invalid" } });
      return json(st, { id: "10600", key: opts.issueKey ?? "ESC-42", self: `${url}/10600` });
    }
    return json(405, { errorMessages: [`stub: unexpected ${method} ${path}`] });
  });
  const creates = () => calls.filter((c) => c.method === "POST" && /\/issue\/?$/.test(c.path));
  const transitionsPosted = () => calls.filter((c) => c.method === "POST" && /\/transitions\/?$/.test(c.path));
  return { fetch, calls, creates, transitionsPosted };
}

function issueTypeOf(body: unknown): string {
  const t = (body as { fields: { issuetype: { name?: string; id?: string } } }).fields.issuetype;
  if (t.name) return t.name;
  return ({ "10048": "Bug", "10007": "Story" } as Record<string, string>)[String(t.id)] ?? `id:${t.id}`;
}

// ---- guards: no real network, no console leaks ---------------------------------------------------
let facts: Facts;
let consoleSpies: { mock: { calls: unknown[][] } }[] = [];
let realFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  facts = loadFacts();
  realFetch = vi.fn(async () => {
    throw new Error("real network call attempted in a T15 test");
  });
  vi.stubGlobal("fetch", realFetch);
  consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => {}),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function consoleText(): string {
  return consoleSpies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(" "))).join("\n");
}

// ================================================================================================
describe("T15 Escalation doc (spec §4 Escalation row)", () => {
  it("writes .ultron/runs/<run>/escalations/E1.md with class, object, method, kind, every round and last errors", async () => {
    const dir = runDir();
    const res = await writeEscalationDoc(input(dir));
    expect(res.id).toBe("E1");
    expect(res.path).toBe(join(dir, "escalations", "E1.md"));
    const text = readFileSync(res.path, "utf8");
    const fm = frontmatter(text);
    expect(fm.class).toBe("Developer");
    expect(fm.object).toBe("dev-7");
    expect(fm.method).toBe("build");
    expect(fm.kind).toBe("CommandFailed");
    const rounds = fm.rounds as { round: number; did: string; error: string }[];
    expect(rounds).toHaveLength(3);
    expect(rounds.map((r) => r.round)).toEqual([1, 2, 3]);
    expect(at(rounds, 0).did).toBe("wrote src/slugify.js");
    expect(at(rounds, 1).did).toBe("handled unicode input");
    expect(at(rounds, 2).did).toBe("rewrote the regex");
    expect(at(rounds, 2).error).toContain("gamma-round-3");
    expect(fm.lastErrors).toEqual(["AssertionError: expected 'a-b' got 'a--b'", "exit code 1"]);
  });

  it("the markdown body also shows every round's action and the last errors for a human reader", async () => {
    const res = await writeEscalationDoc(input(runDir()));
    const body = readFileSync(res.path, "utf8").replace(/^---[\s\S]*?\n---/, "");
    for (const s of ["wrote src/slugify.js", "handled unicode input", "rewrote the regex", "exit code 1"]) {
      expect(body).toContain(s);
    }
    expect(body).toContain("Developer");
    expect(body).toContain("build");
  });

  it("numbers docs E1, E2 within one run", async () => {
    const dir = runDir();
    const a = await writeEscalationDoc(input(dir));
    const b = await writeEscalationDoc(input(dir, { kind: "MaxTurns" }));
    expect([a.id, b.id]).toEqual(["E1", "E2"]);
    expect(readdirSync(join(dir, "escalations")).sort()).toEqual(["E1.md", "E2.md"]);
    expect(frontmatter(readFileSync(b.path, "utf8")).kind).toBe("MaxTurns");
  });
});

// ================================================================================================
describe("T15 FileEscalator only writes the doc", () => {
  it("writes exactly one doc, makes no network call and returns no issue key", async () => {
    const dir = runDir();
    const res = await new FileEscalator().escalate(input(dir));
    expect(realFetch).not.toHaveBeenCalled();
    expect(res.issueKey).toBeUndefined();
    expect(readdirSync(dir)).toEqual(["escalations"]);
    expect(readdirSync(join(dir, "escalations"))).toEqual(["E1.md"]);
    const fm = frontmatter(readFileSync(res.path, "utf8"));
    expect(fm.class).toBe("Developer");
    expect(fm.issue ?? null).toBeNull();
  });
});

// ================================================================================================
describe("T15 JiraEscalator against a stubbed fetch (§6.2 try/escalate row)", () => {
  it("creates one issue in project ESC with parent ESC-1 at the facts.yaml site", async () => {
    const jira = stubJira();
    await new JiraEscalator({ fetch: jira.fetch, env: ENV, facts }).escalate(input(runDir()));
    expect(realFetch).not.toHaveBeenCalled();
    const creates = jira.creates();
    expect(creates).toHaveLength(1);
    const c = at(creates, 0);
    // T37a: ULTRON_JIRA_SITE, owner decision 2026-11-28. The shipped facts.yaml holds the placeholder site, so the
    // request goes to the ULTRON_JIRA_SITE given in ENV; a facts file with a real site (before T37a) still names it.
    expect(new URL(c.url).host).toBe(facts.jira.site === "example.atlassian.net" ? SITE : facts.jira.site);
    expect(new URL(c.url).protocol).toBe("https:");
    const fields = (c.body as { fields: Record<string, { key?: string } | undefined> }).fields;
    expect(fields.project?.key).toBe("ESC");
    expect(fields.parent?.key).toBe("ESC-1");
    expect(String((fields as unknown as { summary: string }).summary)).toMatch(/Developer/);
  });

  it.each([
    ["CommandFailed", "Bug"],
    ["ContractViolation", "Bug"],
    ["MaxTurns", "Bug"],
    ["GuardViolation", "Bug"],
    ["Raised", "Bug"],
    ["Rejected", "Story"],
  ] as const)("kind %s creates a %s", async (kind, type) => {
    const jira = stubJira();
    await new JiraEscalator({ fetch: jira.fetch, env: ENV, facts }).escalate(input(runDir(), { kind }));
    expect(jira.creates()).toHaveLength(1);
    expect(issueTypeOf(at(jira.creates(), 0).body)).toBe(type);
  });

  it("uses Basic auth from JIRA_EMAIL + JIRA_API_TOKEN on every request", async () => {
    const jira = stubJira({ epicCategory: "done" });
    await new JiraEscalator({ fetch: jira.fetch, env: ENV, facts }).escalate(input(runDir()));
    expect(jira.calls.length).toBeGreaterThan(0);
    for (const c of jira.calls) {
      expect(c.headers.authorization, `${c.method} ${c.path}`).toBe(`Basic ${BASIC}`);
    }
    expect(at(jira.creates(), 0).headers["content-type"]).toMatch(/application\/json/);
  });

  it("project and epic passed to the constructor override facts.yaml", async () => {
    const jira = stubJira();
    await new JiraEscalator({ fetch: jira.fetch, env: ENV, facts, project: "ABC", epic: "ABC-9" }).escalate(
      input(runDir()),
    );
    const fields = (at(jira.creates(), 0).body as { fields: Record<string, { key?: string } | undefined> }).fields;
    expect(fields.project?.key).toBe("ABC");
    expect(fields.parent?.key).toBe("ABC-9");
  });
});

describe("T15 JiraEscalator reopens a closed epic first (owner, 2026-11-24)", () => {
  it("epic in a done status: POSTs a transition on ESC-1 to a non-done status BEFORE creating the issue", async () => {
    const jira = stubJira({ epicCategory: "done" });
    await new JiraEscalator({ fetch: jira.fetch, env: ENV, facts }).escalate(input(runDir()));
    const t = jira.transitionsPosted();
    expect(t).toHaveLength(1);
    expect(at(t, 0).path).toMatch(/\/issue\/ESC-1\/transitions\/?$/);
    expect(OPEN_IDS).toContain(String((at(t, 0).body as { transition: { id: string } }).transition.id));
    const tIdx = jira.calls.indexOf(at(t, 0));
    const cIdx = jira.calls.indexOf(at(jira.creates(), 0));
    expect(cIdx).toBeGreaterThan(tIdx);
  });

  it("epic already open: no transition is posted", async () => {
    const jira = stubJira({ epicCategory: "indeterminate" });
    await new JiraEscalator({ fetch: jira.fetch, env: ENV, facts }).escalate(input(runDir()));
    expect(jira.transitionsPosted()).toHaveLength(0);
    expect(jira.creates()).toHaveLength(1);
  });

  it("reopen refused (non-2xx): clear error and no issue is created", async () => {
    const jira = stubJira({ epicCategory: "done", transitionStatus: 403 });
    await expect(new JiraEscalator({ fetch: jira.fetch, env: ENV, facts }).escalate(input(runDir()))).rejects.toThrow(
      /403/,
    );
    expect(jira.creates()).toHaveLength(0);
  });
});

describe("T15 JiraEscalator writes the issue key back into the doc", () => {
  it("returns the key and the doc frontmatter carries issue: ESC-42", async () => {
    const dir = runDir();
    const jira = stubJira({ issueKey: "ESC-42" });
    const res = await new JiraEscalator({ fetch: jira.fetch, env: ENV, facts }).escalate(input(dir));
    expect(res.issueKey).toBe("ESC-42");
    expect(res.path).toBe(join(dir, "escalations", "E1.md"));
    const text = readFileSync(res.path, "utf8");
    expect(frontmatter(text).issue).toBe("ESC-42");
    // the rest of the doc survives the write-back
    expect(frontmatter(text).rounds).toHaveLength(3);
  });
});

describe("T15 JiraEscalator missing env vars", () => {
  it.each([
    ["JIRA_EMAIL", { JIRA_API_TOKEN: TOKEN }],
    ["JIRA_API_TOKEN", { JIRA_EMAIL: EMAIL }],
    ["JIRA_API_TOKEN", { JIRA_EMAIL: EMAIL, JIRA_API_TOKEN: "" }],
  ] as const)("without %s: error names the variable and fetch is never called", async (name, env) => {
    const jira = stubJira();
    let err: unknown;
    try {
      await new JiraEscalator({ fetch: jira.fetch, env, facts }).escalate(input(runDir()));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain(name);
    expect(jira.fetch).not.toHaveBeenCalled();
    expect(realFetch).not.toHaveBeenCalled();
  });

  it("does not fall back to process.env", async () => {
    vi.stubEnv("JIRA_EMAIL", EMAIL);
    vi.stubEnv("JIRA_API_TOKEN", TOKEN);
    const jira = stubJira();
    await expect(new JiraEscalator({ fetch: jira.fetch, env: {}, facts }).escalate(input(runDir()))).rejects.toThrow(
      /JIRA_EMAIL|JIRA_API_TOKEN/,
    );
    expect(jira.fetch).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
});

describe("T15 JiraEscalator non-2xx response", () => {
  it("create returns 400: clear error naming the status and Jira's message; no key in the doc", async () => {
    const dir = runDir();
    const jira = stubJira({ createStatus: 400 });
    let err: unknown;
    try {
      await new JiraEscalator({ fetch: jira.fetch, env: ENV, facts }).escalate(input(dir));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/400/);
    expect((err as Error).message).toMatch(/parent/);
    const doc = join(dir, "escalations", "E1.md");
    if (existsSync(doc)) expect(frontmatter(readFileSync(doc, "utf8")).issue ?? null).toBeNull();
  });
});

describe("T15 tokens never leak", () => {
  function assertNoSecret(text: string, where: string) {
    expect(text, where).not.toContain(TOKEN);
    expect(text, where).not.toContain(BASIC);
  }

  it("success path: no token in the doc, request bodies, log callback or console", async () => {
    const dir = runDir();
    const logs: string[] = [];
    const jira = stubJira({ epicCategory: "done" });
    const res = await new JiraEscalator({
      fetch: jira.fetch,
      env: ENV,
      facts,
      log: (l: string) => logs.push(l),
    }).escalate(input(dir));
    assertNoSecret(readFileSync(res.path, "utf8"), "doc");
    for (const c of jira.calls) assertNoSecret(c.raw, `body of ${c.method} ${c.path}`);
    assertNoSecret(logs.join("\n"), "log callback");
    assertNoSecret(consoleText(), "console");
    assertNoSecret(JSON.stringify(res), "result");
  });

  it("failure paths: no token in the thrown error, doc, logs or console", async () => {
    for (const opts of [{ createStatus: 500 }, { epicCategory: "done" as const, transitionStatus: 401 }]) {
      const dir = runDir();
      const logs: string[] = [];
      const jira = stubJira(opts);
      let err: unknown;
      try {
        await new JiraEscalator({
          fetch: jira.fetch,
          env: ENV,
          facts,
          log: (l: string) => logs.push(l),
        }).escalate(input(dir));
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Error);
      const e = err as Error;
      assertNoSecret(`${e.message}\n${e.stack ?? ""}\n${JSON.stringify(e)}`, "error");
      const doc = join(dir, "escalations", "E1.md");
      if (existsSync(doc)) assertNoSecret(readFileSync(doc, "utf8"), "doc");
      assertNoSecret(logs.join("\n"), "log callback");
      assertNoSecret(consoleText(), "console");
    }
  });
});
