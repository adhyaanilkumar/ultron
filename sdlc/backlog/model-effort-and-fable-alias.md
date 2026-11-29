# Model effort setting, and a `fable` model alias

**Status:** parked
**Added:** 2026-11-28, owner (found while trying `hello.ult`)

## Problem
1. **No effort setting.** An agent's settings are `model`, `tools`, `workspace`, `commands`, `maxTurns`, `budget` and `prompt`. Nothing says how hard the model should think. "effort" appears nowhere in `src/`, `std/` or `examples/`. `src/session/options.ts` (around line 209) builds the session options and passes `model` only. `maxTurns` and `budget` cap turns and spend; neither sets effort.
2. **No `fable` alias.** `reference/facts.yaml` maps `opus`, `sonnet` and `haiku` to `claude-opus-5-5`, `claude-sonnet-5-5` and `claude-haiku-5-5` (all correct on 2026-11-28). The current Fable id, `claude-fable-5-2`, has no alias. `modelOf` (`src/session/options.ts:124`) passes any non-alias string through unchanged, so `model: "fable"` would reach the SDK as the bare word `fable`; the full id `model: "claude-fable-5-2"` should work today.

## Idea
- Add `fable: claude-fable-5-2` to `facts.yaml` (a one-line change; also refresh the "cached 2026-11-03" comment).
- Add an `effort` agent setting (grammar, checker, compiler, `options.ts`), if the Claude Agent SDK takes an effort option. **Not checked yet.**

## Open questions
- Does the Agent SDK (or the Claude CLI it drives) accept an effort option per session? If not, the setting has nothing to map to.
- Which values: the SDK's own names, or an ultron enum (like `low | medium | high`)?
- Child classes: may a child change `effort` like `model`, `maxTurns` and `budget`, or must it only narrow? (Probably free to change.)
- Does `effort` apply to the whole session or per method call?
