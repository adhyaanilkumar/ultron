// T15 acceptance, round-1 verification (independent tester): adversarial cases not covered by
// escalation.test.ts. Same assumed API (see the header of escalation.test.ts).
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { type EscalationInput, JiraEscalator, writeEscalationDoc } from "../../../src/escalation/index.js";
import { type Facts, loadFacts } from "../../../src/facts.js";

const TOKEN = "SECRET-tok3n-ATATT3xFfGF0-do-not-leak";
const EMAIL = "owner@example.com";

function runDir(): string {
  return join(mkdtempSync(join(tmpdir(), "ultron t15 adv ")), ".ultron", "runs", "run-1");
}

function input(dir: string, over: Partial<EscalationInput> = {}): EscalationInput {
  return {
    runDir: dir,
    className: "Developer",
    objectId: "dev-7",
    method: "build",
    kind: "CommandFailed",
    rounds: [
      { round: 1, did: "first try", error: "boom 1" },
      { round: 2, did: "second try", error: "boom 2" },
    ],
    lastErrors: ["exit code 1"],
    ...over,
  } as EscalationInput;
}

function frontmatter(text: string): Record<string, unknown> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!m) throw new Error("escalation doc has no YAML frontmatter");
  return parse(m[1] ?? "") as Record<string, unknown>;
}

function basicOf(email: string, token: string): string {
  return Buffer.from(`${email}:${token}`).toString("base64");
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Open epic; every POST /issue answered by `create`. */
function stub(create: (auth: string) => Response | Promise<Response>) {
  return vi.fn(async (url: unknown, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(url)).pathname;
    const auth = new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).get("authorization") ?? "";
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "GET" && /\/issue\/[^/]+\/?$/.test(path)) {
      return json(200, { fields: { status: { name: "In Progress", statusCategory: { key: "indeterminate" } } } });
    }
    if (method === "POST" && /\/issue\/?$/.test(path)) return create(auth);
    return json(404, { errorMessages: [`no route ${method} ${path}`] });
  });
}

let facts: Facts;
let logs: string[];
let consoleSpies: { mock: { calls: unknown[][] } }[] = [];

beforeEach(() => {
  facts = loadFacts();
  logs = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("real network call attempted in a T15 test");
    }),
  );
  consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => {}),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function failure(env: Record<string, string>, fetch: ReturnType<typeof stub>, dir: string): Promise<Error> {
  try {
    await new JiraEscalator({ fetch, env, facts, log: (l: string) => logs.push(l) }).escalate(input(dir));
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected escalate() to reject");
}

function everything(err: Error, dir: string): string {
  let doc = "";
  try {
    doc = readFileSync(join(dir, "escalations", "E1.md"), "utf8");
  } catch {
    // no doc is fine
  }
  const consoleText = consoleSpies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(" "))).join("\n");
  return [err.message, err.stack ?? "", JSON.stringify(err), String(err.cause ?? ""), doc, logs.join("\n"), consoleText]
    .filter(Boolean)
    .join("\n");
}

describe("T15 tokens never leak, even when the transport or Jira echoes the Authorization header", () => {
  it("fetch rejects with Node's real invalid-header TypeError (token has a stray newline): no secret in error, doc or logs", async () => {
    // A token copied from a CRLF .env file ends in "\r\n"-ish garbage; Node's fetch then throws
    // `Headers.append: "Basic <base64>" is an invalid header value.`, echoing the credential.
    const token = `${TOKEN}\n`;
    const basic = basicOf(EMAIL, token);
    const fetch = stub(() => json(201, { key: "ESC-42" }));
    fetch.mockImplementation(async (_url: unknown, init?: RequestInit) => {
      const auth = new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).get("authorization");
      throw new TypeError(`Headers.append: "${auth ?? `Basic ${basic}`}" is an invalid header value.`);
    });
    const dir = runDir();
    // T37a: ULTRON_JIRA_SITE, owner decision 2026-11-28
    const err = await failure(
      { JIRA_EMAIL: EMAIL, JIRA_API_TOKEN: token, ULTRON_JIRA_SITE: "example-site.atlassian.net" },
      fetch,
      dir,
    );
    const all = everything(err, dir);
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(basic);
  });

  it("Jira 401 body echoes the Authorization header: no secret in error, doc or logs", async () => {
    const fetch = stub((auth) => json(401, { errorMessages: [`Client must be authenticated. Received: ${auth}`] }));
    const dir = runDir();
    // T37a: ULTRON_JIRA_SITE, owner decision 2026-11-28
    const err = await failure(
      { JIRA_EMAIL: EMAIL, JIRA_API_TOKEN: TOKEN, ULTRON_JIRA_SITE: "example-site.atlassian.net" },
      fetch,
      dir,
    );
    expect(err.message).toMatch(/401/);
    const all = everything(err, dir);
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(basicOf(EMAIL, TOKEN));
  });
});

describe("T15 Escalation doc survives hostile text and the issue-key write-back", () => {
  it("round text containing '---', newlines, quotes and backticks round-trips through write-back intact", async () => {
    const nasty = "line one\n---\nkey: value\n```\n\"quoted\" 'single' # not a comment";
    const dir = runDir();
    const fetch = stub(() => json(201, { key: "ESC-77" }));
    const res = await new JiraEscalator({
      fetch,
      // T37a: ULTRON_JIRA_SITE, owner decision 2026-11-28
      env: { JIRA_EMAIL: EMAIL, JIRA_API_TOKEN: TOKEN, ULTRON_JIRA_SITE: "example-site.atlassian.net" },
      facts,
    }).escalate(
      input(dir, {
        rounds: [{ round: 1, did: nasty, error: nasty }],
        lastErrors: [nasty, "---"],
      }),
    );
    const fm = frontmatter(readFileSync(res.path, "utf8"));
    expect(fm.issue).toBe("ESC-77");
    expect(fm.class).toBe("Developer");
    expect(fm.rounds).toEqual([{ round: 1, did: nasty, error: nasty }]);
    expect(fm.lastErrors).toEqual([nasty, "---"]);
  });

  it("FileEscalator-style doc: a lastError that is exactly '---' does not truncate the frontmatter", async () => {
    const res = await writeEscalationDoc(input(runDir(), { lastErrors: ["---", "after"] }));
    const fm = frontmatter(readFileSync(res.path, "utf8"));
    expect(fm.lastErrors).toEqual(["---", "after"]);
    expect(fm.kind).toBe("CommandFailed");
  });
});
