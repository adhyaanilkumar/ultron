// Interpreter values and errors (spec 4, 5.1 runtime/interpreter). A value is JSON data or an ObjHandle;
// the wrapper class means an object literal can never pose as an object.
import { ERROR_KINDS, type ErrorKind } from "../escalation/index.js";
import type { ObjectRef } from "./objects.js";

export class ObjHandle {
  constructor(readonly ref: ObjectRef) {}
}

/** Errors the runtime itself raises and that a `try` never catches. */
export type FatalKind = "ProgramError" | "LimitExceeded" | "Internal";
export type UltronKind = ErrorKind | FatalKind;

/** The failing method call behind an error, for the Escalation input. */
export interface CallSite {
  className: string;
  method: string;
  /** Omitted when no object is involved (a raise with no object used in the round). */
  objectId?: string;
}

export class UltronError extends Error {
  readonly kind: UltronKind;
  /** Error lines behind this failure (Ajv errors, SDK errors). */
  readonly errors: string[];
  call?: CallSite;
  /** What the failing step tried, for the Escalation round (set by `raise`). */
  did?: string;
  /** A user `raise K(..)` of a kind programs may not raise becomes `Raised`; this keeps K (decision 39). */
  raisedAs?: string;
  constructor(kind: UltronKind, message: string, errors: string[] = [], options?: { cause?: unknown }) {
    super(message, options);
    this.name = "UltronError";
    this.kind = kind;
    this.errors = errors;
  }

  /** UsageLimit pauses the run; the fatal kinds are program bugs or runtime limits. */
  get catchable(): boolean {
    return isErrorKind(this.kind) && this.kind !== "UsageLimit";
  }
}

export function isErrorKind(k: unknown): k is ErrorKind {
  return typeof k === "string" && (ERROR_KINDS as readonly string[]).includes(k);
}

export const programError = (message: string) => new UltronError("ProgramError", message);

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Sets an own enumerable property, so a key named `__proto__` stays data. */
export function setKey(o: Record<string, unknown>, k: string, v: unknown): void {
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
}

export function objectString(ref: ObjectRef): string {
  return `ult://${ref.class}/${ref.id}`;
}

/** Call data: handles become `ult://<Class>/<id>` strings (handle params are typed as strings). Iterative copy. */
export function toData(v: unknown): unknown {
  return convert(v, (h) => objectString(h.ref));
}

/** The program's result: handles become plain ObjectRef copies. */
export function toResult(v: unknown): unknown {
  return convert(v, (h) => ({ ...h.ref }));
}

function convert(v: unknown, handle: (h: ObjHandle) => unknown): unknown {
  if (v instanceof ObjHandle) return handle(v);
  if (Array.isArray(v)) return v.map((x) => convert(x, handle));
  if (isPlainObject(v)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v)) setKey(out, k, convert(v[k], handle));
    return out;
  }
  return v;
}

/** Copies a value (data deep, handles shared), so fn params never alias the caller's variables. */
export function copyValue(v: unknown): unknown {
  return convert(v, (h) => h);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a instanceof ObjHandle || b instanceof ObjHandle) {
    return a instanceof ObjHandle && b instanceof ObjHandle && a.ref.dir === b.ref.dir && a.ref.class === b.ref.class;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => deepEqual(x, b[i]));
  }
  if (isPlainObject(a) || isPlainObject(b)) {
    if (!isPlainObject(a) || !isPlainObject(b)) return false;
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    return ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return a === b;
}

/** A short description of a value for error messages. */
export function describe(v: unknown): string {
  if (v instanceof ObjHandle) return `object ${v.ref.class}/${v.ref.id}`;
  if (v === undefined) return "no value";
  let s: string;
  try {
    s = JSON.stringify(v) ?? String(v);
  } catch {
    s = String(v);
  }
  return s.length > 200 ? `${s.slice(0, 200)}...` : s;
}

export function typeName(v: unknown): string {
  if (v instanceof ObjHandle) return "object";
  if (v === null || v === undefined) return "no value";
  if (Array.isArray(v)) return "list";
  if (typeof v === "string") return "text";
  if (typeof v === "boolean") return "bool";
  return typeof v;
}
