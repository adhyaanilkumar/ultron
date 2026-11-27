// T40: ultron's session filter, loaded by the claude CLI (`options.plugins`, one `--plugin-dir`), never imported by
// ultron itself. Its one `prompt.context` hook drops the account e-mail block (`userEmail`) from the context the
// CLI prepends to a conversation's first user message, and keeps every other block (`currentDate` and the rest).
// No env var, setting or SDK option removes that block (sdlc/v0/tasks/T40/plan.md, measured call 7).
// The CLI's hooks modules have no Node or DOM, so this file imports nothing. The engine sends `e` frozen: the hook
// never mutates it. It adds no `tool.*` hook (the guard hooks decide tool calls) and no other event.

/** One context block as the CLI's `prompt.context` event carries it. */
export interface ContextBlock {
  readonly name: string;
  readonly text: string;
}

/** The event input (`PromptContextInput`) and its result (`PromptContextResult`): blocks plus other fields. */
export interface ContextEvent {
  readonly blocks: readonly ContextBlock[];
  readonly instructionFiles?: readonly unknown[];
  readonly [key: string]: unknown;
}

export type Next = (e: ContextEvent) => Promise<ContextEvent>;
export type ContextHook = ($: unknown, e: ContextEvent, next: Next) => Promise<ContextEvent>;
export type On = (event: "prompt.context", hook: ContextHook) => unknown;

/** Block names that carry the login's account details; never sent to an agent. */
export const DROPPED_BLOCKS: readonly string[] = Object.freeze(["userEmail"]);

/** The blocks without the dropped ones, in order; anything that is not an array counts as empty (fail closed). */
export function withoutPersonalBlocks(blocks: readonly ContextBlock[]): ContextBlock[] {
  if (!Array.isArray(blocks)) return [];
  return blocks.filter(
    (b) => !(typeof b === "object" && b !== null && DROPPED_BLOCKS.includes((b as ContextBlock).name)),
  );
}

/**
 * The hook: the layers below (other plugins, then the engine) never see the dropped blocks, and a dropped block
 * they answer with is removed again. Every other field of the input and of the answer passes through.
 */
export const dropPersonalContext: ContextHook = async (_$, e, next) => {
  const below: ContextEvent = (await next({ ...e, blocks: withoutPersonalBlocks(e.blocks) })) ?? { blocks: [] };
  return { ...below, blocks: withoutPersonalBlocks(below.blocks) };
};

export const register = (on: On): void => {
  on("prompt.context", dropPersonalContext);
};
