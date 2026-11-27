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

## Research result 2026-11-28 (researcher agent, read-only): constructor and destructor as prompt or hook
**Recommendation: combination.** Runtime code does the setup and teardown that must happen; an optional prompt does the model-driven part. Today's constructor already splits this way (`newObject` in `src/runtime/objects.ts`: pick overload and check args, create folders and state templates, write `object.json`, then send the constructor prompt via `runner.call({method:"init"})`), so the change is to name the split and add a destructor.
- Pure prompt: not deterministic, breaks the rule that contracts live in runtime code, and cannot run when the session or plan quota is gone. Pure hook: loses the model's first turn.
- On create attaches between writing `object.json` and the init prompt (about line 576). On destroy has no grammar, IR or runtime yet: it needs a `destroy x` statement (interpreter next to `newObject`) and a `destroy` effect kind in the journal (`KINDS`).
- Order: create = parent hook, child hook, prompt; destroy = prompt, child hook, parent hook. A destructor hook always runs; its prompt is skipped when no session or quota.
- Safety: a hook may only run declared `commands:` through the guard (never free code) until code methods exist.
- Sketch: `constructor(...) on create run worktree """first turn"""` and `destructor """handoff""" on destroy run archive`; `destroy d` or a `using d { ... }` block, plus a sweep at the end of a run.
- SDK `SessionStart`/`SessionEnd` are not object lifetimes (each method call is its own `query()`), so object hooks must be ultron's own. `SessionEnd` cannot block and has a 1.5 s default budget.
- Risks: bypassing the guards; a step that runs twice on resume (journal each step, require repeat-safe steps); destructors that never run (explicit `destroy`/`using` plus a sweep).
- Found: a child's constructors REPLACE the parent's, they do not chain (`src/compiler/classes.ts` lines 158-161), which contradicts "child constructor appends" in CLAUDE.md.
- Owner decisions: what a hook body may be (`commands:` only, or code methods in v0.1); chaining or replace; whether destroy deletes or archives the folder and whether it runs by itself at program end; hook failure as `Escalation` or retry; whether before/after method hooks are the same feature. Also fix the CLAUDE.md row that says the constructor runs an `init` skill (it is a prompt today).
- V0: no code change. v0.1: `on create`, `on destroy`, `destroy`/`using`, journaled hook steps, then the destructor prompt.
