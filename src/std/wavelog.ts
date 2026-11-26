// T27 (spec decision 51): std/sdlc.vis `WaveLog`, one wave's record for its end-of-wave gate. ultron has no list
// append, so a program cannot collect what its `parallel for` did; these natives keep it in the object's own
// `public/report.md` (a `WaveReport` doc), which is also the gate's subject. The report is the only state: each
// call reads it, changes it and writes it back synchronously, so calls from parallel iterations never interleave.
// On resume the journal replays these calls without running them, and the report on disk already holds their
// effect. No git, Bash, network or session here.
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { parseRef } from "../compiler/schema.js";
import { parseState } from "../guard/docparse.js";
import type { NativeRegistry } from "../runtime/natives.js";
import type { ObjectRef } from "../runtime/objects.js";
import { cleanText } from "./text.js";

const FILE = "report.md";

interface WaveEscalation {
  id: string;
  task: string;
  kind: string;
  status: "open" | "retried" | "fixed";
  doc?: string;
}

interface Report {
  tasks: string;
  waves: unknown[];
  wave: string[];
  passed: string[];
  escalated: string[];
  escalations: WaveEscalation[];
  notes: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const texts = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function file(self: ObjectRef): string {
  return join(self.dir, "public", FILE);
}

/** The constructor args (object.json): the wave's task ids and the TaskList ref. */
function fromArgs(self: ObjectRef): Report {
  const o = JSON.parse(readFileSync(join(self.dir, "object.json"), "utf8")) as unknown;
  const args = isObj(o) && isObj(o.args) ? o.args : {};
  const wave = isObj(args.wave) && Array.isArray(args.wave.tasks) ? args.wave.tasks : [];
  const ids = wave.flatMap((t) => (isObj(t) && typeof t.id === "string" ? [t.id] : []));
  if (typeof args.tasks !== "string") throw new Error(`WaveLog ${self.id}: object.json has no tasks ref`);
  return {
    tasks: args.tasks,
    waves: wavesOf(self, args.tasks),
    wave: ids,
    passed: [],
    escalated: [],
    escalations: [],
    notes: [],
  };
}

/** The `waves` of the TaskList doc that `ref` names (under the same `.agents/` as this object). */
function wavesOf(self: ObjectRef, ref: string): unknown[] {
  const r = parseRef(ref);
  if (!r) throw new Error(`WaveLog ${self.id}: ${JSON.stringify(ref)} is not a vis:// doc ref`);
  const agents = dirname(dirname(self.dir));
  const p = parseState("doc", readFileSync(join(agents, r.className, r.id, r.access, ...r.segments), "utf8"));
  const fm = p.ok ? p.value : undefined;
  if (!isObj(fm) || !Array.isArray(fm.waves)) throw new Error(`WaveLog ${self.id}: ${ref} has no waves`);
  return fm.waves;
}

/** The report on disk, or a fresh one from the constructor args when the file is still the empty template. */
function load(self: ObjectRef): Report {
  let text = "";
  try {
    text = readFileSync(file(self), "utf8");
  } catch {
    return fromArgs(self);
  }
  const p = parseState("doc", text);
  const fm = p.ok ? p.value : undefined;
  if (!isObj(fm) || typeof fm.tasks !== "string") return fromArgs(self);
  const escalations = (Array.isArray(fm.escalations) ? fm.escalations : []).flatMap((e): WaveEscalation[] => {
    if (!isObj(e) || typeof e.id !== "string" || typeof e.task !== "string" || typeof e.kind !== "string") return [];
    const status = e.status === "fixed" || e.status === "retried" ? e.status : "open";
    return [{ id: e.id, task: e.task, kind: e.kind, status, ...(typeof e.doc === "string" ? { doc: e.doc } : {}) }];
  });
  return {
    tasks: fm.tasks,
    waves: Array.isArray(fm.waves) ? fm.waves : wavesOf(self, fm.tasks),
    wave: texts(fm.wave),
    passed: texts(fm.passed),
    escalated: texts(fm.escalated),
    escalations,
    notes: [],
  };
}

function note(e: WaveEscalation): string {
  return cleanText([e.id, e.task, e.kind, e.status, ...(e.doc ? [e.doc] : [])].join("  "));
}

function body(r: Report): string {
  const lines = ["# Wave report", "", `Tasks: ${r.wave.join(", ")}.`, ""];
  lines.push(`Passed: ${r.passed.length > 0 ? r.passed.join(", ") : "none"}.`, "");
  lines.push(`Escalated (re-run on \`changes\`): ${r.escalated.length > 0 ? r.escalated.join(", ") : "none"}.`, "");
  if (r.escalations.length > 0) {
    lines.push("## Escalations", "");
    for (const e of r.escalations) lines.push(`- ${note(e)}`);
    lines.push("");
  }
  return lines.join("\n");
}

function save(self: ObjectRef, r: Report): void {
  r.notes = r.escalations.map(note);
  const fm = {
    tasks: r.tasks,
    waves: r.waves,
    wave: r.wave,
    passed: r.passed,
    escalated: r.escalated,
    escalations: r.escalations,
    notes: r.notes,
  };
  const text = `---\n${stringify(fm, { lineWidth: 0 })}---\n${body(r)}`;
  const target = file(self);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

function taskOf(self: ObjectRef, r: Report, args: Record<string, unknown>): string {
  const t = args.task;
  if (typeof t !== "string" || !r.wave.includes(t)) {
    throw new Error(`WaveLog ${self.id}: task ${JSON.stringify(t)} is not in this wave (${r.wave.join(", ")})`);
  }
  return t;
}

const without = (list: string[], x: string) => list.filter((y) => y !== x);

/** Registers the `WaveLog` natives (std/sdlc.vis). Reads nothing at registration time. */
export function registerWaveLog(registry: NativeRegistry): void {
  registry.register("WaveLog", "due", (self, args) => {
    const r = load(self);
    return !r.passed.includes(taskOf(self, r, args));
  });
  registry.register("WaveLog", "passed", (self, args) => {
    const r = load(self);
    const t = taskOf(self, r, args);
    r.escalated = without(r.escalated, t);
    if (!r.passed.includes(t)) r.passed.push(t);
    for (const e of r.escalations) if (e.task === t) e.status = "fixed";
    save(self, r);
    return true;
  });
  registry.register("WaveLog", "escalated", (self, args) => {
    const r = load(self);
    const t = taskOf(self, r, args);
    const id = args.escalation;
    if (typeof id !== "string" || !/^E[1-9]\d*$/.test(id)) {
      throw new Error(`WaveLog ${self.id}: ${JSON.stringify(id)} is not an escalation id (E1, E2, ...)`);
    }
    r.passed = without(r.passed, t);
    if (!r.escalated.includes(t)) r.escalated.push(t);
    for (const e of r.escalations) if (e.task === t && e.status === "open") e.status = "retried";
    if (!r.escalations.some((e) => e.id === id)) {
      r.escalations.push({
        id,
        task: t,
        kind: String(args.kind),
        status: "open",
        ...(typeof args.doc === "string" ? { doc: args.doc } : {}),
      });
    }
    save(self, r);
    return true;
  });
  registry.register("WaveLog", "fixed", (self) =>
    load(self)
      .escalations.filter((e) => e.status === "fixed")
      .map((e) => e.id),
  );
  registry.register("WaveLog", "limit", (self, args) => {
    const r = load(self);
    const ids = (w: unknown) =>
      isObj(w) && Array.isArray(w.tasks) ? w.tasks.map((t) => (isObj(t) ? String(t.id) : "")).join(",") : "";
    const i = r.waves.findIndex((w) => ids(w) === r.wave.join(","));
    const which = i >= 0 ? `Wave ${i + 1} of ${r.waves.length}` : "Wave";
    return cleanText(
      `${which} (${r.wave.join(", ")}): the re-run limit of ${String(args.max)} was reached (decision 52); ` +
        "fix the cause, then resume or start the run again.",
    );
  });
  registry.register("WaveLog", "report", (self) => {
    save(self, load(self));
    return `vis://${self.class}/${self.id}/public/${FILE}`;
  });
}
