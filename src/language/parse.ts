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

let services: VisionServices | undefined;

/** Parses a `.vis` file from disk. Never throws on bad syntax: errors come back as diagnostics. */
export async function parse(file: string): Promise<ParseResult> {
  const path = resolve(file);
  const text = await readFile(path, "utf8");
  return parseString(text, path);
}

/** Parses Vision source text; `path` only names the document. */
export function parseString(text: string, path = "memory.vis"): ParseResult {
  services ??= createVisionServices();
  const factory = services.shared.workspace.LangiumDocumentFactory;
  const document = factory.fromString<Module>(text, URI.file(resolve(path)));
  const { value, lexerErrors, parserErrors } = document.parseResult;
  const end = endPosition(text);
  const diagnostics = [
    ...lexerErrors.map((e) => lexerDiagnostic(e, end)),
    ...parserErrors.map((e) => parserDiagnostic(e, end)),
  ].sort((a, b) => a.line - b.line || a.column - b.column);
  return { ast: value as VisionAst, diagnostics };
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
