import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type EscalationInput, JiraEscalator } from "../../src/escalation/index.js";
import { loadFacts } from "../../src/facts.js";

const TOKEN = "unit-secret-token-xyz";
// T37a: ULTRON_JIRA_SITE, owner decision 2026-11-28
const ENV = { JIRA_EMAIL: "a@b.test", JIRA_API_TOKEN: TOKEN, ULTRON_JIRA_SITE: "example-site.atlassian.net" };
const facts = loadFacts();

function input(): EscalationInput {
  return {
    runDir: join(mkdtempSync(join(tmpdir(), "ultron esc-jira ")), "run"),
    className: "Critic",
    objectId: "c-1",
    method: "review",
    kind: "Rejected",
    rounds: [{ round: 1, did: "reviewed", error: "rejected by owner" }],
    lastErrors: ["rejected by owner"],
  };
}

function res(status: number, body: unknown): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), { status });
}

type Transition = { id: string; to: { statusCategory: { key: string } } };

function fake(transitions: Transition[], epicDone = true) {
  const posted: { url: string; body: unknown }[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const m = init?.method ?? "GET";
    if (m === "POST") posted.push({ url: u, body: JSON.parse(String(init?.body)) });
    if (m === "GET" && u.includes("/transitions")) return res(200, { transitions });
    if (m === "GET") return res(200, { fields: { status: { statusCategory: { key: epicDone ? "done" : "new" } } } });
    if (u.includes("/transitions")) return res(204, null);
    return res(201, { key: "ESC-99" });
  });
  return { fetch, posted };
}

const t = (id: string, key: string): Transition => ({ id, to: { statusCategory: { key } } });

describe("JiraEscalator (unit)", () => {
  it("prefers an in-progress transition over a to-do one when reopening", async () => {
    const f = fake([t("41", "done"), t("11", "new"), t("31", "indeterminate")]);
    await new JiraEscalator({ fetch: f.fetch as unknown as typeof fetch, env: ENV, facts }).escalate(input());
    expect(f.posted[0]?.body).toEqual({ transition: { id: "31" } });
  });

  it("falls back to a to-do transition when no in-progress one exists", async () => {
    const f = fake([t("41", "done"), t("11", "new")]);
    await new JiraEscalator({ fetch: f.fetch as unknown as typeof fetch, env: ENV, facts }).escalate(input());
    expect(f.posted[0]?.body).toEqual({ transition: { id: "11" } });
  });

  it("closed epic with no non-done transition: clear error, nothing created", async () => {
    const f = fake([t("41", "done")]);
    await expect(
      new JiraEscalator({ fetch: f.fetch as unknown as typeof fetch, env: ENV, facts }).escalate(input()),
    ).rejects.toThrow(/reopen.*ESC-1/);
    expect(f.posted).toHaveLength(0);
  });

  it("network failure: error names the request, never the token", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("getaddrinfo ENOTFOUND");
    });
    const err = await new JiraEscalator({ fetch: fetch as unknown as typeof globalThis.fetch, env: ENV, facts })
      .escalate(input())
      .catch((e: unknown) => e as Error);
    expect((err as Error).message).toMatch(/GET .*ESC-1.*ENOTFOUND/);
    expect(`${(err as Error).message}${(err as Error).stack}`).not.toContain(TOKEN);
  });

  it("sends an ADF description, a Story for Rejected, and logs the key", async () => {
    const f = fake([], false);
    const logs: string[] = [];
    const r = await new JiraEscalator({
      fetch: f.fetch as unknown as typeof fetch,
      env: ENV,
      facts,
      log: (l) => logs.push(l),
    }).escalate(input());
    expect(r.issueKey).toBe("ESC-99");
    const fields = (f.posted[0]?.body as { fields: Record<string, unknown> } | undefined)?.fields ?? {};
    expect(fields.issuetype).toEqual({ name: "Story" });
    expect((fields.description as { type: string; version: number }).type).toBe("doc");
    expect(JSON.stringify(fields.description)).toContain("rejected by owner");
    expect(logs.join("\n")).toContain("ESC-99");
  });
});
