# Object lifecycle hooks: on create, before/after a method, on destroy

**Status:** parked
**Added:** 2026-11-28, owner ("hooks should run when an object is created or destroyed ... whenever it is necessary")

## Problem
Two different things are called "hooks" and only a fraction exists:
1. **Tool-level hooks** (the Claude Code kind: PreToolUse, PostToolUse, SessionStart, Stop). The class field `hooks:` was meant for these. The grammar accepts `hooks:`, but nothing attaches the listed hooks to a session. ultron's own guard hooks (tool allowlist, path guard, write checks) always run and cannot be switched off.
2. **Object lifecycle hooks** (what the owner describes): runtime code that fires when an object is created, before and after each method call, and when it is destroyed. Not in the language. Today: the constructor (argument check, folders, init prompt) is the only "on create" step; the runtime already checks inputs and outputs around a method but the program cannot attach code there; no destroy statement is known (unconfirmed, check the checker).

## Idea
- Lifecycle events as runtime code, not prompt text: `on create`, `before <method>`, `after <method>`, `on destroy` (and maybe `on error`).
- A destroy step: close the session, archive or delete `.agents/<Class>/<id>/`, journal it.
- Decide whether a hook is a code method (see v0.1 "code methods"), a declared command (`commands:`), or a skill.
- Wire tool-level `hooks:` to the SDK only through an allowlist, since a hook is code that runs and can bypass the path guard and billing guard (same reasoning as MCPs).

## Open questions
1. May a hook change the call (reject, rewrite arguments), or only observe?
2. Which events are really needed for V0.1: create and destroy only?
3. Is a hook failure an `Escalation`, a retry, or a silent log line?
4. Same wiring decision as skills and MCPs (skills run through a leading `/skill` or the `Skill` tool, see live tests of 2026-11-28).

## Added 2026-11-28 (owner): constructor and destructor are hooks
The constructor is itself a lifecycle hook (the "on create" one), and a destructor would be the "on destroy" one. So the design should not treat them as separate language features next to hooks: one hook mechanism, with `constructor` and `destructor` as its two named lifecycle events. This fits `constructor-init-skill.md` (the constructor as an init skill): the constructor's init step is the on-create hook, and the destructor would be a matching cleanup step. Decide whether `before`/`after` method hooks use the same mechanism.
