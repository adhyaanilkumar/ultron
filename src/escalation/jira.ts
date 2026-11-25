import { readFileSync } from "node:fs";
import type { Facts } from "../facts.js";
import { setEscalationIssue, writeEscalationDoc } from "./doc.js";
import type { EscalationInput, EscalationResult, Escalator } from "./types.js";

export interface JiraEscalatorOptions {
  /** Injected so tests never reach the network. */
  fetch: typeof fetch;
  /** Read for `JIRA_EMAIL` + `JIRA_API_TOKEN`; there is no `process.env` fallback. */
  env: Record<string, string | undefined>;
  /** `jira.site`, `jira.project`, `jira.epic` from `reference/facts.yaml`. */
  facts: Facts;
  project?: string;
  epic?: string;
  log?: (line: string) => void;
}

interface Transition {
  id: string;
  name?: string;
  to?: { name?: string; statusCategory?: { key?: string } };
}

const API = "/rest/api/3";

/**
 * Read a credential from the injected env. Surrounding whitespace (a CRLF .env
 * line) is trimmed; anything still containing whitespace or control characters
 * is refused. Errors name the variable, never its value.
 */
function requireEnv(env: Record<string, string | undefined>, name: string): string {
  const v = env[name]?.trim();
  if (v === undefined || v === "") {
    throw new Error(`JiraEscalator: environment variable ${name} is not set (needs JIRA_EMAIL and JIRA_API_TOKEN)`);
  }
  if (/[\s\p{Cc}]/u.test(v)) {
    throw new Error(`JiraEscalator: environment variable ${name} contains whitespace or control characters`);
  }
  return v;
}

const REDACTED = "[REDACTED]";

/**
 * Every form a credential can leak in: raw env values, the trimmed values, the
 * `email:token` pair and its Base64 (the `Basic …` header value). Longest first,
 * so a containing form is replaced before its parts.
 */
export function secretForms(rawEmail: string | undefined, rawToken: string | undefined): string[] {
  const tokens = [rawToken, rawToken?.trim()].filter((t): t is string => !!t && t.trim() !== "");
  const emails = [rawEmail, rawEmail?.trim()].filter((e): e is string => !!e && e.trim() !== "");
  const forms = new Set<string>(tokens);
  for (const t of tokens) {
    for (const e of emails) {
      forms.add(`${e}:${t}`);
      forms.add(Buffer.from(`${e}:${t}`).toString("base64"));
    }
  }
  return [...forms].filter((f) => f.length >= 4).sort((a, b) => b.length - a.length);
}

/** Replace every secret form in `text` with [REDACTED]. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join(REDACTED);
  return out;
}

function redactDeep<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === "string") return redact(value, secrets) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, secrets)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, secrets)])) as T;
  }
  return value;
}

/** Jira's error payload as one line: `errorMessages` and `errors` fields. */
function jiraMessage(text: string): string {
  try {
    const body = JSON.parse(text) as { errorMessages?: unknown; errors?: unknown };
    const parts: string[] = [];
    if (Array.isArray(body.errorMessages)) parts.push(...body.errorMessages.map(String));
    if (body.errors && typeof body.errors === "object") {
      for (const [k, v] of Object.entries(body.errors)) parts.push(`${k}: ${String(v)}`);
    }
    if (parts.length > 0) return parts.join("; ");
  } catch {
    // not JSON; fall through to the raw text
  }
  return text.slice(0, 500);
}

/**
 * Escalator that writes the `Escalation` doc, then files a Jira issue under the
 * epic: a Story for `Rejected`, a Bug for every other kind. A closed epic is
 * reopened first. The issue key is written back into the doc.
 */
export class JiraEscalator implements Escalator {
  private readonly opts: JiraEscalatorOptions;

  constructor(opts: JiraEscalatorOptions) {
    this.opts = opts;
  }

