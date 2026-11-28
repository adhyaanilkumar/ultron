import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type EscalationInput, JiraEscalator, redact, secretForms } from "../../src/escalation/index.js";
import { loadFacts } from "../../src/facts.js";

const EMAIL = "me@x.test";
const TOKEN = "tok-unit-redact-123";
const b64 = (s: string) => Buffer.from(s).toString("base64");
const facts = loadFacts();

function input(over: Partial<EscalationInput> = {}): EscalationInput {
  return {
    runDir: join(mkdtempSync(join(tmpdir(), "ultron esc-redact ")), "run"),
    className: "Developer",
    objectId: "d-1",
    method: "build",
    kind: "CommandFailed",
    rounds: [{ round: 1, did: "ran", error: "failed" }],
    lastErrors: ["failed"],
    ...over,
  };
}

function authOf(init?: RequestInit): string {
  return new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).get("authorization") ?? "";
}

describe("secretForms / redact", () => {
  it("covers the raw and trimmed token, email:token and its Base64", () => {
    const forms = secretForms(EMAIL, ` ${TOKEN}\r\n`);
    for (const f of [TOKEN, `${EMAIL}:${TOKEN}`, b64(`${EMAIL}:${TOKEN}`), b64(`${EMAIL}: ${TOKEN}\r\n`)]) {
      expect(forms).toContain(f);
    }
    const text = `a ${TOKEN} b Basic ${b64(`${EMAIL}:${TOKEN}`)} c ${EMAIL}:${TOKEN}`;
    const out = redact(text, forms);
    expect(out).not.toContain(TOKEN);
    expect(out).not.toContain(b64(`${EMAIL}:${TOKEN}`));
    expect(out).toContain("[REDACTED]");
  });

  it("ignores missing values", () => {
    expect(secretForms(undefined, undefined)).toEqual([]);
  });
});

describe("JiraEscalator credential handling", () => {
  it("trims a token copied from a CRLF .env line before building the header", async () => {
    const auths: string[] = [];
    const fetch = vi.fn(async (_u: unknown, init?: RequestInit) => {
      auths.push(authOf(init));
      if ((init?.method ?? "GET") === "GET") return new Response(JSON.stringify({ fields: { status: {} } }));
      return new Response(JSON.stringify({ key: "ESC-5" }), { status: 201 });
    });
    const res = await new JiraEscalator({
      fetch: fetch as unknown as typeof globalThis.fetch,
      // T37a: ULTRON_JIRA_SITE, owner decision 2026-11-28
      env: { JIRA_EMAIL: ` ${EMAIL}`, JIRA_API_TOKEN: `${TOKEN}\r\n`, ULTRON_JIRA_SITE: "example-site.atlassian.net" },
      facts,
    }).escalate(input());
    expect(res.issueKey).toBe("ESC-5");
    for (const a of auths) expect(a).toBe(`Basic ${b64(`${EMAIL}:${TOKEN}`)}`);
  });

  it("refuses a token with inner whitespace, naming the variable but not the value", async () => {
    const fetch = vi.fn();
    const err = await new JiraEscalator({
      fetch: fetch as unknown as typeof globalThis.fetch,
      env: { JIRA_EMAIL: EMAIL, JIRA_API_TOKEN: "abc def-secret" },
      facts,
    })
      .escalate(input())
      .catch((e: unknown) => e as Error);
    expect((err as Error).message).toContain("JIRA_API_TOKEN");
    expect((err as Error).message).not.toContain("def-secret");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("redacts a token that reached the input (doc, Jira description) and an echoing error body", async () => {
    const posted: string[] = [];
    const logs: string[] = [];
    const fetch = vi.fn(async (_u: unknown, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET") return new Response(JSON.stringify({ fields: { status: {} } }));
      posted.push(String(init?.body));
      return new Response(JSON.stringify({ errorMessages: [`bad auth ${authOf(init)} for ${TOKEN}`] }), {
        status: 401,
      });
    });
    const inp = input({ lastErrors: [`curl -u ${EMAIL}:${TOKEN} failed`] });
    const err = await new JiraEscalator({
      fetch: fetch as unknown as typeof globalThis.fetch,
      // T37a: ULTRON_JIRA_SITE, owner decision 2026-11-28
      env: { JIRA_EMAIL: EMAIL, JIRA_API_TOKEN: TOKEN, ULTRON_JIRA_SITE: "example-site.atlassian.net" },
      facts,
      log: (l) => logs.push(l),
    })
      .escalate(inp)
      .catch((e: unknown) => e as Error);
    const doc = readFileSync(join(inp.runDir, "escalations", "E1.md"), "utf8");
    const all = [(err as Error).message, (err as Error).stack ?? "", doc, posted.join("\n"), logs.join("\n")].join(
      "\n",
    );
    expect((err as Error).message).toMatch(/401/);
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(b64(`${EMAIL}:${TOKEN}`));
    expect(doc).toContain("[REDACTED]");
  });
});
