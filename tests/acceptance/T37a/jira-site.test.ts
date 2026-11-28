// T37a criterion 4 (tester, 2026-11-28): the Jira site comes from outside the shipped files.
//   reference/facts.yaml keeps its `jira:` block, with the placeholder site `example.atlassian.net`.
//   ULTRON_JIRA_SITE (and the optional ULTRON_JIRA_PROJECT, ULTRON_JIRA_EPIC) override facts.yaml. They are read
//   from the env the escalator is GIVEN (JiraEscalatorOptions.env, which the CLI fills from its io env), never
//   from process.env, the same rule as JIRA_EMAIL / JIRA_API_TOKEN.
//   With the placeholder site and no ULTRON_JIRA_SITE, the escalator refuses before any network call with one line
//   that names ULTRON_JIRA_SITE, the same way it refuses when the credentials are missing (no doc, same exit code).
// No network: every fetch is a stub, and globalThis.fetch throws. Developers never edit this folder.
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { type EscalationInput, JiraEscalator } from "../../../src/escalation/index.js";
import { type Facts, loadFacts } from "../../../src/facts.js";
import { loadCli, makeProject, type Project, sink } from "../T16/helpers.js";
import { REPO } from "./helpers.js";

const PLACEHOLDER = "example.atlassian.net";
const SITE = "t37a-probe.atlassian.net";
const CREDS = { JIRA_EMAIL: "t37a@example.com", JIRA_API_TOKEN: "t37a-token-not-real-0000" };

