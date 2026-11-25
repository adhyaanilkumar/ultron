// contract.json and A2A card.json for a concrete class (spec 2, 4). A2A 1.0 Agent Card fields checked against
// a2a-protocol.org on 2026-11-25; A2A has no schema field on a skill, so `inputSchema` / `outputSchema` are the
// Vision extension. The card has no service URL: objects are reached through the ultron runtime, not HTTP.
import type { AgentCard, ClassIR, Contract, MethodIR } from "./ir.js";

/** Error kinds a prompt method call may raise (spec 4, Errors row). */
export const PROMPT_METHOD_ERRORS = [
  "ContractViolation",
  "MaxTurns",
  "Budget",
  "ApiError",
  "UsageLimit",
  "Stalled",
  "GuardViolation",
];
/** Error kinds a native (TypeScript) method call may raise. */
export const NATIVE_METHOD_ERRORS = ["ContractViolation", "Raised"];

export const CARD_VERSION = "0.0.1";
const JSON_MODE = "application/json";

/** T13: tools that write files, so a `parallel for` write claim can deny them. */
const WRITE_TOOLS = new Set(["Write", "Edit", "NotebookEdit"]);

/** True when the class may write workspace files: a write tool and a workspace rule that grants writes. */
export function mayWriteWorkspace(ir: Pick<ClassIR, "tools" | "workspace">): boolean {
  if (!ir.tools.some((t) => WRITE_TOOLS.has(t))) return false;
  const w = ir.workspace as unknown;
  if (w === "write") return true;
  if (w === null || typeof w !== "object" || Array.isArray(w)) return false;
  const globs = (w as { write?: unknown }).write;
  return Array.isArray(globs) && globs.length > 0;
}

/**
 * Error kinds of one method. A prompt method of a class that may write the workspace can also raise
 * WriteConflict (T13: the path guard denies a write another `parallel for` iteration claimed).
 */
export function errorsOf(method: MethodIR, ir?: Pick<ClassIR, "tools" | "workspace">): string[] {
  if (method.native) return [...NATIVE_METHOD_ERRORS];
  return ir && mayWriteWorkspace(ir) ? [...PROMPT_METHOD_ERRORS, "WriteConflict"] : [...PROMPT_METHOD_ERRORS];
}

export function contractOf(ir: ClassIR): Contract {
  const methods: Contract["methods"] = {};
  for (const m of Object.values(ir.methods)) {
    Object.defineProperty(methods, m.name, {
      value: { input: structuredClone(m.input), output: structuredClone(m.output), errors: errorsOf(m, ir) },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return { class: ir.name, tools: [...ir.tools], methods };
}

export function cardOf(ir: ClassIR): AgentCard {
  return {
    name: ir.name,
    description: ir.doc ?? (ir.prompt || `Vision agent ${ir.name}.`),
    version: CARD_VERSION,
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: [JSON_MODE],
    defaultOutputModes: [JSON_MODE],
    skills: Object.values(ir.methods).map((m) => ({
      id: m.name,
      name: m.name,
      description: m.doc ?? m.prompt ?? `${ir.name}.${m.name}`,
      tags: [ir.name, m.native ? "native" : "prompt"],
      inputModes: [JSON_MODE],
      outputModes: [JSON_MODE],
      inputSchema: structuredClone(m.input),
      outputSchema: structuredClone(m.output),
    })),
  };
}
