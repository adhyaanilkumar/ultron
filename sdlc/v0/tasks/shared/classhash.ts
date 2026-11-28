// Shared by T09 (writes object.json.classHash) and T10 (checks it before resume).
// Both tasks copy this file byte for byte to src/runtime/classhash.ts so the merge is clean.
import { createHash } from "node:crypto";
import type { ClassIR } from "../compiler/ir.js";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    // Null prototype: a key named __proto__ (commands:, workspace:) is kept as an own property.
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) out[key] = canonical(item);
    }
    return out;
  }
  return value;
}

/** sha256 hex of the ClassIR as JSON with sorted keys; equal for structurally equal IRs. */
export function classHash(ir: ClassIR): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(ir)))
    .digest("hex");
}
