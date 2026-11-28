// T15 acceptance, round-2 verification (independent tester): redaction edge cases.
// Same assumed API (see the header of escalation.test.ts).
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type EscalationInput, JiraEscalator } from "../../../src/escalation/index.js";
import { type Facts, loadFacts } from "../../../src/facts.js";

// Atlassian API tokens look like ATATT3x...=CHECKSUM (contain '=').
const TOKEN = "ATATT3xFfGF0SECRETdoNotLeak9876=A1B2C3D4";
const EMAIL = "owner@example.com";
const b64 = (s: string) => Buffer.from(s).toString("base64");

function runDir(): string {
  return join(mkdtempSync(join(tmpdir(), "ultron t15 red ")), ".ultron", "runs", "run-1");
}

function input(dir: string, over: Partial<EscalationInput> = {}): EscalationInput {
  return {
    runDir: dir,
    className: "Developer",
    objectId: "dev-7",
    method: "build",
    kind: "CommandFailed",
    rounds: [{ round: 1, did: "ran tests", error: "boom" }],
    lastErrors: ["exit code 1"],
    ...over,
  } as EscalationInput;
}

function authOf(init?: RequestInit): string {
  return new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).get("authorization") ?? "";
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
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

function surfaces(err: unknown, dir: string, bodies: string[] = []): string {
  const e = err as Error & { cause?: unknown };
  let doc = "";
  try {
    doc = readFileSync(join(dir, "escalations", "E1.md"), "utf8");
  } catch {
    // no doc
  }
  const causeText = (c: unknown): string =>
    c instanceof Error
      ? `${c.message}\n${c.stack ?? ""}\n${causeText((c as { cause?: unknown }).cause)}`
      : String(c ?? "");
  const consoleText = consoleSpies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(" "))).join("\n");
  return [
    e ? `${e.message}\n${e.stack ?? ""}\n${JSON.stringify(e)}\n${causeText(e.cause)}` : "",
    doc,
    logs.join("\n"),
    consoleText,
    ...bodies,
  ].join("\n");
}

function assertClean(text: string, forms: string[]) {
  for (const f of forms) expect(text).not.toContain(f);
}

describe("T15 redaction edge cases (round 2)", () => {
  it("fetch rejects like undici ('fetch failed') with the header in `cause`: no secret anywhere, incl. cause/stack", async () => {
    const fetch = vi.fn(async (_u: unknown, init?: RequestInit): Promise<Response> => {
      throw new TypeError("fetch failed", { cause: new Error(`bad header value: ${authOf(init)} token=${TOKEN}`) });
    });
    const dir = runDir();
    let err: unknown;
    try {
      await new JiraEscalator({
        fetch,
        // T37a: ULTRON_JIRA_SITE, owner decision 2026-11-28
        env: { JIRA_EMAIL: EMAIL, JIRA_API_TOKEN: TOKEN, ULTRON_JIRA_SITE: "example-site.atlassian.net" },
        facts,
        log: (l: string) => logs.push(l),
      }).escalate(input(dir));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    assertClean(surfaces(err, dir), [TOKEN, b64(`${EMAIL}:${TOKEN}`)]);
  });

  it("whitespace-padded env values (CRLF .env): Jira echoing the sent header leaks neither trimmed nor raw forms", async () => {
    const rawToken = `  ${TOKEN}\r\n`;
    const rawEmail = ` ${EMAIL}\r\n`;
    const fetch = vi.fn(
      async (_u: unknown, init?: RequestInit): Promise<Response> =>
        json(401, { errorMessages: [`Bad credentials: ${authOf(init)}`], errors: { token: TOKEN } }),
    );
    const dir = runDir();
    let err: unknown;
    try {
      await new JiraEscalator({
        fetch,
        // T37a: ULTRON_JIRA_SITE, owner decision 2026-11-28
        env: { JIRA_EMAIL: rawEmail, JIRA_API_TOKEN: rawToken, ULTRON_JIRA_SITE: "example-site.atlassian.net" },
        facts,
        log: (l: string) => logs.push(l),
      }).escalate(input(dir));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/401/);
    assertClean(surfaces(err, dir), [TOKEN, b64(`${EMAIL}:${TOKEN}`), b64(`${rawEmail}:${rawToken}`)]);
  });

  it("token inside the escalated input (an agent echoed it): not in the doc, the Jira request body or the result", async () => {
    const bodies: string[] = [];
    const fetch = vi.fn(async (u: unknown, init?: RequestInit): Promise<Response> => {
      bodies.push(typeof init?.body === "string" ? init.body : "");
      const path = new URL(String(u)).pathname;
      if ((init?.method ?? "GET") === "GET") {
        return json(200, { fields: { status: { statusCategory: { key: "indeterminate" } } } });
      }
      return path.endsWith("/issue") ? json(201, { key: "ESC-5" }) : json(404, {});
    });
    const dir = runDir();
    const res = await new JiraEscalator({
      fetch,
      // T37a: ULTRON_JIRA_SITE, owner decision 2026-11-28
      env: { JIRA_EMAIL: EMAIL, JIRA_API_TOKEN: TOKEN, ULTRON_JIRA_SITE: "example-site.atlassian.net" },
      facts,
      log: (l: string) => logs.push(l),
    }).escalate(
      input(dir, {
        rounds: [{ round: 1, did: `printed env JIRA_API_TOKEN=${TOKEN}`, error: `auth ${b64(`${EMAIL}:${TOKEN}`)}` }],
        lastErrors: [`token ${TOKEN}`],
      }),
    );
    expect(res.issueKey).toBe("ESC-5");
    assertClean(surfaces(undefined, dir, [...bodies, JSON.stringify(res)]), [TOKEN, b64(`${EMAIL}:${TOKEN}`)]);
  });
});