const placeholderFacts = (): Facts => ({
  date: "2026-11-28",
  models: { opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5" },
  inr: { usd_rate: 92.7, estimate: true, as_of: "2026-11-25" },
  jira: { site: PLACEHOLDER, project: "ESC", epic: "ESC-1" },
});

function input(): EscalationInput {
  return {
    runDir: join(mkdtempSync(join(tmpdir(), "t37a jira ")), ".ultron", "runs", "run-1"),
    className: "Developer",
    objectId: "dev-1",
    method: "build",
    kind: "CommandFailed",
    rounds: [{ round: 1, did: "wrote code", error: "tests failed" }],
    lastErrors: ["tests failed"],
  };
}

interface Seen {
  url: string;
  method: string;
  body: unknown;
}

/** A Jira stub: the epic is open, an issue create returns ESC-77. */
function stub() {
  const calls: Seen[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ url: String(url), method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (method === "GET")
      return new Response(JSON.stringify({ fields: { status: { statusCategory: { key: "new" } } } }));
    return new Response(JSON.stringify({ key: "ESC-77" }), { status: 201 });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

const creates = (calls: Seen[]) => calls.filter((c) => c.method === "POST" && /\/issue$/.test(new URL(c.url).pathname));
const fieldsOf = (c: Seen | undefined) => (c?.body as { fields: Record<string, { key?: string }> } | undefined)?.fields;

let globalFetch: ReturnType<typeof vi.fn>;
beforeEach(() => {
  globalFetch = vi.fn(async () => {
    throw new Error("T37a: a real network call was attempted");
  });
  vi.stubGlobal("fetch", globalFetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function refusal(env: Record<string, string>, facts: Facts = placeholderFacts()) {
  const s = stub();
  const inp = input();
  const err = await new JiraEscalator({ fetch: s.fetch, env, facts })
    .escalate(inp)
    .then(() => undefined)
    .catch((e: unknown) => e as Error);
  const written = existsSync(inp.runDir) ? readdirSync(inp.runDir, { recursive: true }).map(String).sort() : [];
  return { err, calls: s.calls, written };
}

// ================================================================== the shipped facts file

describe("T37a c4 reference/facts.yaml ships a placeholder site", () => {
  it("[consumer] the jira block keeps site, project, epic; site is example.atlassian.net", () => {
    const y = parseYaml(readFileSync(join(REPO, "reference", "facts.yaml"), "utf8")) as {
      jira: Record<string, unknown>;
    };
    expect(Object.keys(y.jira).sort()).toEqual(["epic", "project", "site"]);
    expect(y.jira.site).toBe(PLACEHOLDER);
    expect(y.jira.project).toBe("ESC");
    expect(y.jira.epic).toBe("ESC-1");
  });

  it("[indirection] no line of facts.yaml (comments too) names the owner's site", () => {
    const t = readFileSync(join(REPO, "reference", "facts.yaml"), "utf8");
    expect(t).not.toMatch(/adhyas|45421657/i);
    expect(t.match(/[a-z0-9-]+\.atlassian\.net/gi) ?? []).toEqual([PLACEHOLDER]);
  });

  it("[indirection] loadFacts() returns the file as written: it does not read process.env.ULTRON_JIRA_SITE", () => {
    vi.stubEnv("ULTRON_JIRA_SITE", "from-process-env.atlassian.net");
    expect(loadFacts().jira.site).toBe(PLACEHOLDER);
  });
});

// ================================================================== JiraEscalator

describe("T37a c4 JiraEscalator refuses the placeholder site", () => {
  it("[missing] placeholder site, credentials set, no ULTRON_JIRA_SITE: one line naming ULTRON_JIRA_SITE, no fetch", async () => {
    const r = await refusal({ ...CREDS });
    expect(r.err, "escalate must reject").toBeInstanceOf(Error);
    expect(r.err?.message).toMatch(/ULTRON_JIRA_SITE/);
    expect(r.err?.message, "one line").not.toMatch(/[\r\n]/);
    expect(r.err?.message, "never the token").not.toContain(CREDS.JIRA_API_TOKEN);
    expect(r.calls).toEqual([]);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("[consumer] it refuses like the missing-credentials path: same files written (none), no fetch either way", async () => {
    const noCreds = await refusal({ ULTRON_JIRA_SITE: SITE });
    const noSite = await refusal({ ...CREDS });
    expect(noCreds.err?.message).toMatch(/JIRA_EMAIL|JIRA_API_TOKEN/);
    expect(noSite.written).toEqual(noCreds.written);
    expect([noCreds.calls, noSite.calls]).toEqual([[], []]);
  });

  it.each([
    ["empty", ""],
    ["blank", "   "],
    ["the placeholder itself", PLACEHOLDER],
    ["the placeholder in another case", "EXAMPLE.Atlassian.NET"],
  ])("[missing] ULTRON_JIRA_SITE %s: refused, naming ULTRON_JIRA_SITE, no fetch", async (_what, value) => {
    const r = await refusal({ ...CREDS, ULTRON_JIRA_SITE: value });
    expect(r.err?.message).toMatch(/ULTRON_JIRA_SITE/);
    expect(r.calls).toEqual([]);
  });

  it.each([
    ["a URL with a scheme", `https://${SITE}`],
    ["a path after the host", `${SITE}/rest`],
    ["a user part", `someone@${SITE}`],
    ["a space inside", "t37a probe.atlassian.net"],
    ["a control character", `t37a${String.fromCodePoint(7)}.atlassian.net`],
  ])(
    "[wrong type] ULTRON_JIRA_SITE with %s is not a host name: refused, naming ULTRON_JIRA_SITE, no fetch",
    async (_w, value) => {
      const r = await refusal({ ...CREDS, ULTRON_JIRA_SITE: value });
      expect(r.err?.message).toMatch(/ULTRON_JIRA_SITE/);
      expect(r.calls).toEqual([]);
    },
  );

  it("[indirection] ULTRON_JIRA_SITE set only in process.env (not in the env given): still refused", async () => {
    vi.stubEnv("ULTRON_JIRA_SITE", SITE);
    const r = await refusal({ ...CREDS });
    expect(r.err?.message).toMatch(/ULTRON_JIRA_SITE/);
    expect(r.calls).toEqual([]);
  });
});

describe("T37a c4 JiraEscalator with ULTRON_JIRA_* set: behaviour as before, at that site", () => {
  it("[consumer] every request goes to https://<ULTRON_JIRA_SITE>; the issue lands in facts' project and epic", async () => {
    const s = stub();
    const r = await new JiraEscalator({
      fetch: s.fetch,
      env: { ...CREDS, ULTRON_JIRA_SITE: SITE },
      facts: placeholderFacts(),
    }).escalate(input());
    expect(r.issueKey).toBe("ESC-77");
    expect(s.calls.length).toBeGreaterThan(0);
    for (const c of s.calls) {
      expect(new URL(c.url).host, c.url).toBe(SITE);
      expect(new URL(c.url).protocol).toBe("https:");
    }
    const f = fieldsOf(creates(s.calls)[0]);
    expect([f?.project?.key, f?.parent?.key]).toEqual(["ESC", "ESC-1"]);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("[wrong type] surrounding whitespace in ULTRON_JIRA_SITE is trimmed (a CRLF .env line)", async () => {
    const s = stub();
    await new JiraEscalator({
      fetch: s.fetch,
      env: { ...CREDS, ULTRON_JIRA_SITE: ` ${SITE}\r\n` },
      facts: placeholderFacts(),
    }).escalate(input());
    expect(s.calls.map((c) => new URL(c.url).host)).toEqual(s.calls.map(() => SITE));
  });

  it("[repeated] ULTRON_JIRA_SITE also overrides a real (non-placeholder) site in a facts file", async () => {
    const s = stub();
    const facts = { ...placeholderFacts(), jira: { site: "own-local.atlassian.net", project: "ESC", epic: "ESC-1" } };
    await new JiraEscalator({ fetch: s.fetch, env: { ...CREDS, ULTRON_JIRA_SITE: SITE }, facts }).escalate(input());
    expect(new Set(s.calls.map((c) => new URL(c.url).host))).toEqual(new Set([SITE]));
  });

  it("[missing] a non-placeholder facts site with no ULTRON_JIRA_SITE still works (the env var is optional)", async () => {
    const s = stub();
    const facts = { ...placeholderFacts(), jira: { site: "own-local.atlassian.net", project: "ESC", epic: "ESC-1" } };
    await new JiraEscalator({ fetch: s.fetch, env: { ...CREDS }, facts }).escalate(input());
    expect(new Set(s.calls.map((c) => new URL(c.url).host))).toEqual(new Set(["own-local.atlassian.net"]));
  });

  it("[consumer] ULTRON_JIRA_PROJECT and ULTRON_JIRA_EPIC override facts.yaml (create fields and the epic lookups)", async () => {
    const s = stub();
    await new JiraEscalator({
      fetch: s.fetch,
      env: { ...CREDS, ULTRON_JIRA_SITE: SITE, ULTRON_JIRA_PROJECT: "ABC", ULTRON_JIRA_EPIC: "ABC-9" },
      facts: placeholderFacts(),
    }).escalate(input());
    const f = fieldsOf(creates(s.calls)[0]);
    expect([f?.project?.key, f?.parent?.key]).toEqual(["ABC", "ABC-9"]);
    const gets = s.calls.filter((c) => c.method === "GET").map((c) => new URL(c.url).pathname);
    expect(gets.length).toBeGreaterThan(0);
    for (const g of gets) expect(g).toContain("/issue/ABC-9");
  });

  it("[repeated] constructor project/epic (the program's `new JiraEscalator(project:, epic:)`) beat ULTRON_JIRA_*", async () => {
    const s = stub();
    await new JiraEscalator({
      fetch: s.fetch,
      env: { ...CREDS, ULTRON_JIRA_SITE: SITE, ULTRON_JIRA_PROJECT: "ABC", ULTRON_JIRA_EPIC: "ABC-9" },
      facts: placeholderFacts(),
      project: "PRG",
      epic: "PRG-3",
    }).escalate(input());
    const f = fieldsOf(creates(s.calls)[0]);
    expect([f?.project?.key, f?.parent?.key]).toEqual(["PRG", "PRG-3"]);
  });

  it("[missing] blank ULTRON_JIRA_PROJECT / ULTRON_JIRA_EPIC fall back to facts.yaml", async () => {
    const s = stub();
    await new JiraEscalator({
      fetch: s.fetch,
      env: { ...CREDS, ULTRON_JIRA_SITE: SITE, ULTRON_JIRA_PROJECT: "", ULTRON_JIRA_EPIC: "  " },
      facts: placeholderFacts(),
    }).escalate(input());
    const f = fieldsOf(creates(s.calls)[0]);
    expect([f?.project?.key, f?.parent?.key]).toEqual(["ESC", "ESC-1"]);
  });
});

// ================================================================== consumer's view: `ultron run`

const PROGRAM = `program J() {
  let esc = new JiraEscalator()
  try {
    raise CommandFailed("needs a ticket")
  } escalate (e) to esc
  return "after"
}
`;

describe("T37a c4 `ultron run` with a JiraEscalator and the shipped facts.yaml", () => {
  let p: Project | undefined;
  afterEach(() => {
    p?.cleanup();
    p = undefined;
  });

  async function run(env: Record<string, string>) {
    p = makeProject();
    const file = p.write("jira.ult", PROGRAM);
    const api = await loadCli();
    const out = sink();
    const err = sink();
    const code = await api.main(
      ["run", file],
      { stdout: out, stderr: err, stdin: Readable.from([]), cwd: p.root, env },
      {
        sdkDriver: () => ({
          // biome-ignore lint/correctness/useYield: a trap driver that fails before yielding anything
          async *run() {
            throw new Error("T37a: no SDK session may start in this test");
          },
        }),
      },
    );
    const cleanup = p;
    p = undefined;
    cleanup.cleanup();
    return { code, all: `${out.text()}${err.text()}` };
  }

  it("[consumer] credentials but no ULTRON_JIRA_SITE: no fetch, a line naming ULTRON_JIRA_SITE, the same exit code as no credentials", async () => {
    const noCreds = await run({});
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (u: unknown) => {
      calls.push(String(u));
      throw new Error("T37a: network blocked");
    });
    const noSite = await run({ ...CREDS });
    expect(calls, noSite.all).toEqual([]);
    expect(noSite.code, noSite.all).not.toBe(0);
    expect(noSite.code, `${noSite.all}\n--- without credentials:\n${noCreds.all}`).toBe(noCreds.code);
    const lines = noSite.all.split(/\r?\n/).filter((l) => l.includes("ULTRON_JIRA_SITE"));
    expect(lines.length, noSite.all).toBeGreaterThan(0);
    expect(noSite.all).not.toContain(CREDS.JIRA_API_TOKEN);
  }, 90_000);

  it("[consumer] with ULTRON_JIRA_SITE in the run's env, the CLI's escalator calls that site (fetch stubbed)", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (u: unknown) => {
      calls.push(String(u));
      return new Response("{}", { status: 500 });
    });
    const r = await run({ ...CREDS, ULTRON_JIRA_SITE: "t37a-cli.atlassian.net" });
    expect(calls.length, r.all).toBeGreaterThan(0);
    expect(new Set(calls.map((c) => new URL(c).host))).toEqual(new Set(["t37a-cli.atlassian.net"]));
  }, 90_000);

  it("[indirection] ULTRON_JIRA_SITE in process.env but not in the run's env: refused, no fetch", async () => {
    vi.stubEnv("ULTRON_JIRA_SITE", "t37a-host.atlassian.net");
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (u: unknown) => {
      calls.push(String(u));
      throw new Error("T37a: network blocked");
    });
    const r = await run({ ...CREDS });
    expect(calls, r.all).toEqual([]);
    expect(r.all).toMatch(/ULTRON_JIRA_SITE/);
  }, 90_000);
});
