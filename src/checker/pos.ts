import { type CstNode, GrammarUtils } from "langium";

/**
 * A loose view of an AST node. The checker reads every property through the accessors below, so a
 * recovered (partial) AST with missing properties never throws.
 */
export type Node = { readonly $type?: string; readonly $cstNode?: CstNode; readonly [key: string]: unknown };

export interface Position {
  line: number;
  column: number;
}

export interface RefInfo {
  text: string;
  pos: Position;
}

const START: Position = { line: 1, column: 1 };

export function isNode(v: unknown): v is Node {
  return typeof v === "object" && v !== null && typeof (v as { $type?: unknown }).$type === "string";
}

export function arr(n: Node | undefined, key: string): Node[] {
  const v = n?.[key];
  return Array.isArray(v) ? v.filter(isNode) : [];
}

export function obj(n: Node | undefined, key: string): Node | undefined {
  const v = n?.[key];
  return isNode(v) ? v : undefined;
}

export function str(n: Node | undefined, key: string): string | undefined {
  const v = n?.[key];
  return typeof v === "string" ? v : undefined;
}

export function strs(n: Node | undefined, key: string): string[] {
  const v = n?.[key];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

export function flag(n: Node | undefined, key: string): boolean {
  return n?.[key] === true;
}

export function is(n: Node | undefined, ...types: string[]): n is Node {
  return !!n && types.includes(n.$type ?? "");
}

function cstPos(cst: CstNode | undefined): Position | undefined {
  const start = cst?.range?.start;
  if (!start || !Number.isFinite(start.line) || !Number.isFinite(start.character)) return undefined;
  return { line: start.line + 1, column: start.character + 1 };
}

/** Start of the node's first token (1-based). */
export function nodePos(n: Node | undefined): Position {
  return cstPos(n?.$cstNode) ?? START;
}

/** Start of the token assigned to `prop` (the `index`-th for list properties), else the node start. */
export function propPos(n: Node | undefined, prop: string, index?: number): Position {
  try {
    return cstPos(GrammarUtils.findNodeForProperty(n?.$cstNode, prop, index)) ?? nodePos(n);
  } catch {
    return nodePos(n);
  }
}

/** Start of the keyword `kw` inside the node, else the node start. */
export function keywordPos(n: Node | undefined, kw: string): Position {
  try {
    return cstPos(GrammarUtils.findNodeForKeyword(n?.$cstNode, kw)) ?? nodePos(n);
  } catch {
    return nodePos(n);
  }
}

function asRef(v: unknown, fallback: () => Position): RefInfo | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const text = (v as { $refText?: unknown }).$refText;
  if (typeof text !== "string" || text === "") return undefined;
  const cst = (v as { $refNode?: CstNode }).$refNode;
  return { text, pos: cstPos(cst) ?? fallback() };
}

/** A single cross-reference property, read by its text only (the Langium linker is never used). */
export function ref(n: Node | undefined, key: string): RefInfo | undefined {
  return asRef(n?.[key], () => propPos(n, key));
}

/** A list cross-reference property. */
export function refs(n: Node | undefined, key: string): RefInfo[] {
  const v = n?.[key];
  if (!Array.isArray(v)) return [];
  return v.map((r, i) => asRef(r, () => propPos(n, key, i))).filter((r): r is RefInfo => !!r);
}
