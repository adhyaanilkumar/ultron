// Duplicate top-level names (spec 3.1): every enum, type, doc, interface and agent name is unique across the
// whole module set (std/core.vis, imports and the main file), whatever its kind. A clash is a compile error
// naming both places, never a silent overwrite. Programs are counted by `multiple-programs` instead.
import type { Module } from "../language/generated/ast.js";
import type { Diagnostics } from "./program.js";

type Decl = Module["decls"][number];

const KIND: Record<string, string> = {
  Enum: "enum",
  TypeDecl: "type",
  DocDecl: "doc",
  Interface: "interface",
  Agent: "class",
};

/** `<file>:<line>` of a declaration (1-based line), from its own module's document. */
export function placeOf(decl: Decl): string {
  const file = (decl.$container as Module | undefined)?.$document?.uri.fsPath ?? "<memory>";
  const line = decl.$cstNode ? decl.$cstNode.range.start.line + 1 : 0;
  return line > 0 ? `${file}:${line}` : file;
}

export function checkDuplicates(module: Module, diags: Diagnostics): void {
  const first = new Map<string, Decl>();
  for (const decl of module.decls) {
    const kind = KIND[decl.$type];
    if (kind === undefined) continue;
    const prev = first.get(decl.name);
    if (!prev) {
      first.set(decl.name, decl);
      continue;
    }
    const prevKind = KIND[prev.$type] ?? prev.$type;
    diags.error(
      `duplicate-${kind}`,
      `${decl.name} is declared more than once: ${prevKind} at ${placeOf(prev)} and ${kind} at ${placeOf(decl)}. Rename one; the first is used.`,
      decl.name,
    );
  }
}
