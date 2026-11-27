import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { z } from "zod";

/** True when `s` (already YYYY-MM-DD shaped) names a real calendar day. */
function isCalendarDate(s: string): boolean {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "expected an ISO date (YYYY-MM-DD)")
  .refine(isCalendarDate, "expected a real calendar date (YYYY-MM-DD)");

export const FactsSchema = z.object({
  date: isoDate,
  models: z.object({
    opus: z.string().min(1),
    sonnet: z.string().min(1),
    haiku: z.string().min(1),
  }),
  inr: z.object({
    usd_rate: z.number().positive(),
    estimate: z.boolean(),
    as_of: isoDate,
  }),
  jira: z.object({
    site: z.string().min(1),
    project: z.string().min(1),
    epic: z.string().min(1),
  }),
});

export type Facts = z.infer<typeof FactsSchema>;

/**
 * Package root: one level above `src/` (or `dist/` after build). In a checkout that is the repo; in an install it
 * is the installed package, which ships `reference/` (package.json `files`, T34).
 */
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_FACTS_PATH = join(PACKAGE_ROOT, "reference", "facts.yaml");

/**
 * The facts file's text. A missing or unreadable file is one clear Error that names it, with the errno code before
 * the path (`is missing (ENOENT): <path>`), instead of Node's raw `ENOENT: no such file or directory, open ...`.
 */
function readFactsFile(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new Error(
        `the facts file is missing (ENOENT): ${path}. ultron reads its dated facts (date, model names, INR rate, Jira site) from reference/facts.yaml in its package; reinstall ultron or restore the file.`,
      );
    }
    const why = code ?? (e instanceof Error ? e.message : String(e));
    throw new Error(`the facts file cannot be read (${why}): ${path}`);
  }
}

/**
 * Load and validate the dated facts file. Dates are read as strings (YAML 1.2
 * core schema), so `date: 2026-11-24` stays "2026-11-24".
 * Throws an Error naming the file when it is missing or unreadable, and each invalid or missing field.
 */
export function loadFacts(path: string = DEFAULT_FACTS_PATH): Facts {
  const raw: unknown = parse(readFactsFile(path));
  const result = FactsSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new Error(`invalid facts file ${path}: ${issues}`);
  }
  return result.data;
}