  async escalate(input: EscalationInput): Promise<EscalationResult> {
    const { env } = this.opts;
    const email = requireEnv(env, "JIRA_EMAIL");
    const token = requireEnv(env, "JIRA_API_TOKEN");
    const secrets = secretForms(env.JIRA_EMAIL, env.JIRA_API_TOKEN);
    try {
      return await this.file(redactDeep(input, secrets), email, token, secrets);
    } catch (e) {
      // Transport errors and Jira bodies can echo the Authorization header.
      throw new Error(redact(e instanceof Error ? e.message : String(e), secrets));
    }
  }

  private async file(
    input: EscalationInput,
    email: string,
    token: string,
    secrets: readonly string[],
  ): Promise<EscalationResult> {
    const { facts } = this.opts;
    const project = this.opts.project ?? facts.jira.project;
    const epic = this.opts.epic ?? facts.jira.epic;
    const auth = `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;
    const request = (method: "GET" | "POST", path: string, body?: unknown) =>
      this.request(auth, secrets, method, path, body);
    const log = (line: string) => this.log(redact(line, secrets));

    const doc = await writeEscalationDoc(input);
    log(`escalation ${doc.id} written: ${doc.path}`);

    await this.reopenIfDone(request, log, epic);

    const created = (await request("POST", `${API}/issue`, {
      fields: {
        project: { key: project },
        parent: { key: epic },
        issuetype: { name: input.kind === "Rejected" ? "Story" : "Bug" },
        summary:
          `[ultron] ${input.className}.${input.method} (${input.objectId ?? "program"}) escalated: ${input.kind}`.slice(
            0,
            250,
          ),
        description: adfCodeBlock(readFileSync(doc.path, "utf8")),
      },
    })) as { key?: unknown };
    if (typeof created.key !== "string" || created.key === "") {
      throw new Error(`Jira POST ${API}/issue returned no issue key`);
    }
    setEscalationIssue(doc.path, created.key);
    log(`escalation ${doc.id} filed as ${created.key} under ${epic}`);
    return { ...doc, issueKey: created.key };
  }

  private async reopenIfDone(
    request: (method: "GET" | "POST", path: string, body?: unknown) => Promise<unknown>,
    log: (line: string) => void,
    epic: string,
  ): Promise<void> {
    const issue = (await request("GET", `${API}/issue/${encodeURIComponent(epic)}?fields=status`)) as {
      fields?: { status?: { statusCategory?: { key?: string } } };
    };
    if (issue.fields?.status?.statusCategory?.key !== "done") return;

    const { transitions = [] } = (await request("GET", `${API}/issue/${encodeURIComponent(epic)}/transitions`)) as {
      transitions?: Transition[];
    };
    const category = (t: Transition) => t.to?.statusCategory?.key;
    const pick =
      transitions.find((t) => category(t) === "indeterminate") ?? transitions.find((t) => category(t) === "new");
    if (!pick) throw new Error(`Jira: cannot reopen epic ${epic}: no transition to a non-done status`);
    await request("POST", `${API}/issue/${encodeURIComponent(epic)}/transitions`, { transition: { id: pick.id } });
    log(`reopened epic ${epic} via transition ${pick.id}${pick.name ? ` (${pick.name})` : ""}`);
  }

  /** One REST call. Errors carry method, path, status and Jira's message; never headers. */
  private async request(
    auth: string,
    secrets: readonly string[],
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const url = `https://${this.opts.facts.jira.site}${path}`;
    const headers: Record<string, string> = { Authorization: auth, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await this.opts.fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw new Error(redact(`Jira ${method} ${path} failed: ${e instanceof Error ? e.message : String(e)}`, secrets));
    }
    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        redact(`Jira ${method} ${path} failed: ${res.status} ${res.statusText}: ${jiraMessage(text)}`.trim(), secrets),
      );
    }
    if (text === "") return {};
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return {};
    }
  }

  private log(line: string): void {
    this.opts.log?.(`jira: ${line}`);
  }
}

/** Minimal Atlassian Document Format: the doc text as one code block (v3 needs ADF). */
function adfCodeBlock(text: string): unknown {
  return {
    type: "doc",
    version: 1,
    content: [{ type: "codeBlock", attrs: { language: "markdown" }, content: [{ type: "text", text }] }],
  };
}
