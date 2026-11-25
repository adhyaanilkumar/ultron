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
