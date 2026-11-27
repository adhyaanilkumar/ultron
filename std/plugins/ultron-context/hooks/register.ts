// T40: ultron's session filter, loaded by the claude CLI (`options.plugins`, one `--plugin-dir`), never imported by
// ultron itself. Its one `prompt.context` hook drops the account e-mail block (`userEmail`) from the context the
// CLI prepends to a conversation's first user message, and keeps every other block (`currentDate` and the rest).
// No env var, setting or SDK option removes that block (sdlc/v0/tasks/T40/plan.md, measured call 7).
// The CLI's hooks modules have no Node or DOM, so this file imports nothing. The engine sends `e` frozen: the hook
// never mutates it. It adds no `tool.*` hook (the guard hooks decide tool calls) and no other event.
//
// Round 2, fail closed: the CLI SKIPS a hook that throws, overruns its budget or answers a wrong shape, and then
// sends the context unfiltered. So nothing here may throw, the answer holds only well-shaped blocks, and both the
// hook's own guard and the registration's `.catch` handler answer an EMPTY context: a hook that failed no longer
// knows which block is the e-mail, and an agent needs none of these blocks (today's date is in the facts block).
//
// Round 3, the CLI's load rule (2.1.331 and 2.1.332, read by `claude plugin validate`): the value of `on(...)` is
// never kept. It takes `.catch(handler)` where it is called and nothing else; a module that assigns, passes, reads
// or returns that value DOES NOT LOAD, the CLI says so only in its debug log, and the e-mail is sent. So the
// registration below is one statement, `on(...).catch(...)`. Offline tests cannot see whether the CLI loads this
// file: after ANY change run `claude plugin validate std/plugins/ultron-context` on the real CLIs and
// `npm run test:live` (tests/unit/personal-context-r3.test.ts pins the spelling and the plugin's digest).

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
/** What `on(...)` returns (CLI 2.1.332 `Registration`): it takes one `.catch` handler, run when the hook fails. */
export interface Registration {
  readonly catch: (handler: () => ContextEvent) => unknown;
}
export type On = (event: "prompt.context", hook: ContextHook) => Registration;

/** Block names that carry the login's account details; never sent to an agent. */
export const DROPPED_BLOCKS: readonly string[] = Object.freeze(["userEmail"]);

/** The answer of a hook that cannot do its job: no context block at all. A new object each call. */
export const dropAllContext = (): ContextEvent => ({ blocks: [] });

/** A plain object (not a list, not null); false for anything that cannot even be asked. */
function isObject(v: unknown): v is Record<string, unknown> {
  try {
    return typeof v === "object" && v !== null && !Array.isArray(v);
  } catch {
    return false;
  }
}

/** True for a well-shaped block (a string name and a string text) that is not a dropped one. */
function isKept(b: unknown): b is ContextBlock {
  try {
    if (!isObject(b)) return false;
    const { name, text } = b;
    return typeof name === "string" && typeof text === "string" && !DROPPED_BLOCKS.includes(name);
  } catch {
    return false;
  }
}

/**
 * The well-shaped blocks without the dropped ones, in order. Anything that is not a list counts as empty, and an
 * entry that is not a block, or cannot be read, is left out (fail closed): it is never passed on unexamined.
 */
export function withoutPersonalBlocks(blocks: unknown): ContextBlock[] {
  try {
    return Array.isArray(blocks) ? blocks.filter(isKept) : [];
  } catch {
    return [];
  }
}

/**
 * The hook: the layers below (other plugins, then the engine) never see the dropped blocks, and a dropped block
 * they answer with is removed again. Every other field of the input and of the answer passes through. An input or
 * an answer it cannot read, or a failure below, gives an empty context; it never throws.
 */
export const dropPersonalContext: ContextHook = async (_$, e, next) => {
  try {
    if (!isObject(e)) return dropAllContext();
    const below: unknown = await next({ ...e, blocks: withoutPersonalBlocks(e.blocks) });
    if (!isObject(below)) return dropAllContext();
    return { ...below, blocks: withoutPersonalBlocks(below.blocks) };
  } catch {
    return dropAllContext();
  }
};

/**
 * Adds the hook with its `.catch` handler chained at the call: the only spelling the CLI loads. The handler's
 * answer stands when the hook throws, overruns its 10-second budget or answers a wrong shape. Never throws: when
 * `on` answers something that takes no `.catch`, the hook is already in place and guards itself.
 */
export const register = (on: On): void => {
  try {
    on("prompt.context", dropPersonalContext).catch(dropAllContext);
  } catch {
    // The hook, if `on` took it, guards itself.
  }
};
