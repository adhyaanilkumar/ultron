import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { type ParseResult as LangiumParseResult, URI } from "langium";
import type { Module } from "./generated/ast.js";
import { createVisionServices, type VisionServices } from "./vision-module.js";

export type { Module } from "./generated/ast.js";

export interface ParseDiagnostic {
  severity: "error" | "warning";
  message: string;
  /** 1-based line of the diagnostic's start. */
  line: number;
  /** 1-based column of the diagnostic's start. */
  column: number;
}

/**
 * The AST root. The index signature lets callers treat it as a plain record (e.g. walk its own properties)
 * without a double cast; the generated `Module` properties keep their types.
 */
export type VisionAst = Module & Record<string, unknown>;

export interface ParseResult {
  ast: VisionAst;
  /** Lexer and parser errors only; names and types are checked later (T03). */
  diagnostics: ParseDiagnostic[];
}

/**
 * Deepest allowed nesting of `{`, `[` and `(`. The recursive-descent parser overflows the JS stack on
 * very deep input, so deeper files are rejected with one diagnostic before parsing.
 */
export const MAX_NESTING = 64;

const OPENERS = new Set(["{", "[", "("]);
const CLOSERS = new Set(["}", "]", ")"]);
/** Tokens that end the operand of every `not` open at their bracket level (operators below `not`, separators, statements). */
const NOT_ENDS = new Set([
  "and",
  "or",
  ",",
  "=",
  "=>",
  ":",
  "let",
  "if",
  "else",
  "while",
  "for",
  "parallel",
  "match",
  "try",
  "escalate",
  "to",
  "raise",
  "return",
  "ensures",
  "bind",
  "fn",
]);
const BOM = String.fromCodePoint(0xfeff);

let services: VisionServices | undefined;

/** Parses a `.vis` file from disk. Never throws on bad syntax: errors come back as diagnostics. */
export async function parse(file: string): Promise<ParseResult> {
  const path = resolve(file);
  const text = await readFile(path, "utf8");
  return parseString(text, path);
}

/** Parses Vision source text; `path` only names the document. Never throws on bad input. */
export function parseString(source: string, path = "memory.vis"): ParseResult {
  const text = source.startsWith(BOM) ? source.slice(BOM.length) : source;
  const end = endPosition(text);
  try {
    services ??= createVisionServices();
    const tooDeep = nestingError(services, text);
    if (tooDeep) return { ast: emptyModule(), diagnostics: [tooDeep] };
    const factory = services.shared.workspace.LangiumDocumentFactory;
    const document = factory.fromString<Module>(text, URI.file(resolve(path)));
    const { value, lexerErrors, parserErrors } = document.parseResult;
    const diagnostics = [
      ...lexerErrors.map((e) => lexerDiagnostic(e, end)),
      ...parserErrors.map((e) => parserDiagnostic(e, end)),
    ].sort((a, b) => a.line - b.line || a.column - b.column);
    return { ast: value as VisionAst, diagnostics };
  } catch (err) {
    // A thrown parse can leave the shared Chevrotain parser mid-rule; drop it so the next call starts clean.
    services = undefined;
    const message = `Internal parser failure: ${err instanceof Error ? err.message : String(err)}`;
    return { ast: emptyModule(), diagnostics: [{ severity: "error", message, line: 1, column: 1 }] };
  }
}

/**
 * Lexes `text` and reports the first token that nests deeper than MAX_NESTING, if any. Depth counts open
 * `{`, `[`, `(`, plus each `else if` in the current chain and each `not` in the current run (the grammar
 * nests `If` inside `If` and `not` inside `not` for those).
 */
function nestingError(svc: VisionServices, text: string): ParseDiagnostic | undefined {
  // Per bracket level i: chains[i] = `else if` links of the latest `if` chain; nots[i] = open `not`s.
  const chains: number[] = [0];
  const nots: number[] = [0];
  let links = 0;
  let openNots = 0;
  let prev = "";
  const endNots = (level: number) => {
    openNots -= nots[level] ?? 0;
    nots[level] = 0;
  };
  for (const token of svc.Vision.parser.Lexer.tokenize(text).tokens) {
    const kind = token.tokenType.name;
    const level = chains.length - 1;
    if (OPENERS.has(kind)) {
      // A `{` starts a block or an object: the `not`s before it are no longer on the parser's stack
      // in a way that grows with the block's contents, so they end here. `(` and `[` keep them.
      if (kind === "{") endNots(level);
      chains.push(0);
      nots.push(0);
    } else if (CLOSERS.has(kind) && level > 0) {
      links -= chains.pop() ?? 0;
      openNots -= nots.pop() ?? 0;
    } else if (kind === "if") {
      const before = chains[level] ?? 0;
      const now = prev === "else" ? before + 1 : 0;
      chains[level] = now;
      links += now - before;
    } else if (kind === "not") {
      nots[level] = (nots[level] ?? 0) + 1;
      openNots += 1;
    } else if (NOT_ENDS.has(kind)) {
      endNots(level);
    }
    prev = kind;
    if (chains.length - 1 + links + openNots > MAX_NESTING) {
      return {
        severity: "error",
        message: `Nesting too deep: more than ${MAX_NESTING} levels of '{', '[', '(', 'else if' or 'not' (at \`${token.image}\`).`,
        line: token.startLine ?? 1,
        column: token.startColumn ?? 1,
      };
    }
  }
  return undefined;
}

function emptyModule(): VisionAst {
  return { $type: "Module", imports: [], decls: [] } as unknown as VisionAst;
}

type ILexingError = LangiumParseResult["lexerErrors"][number];
type IRecognitionException = LangiumParseResult["parserErrors"][number];
type IToken = IRecognitionException["token"];

interface Position {
  line: number;
  column: number;
}

function lexerDiagnostic(e: ILexingError, end: Position): ParseDiagnostic {
  return { severity: "error", message: e.message, ...valid(e.line, e.column, end) };
}

function parserDiagnostic(e: IRecognitionException, end: Position): ParseDiagnostic {
  const token: IToken = e.token;
  let pos: Position;
  const atEof = token.tokenType?.name === "EOF" || !(token.startOffset >= 0);
  if (!atEof) {
    pos = valid(token.startLine, token.startColumn, end);
  } else {
    // An error at end of input has no position; use the end of the previous token, else the end of the text.
    const prev = (e as IRecognitionException & { previousToken?: IToken }).previousToken;
    pos =
      prev && Number.isFinite(prev.endLine) && Number.isFinite(prev.endColumn)
        ? valid(prev.endLine, (prev.endColumn ?? 0) + 1, end)
        : end;
  }
  const message = atEof ? e.message.replace(/but found: ''$/, "but found: end of file") : e.message;
  return { severity: "error", message, ...pos };
}

function valid(line: number | undefined, column: number | undefined, end: Position): Position {
  if (line === undefined || column === undefined || !Number.isFinite(line) || !Number.isFinite(column)) return end;
  return { line: Math.max(1, line), column: Math.max(1, column) };
}

/** 1-based position just after the last character of `text`. */
function endPosition(text: string): Position {
  const lines = text.split(/\r\n|\r|\n/);
  return { line: lines.length, column: (lines[lines.length - 1] ?? "").length + 1 };
}
