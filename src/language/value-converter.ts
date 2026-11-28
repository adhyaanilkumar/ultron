import { type CstNode, DefaultValueConverter, type GrammarAST, type ValueType } from "langium";

/** Strips the quote/comment markers off PROMPT and DOC_COMMENT tokens; other terminals use Langium's defaults. */
export class UltronValueConverter extends DefaultValueConverter {
  protected override runConverter(rule: GrammarAST.AbstractRule, input: string, cstNode: CstNode): ValueType {
    if (rule.name === "PROMPT") return convertPrompt(input);
    if (rule.name === "DOC_COMMENT") return convertDocComment(input);
    return super.runConverter(rule, input, cstNode);
  }
}

/** `"""body"""` to `body`, with CRLF line ends normalised to LF. */
export function convertPrompt(input: string): string {
  return input.slice(3, -3).replace(/\r\n/g, "\n");
}

/** One or more `///` lines to their text, joined with LF; one space after `///` is dropped. */
export function convertDocComment(input: string): string {
  return input
    .split(/\r?\n/)
    .map((line) =>
      line
        .trim()
        .replace(/^\/\/\/ ?/, "")
        .trimEnd(),
    )
    .join("\n");
}
