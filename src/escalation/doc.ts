import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import type { EscalationInput, EscalationResult } from "./types.js";

const DOC_NAME = /^E([1-9]\d*)\.md$/;
const FRONTMATTER = /^---\n([\s\S]*?)\n---\n/;

function nextNumber(dir: string): number {
  let max = 0;
  for (const name of readdirSync(dir)) {
    const m = DOC_NAME.exec(name);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

function renderBody(input: EscalationInput, id: string): string {
  const lines = [
    `# Escalation ${id}: ${input.className}.${input.method} (${input.kind})`,
    "",
    `${input.objectId !== undefined ? `Object \`${input.objectId}\`` : "Program code"} of class \`${input.className}\` failed method \`${input.method}\` with \`${input.kind}\`${typeof input.raisedAs === "string" ? ` (raised as \`${input.raisedAs}\`)` : ""} after ${input.rounds.length} round(s).`,
    "",
    "## Rounds",
    "",
  ];
  for (const r of input.rounds) {
    lines.push(`### Round ${r.round}`, "", `- Did: ${r.did}`, `- Error: ${r.error}`, "");
  }
  lines.push("## Last errors", "");
  for (const e of input.lastErrors) lines.push("```text", e, "```", "");
  if (input.links && input.links.length > 0) {
    lines.push("## Links", "");
    for (const l of input.links) lines.push(`- ${l}`);
    lines.push("");
  }
  return lines.join("\n");
}

function renderDoc(frontmatter: Record<string, unknown>, body: string): string {
  return `---\n${stringify(frontmatter, { lineWidth: 0 })}---\n${body}`;
}

/**
 * Write `<runDir>/escalations/E<n>.md` (n = highest existing + 1). The file is
 * created with flag `wx`, so concurrent writers never share a number.
 */
export async function writeEscalationDoc(input: EscalationInput): Promise<EscalationResult> {
  const dir = join(input.runDir, "escalations");
  mkdirSync(dir, { recursive: true });
  for (;;) {
    const id = `E${nextNumber(dir)}`;
    const path = join(dir, `${id}.md`);
    const frontmatter = {
      id,
      class: input.className,
      ...(input.objectId !== undefined ? { object: input.objectId } : {}),
      method: input.method,
      kind: input.kind,
      ...(typeof input.raisedAs === "string" ? { raisedAs: input.raisedAs } : {}),
      rounds: input.rounds.map((r) => ({ round: r.round, did: r.did, error: r.error })),
      lastErrors: [...input.lastErrors],
      links: [...(input.links ?? [])],
    };
    try {
      writeFileSync(path, renderDoc(frontmatter, renderBody(input, id)), { encoding: "utf8", flag: "wx" });
      return { id, path };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}

/** Put the issue key into an escalation doc's frontmatter (`issue:`), keeping the body as is. */
export function setEscalationIssue(path: string, issueKey: string): void {
  const text = readFileSync(path, "utf8");
  const m = FRONTMATTER.exec(text);
  if (!m) throw new Error(`escalation doc ${path} has no YAML frontmatter`);
  const frontmatter = (parse(m[1] ?? "") ?? {}) as Record<string, unknown>;
  frontmatter.issue = issueKey;
  writeFileSync(path, renderDoc(frontmatter, text.slice(m[0].length)), "utf8");
}

const ESCALATION_ID = /^E[1-9]\d*$/;

/**
 * T27 (decision 51): marks escalation `id` of the run resolved (a later try of its task passed) by writing
 * `resolved: <note>` into the doc's frontmatter; the body is kept. Throws for an id that is not `E<n>` or a doc
 * that is missing or has no frontmatter.
 */
export function resolveEscalationDoc(runDir: string, id: string, note: string): string {
  if (!ESCALATION_ID.test(id)) throw new Error(`${JSON.stringify(id)} is not an escalation id (E1, E2, ...)`);
  const path = join(runDir, "escalations", `${id}.md`);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error(`escalation ${id} has no doc at ${path}`);
  }
  const m = FRONTMATTER.exec(text);
  if (!m) throw new Error(`escalation doc ${path} has no YAML frontmatter`);
  const frontmatter = (parse(m[1] ?? "") ?? {}) as Record<string, unknown>;
  frontmatter.resolved = note;
  writeFileSync(path, renderDoc(frontmatter, text.slice(m[0].length)), "utf8");
  return path;
}

/** True when the escalation's doc says `resolved`. A missing or unreadable doc is not resolved. */
export function isResolved(e: EscalationResult): boolean {
  try {
    const m = FRONTMATTER.exec(readFileSync(e.path, "utf8"));
    const fm = m ? (parse(m[1] ?? "") as Record<string, unknown> | null) : null;
    return typeof fm?.resolved === "string";
  } catch {
    return false;
  }
}

/** The escalations still open at the end of a run: exit 3 only when this is not empty (spec 5.5, T27). */
export function openEscalations(list: readonly EscalationResult[]): EscalationResult[] {
  return list.filter((e) => !isResolved(e));
}
