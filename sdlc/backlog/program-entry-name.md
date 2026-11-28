# Why is the entry point `program Name(...)` and not `main()`?

**Status:** decided 2026-11-27 and built in task T41 (spec decision 64): `main(...)` is the entry form, `program Name(...)` still works
**Added:** 2026-11-27, owner ("why isn't the program called main(), add that to backlog, lets get it done later")

## What exists today
- The grammar requires a name: `program Hello(file: uri) { ... }` (`src/language/ultron.langium`, rule `Program`: `'program' name=ID '(' params ')' '{' binds fns body '}'`). Every example names its program (`Hello`, `Review`, `ClassDemo`, `EnumDemo`, ...).
- The name is stored in the compiled program (`ProgramIR.name`, `src/compiler/program.ts`) and appears in error and diagnostic text.
- The parameters are typed like a function signature and are filled from the command line (`--arg file=...`).
- The spec describes it as "Entry point with params, `bind`s, `fn`s and statements" and records no decision about why it is `program <Name>` and not `main`.

## Possible reasons (guesses, not recorded anywhere)
1. Familiar from agent and workflow tools where a program is a named unit.
2. A name makes diagnostics and the run folder easier to read than `main`.
3. The OOP-style class names next to it read the same way.

## Idea
Pick one convention and say why in the spec. Options: keep `program Name(...)`; use a plain `main(args)`; or `program main(...)` with the name optional. Whichever wins, the CLI error text should still say which program failed.

## What a change would touch
The grammar rule and its generated parser, the compiler's `ProgramIR`, the checker, about 60 `.ult` files (all examples, the OOP samples, test fixtures), the README and spec examples, and a large set of tests that name programs; the `std/` files have no program. Old runs recorded in journals keep the old program name.

## Open questions
1. Is one program per file the rule? (If a file could hold several programs, a name is needed to pick one.)
2. Does anything else use the name (the run id, the journal, escalation docs)?
3. Is this worth a breaking change before the first release, since after publishing it costs more?

## Decision (owner, 2026-11-27)
The owner prefers `main`, written plainly: `main(file: uri) { ... }`, no type before it and no arrow after it (they first asked for a datatype before `main`, then chose the plain form). The old `program Name(...)` form stays working alongside it ("keep both for now"). Built as task T41 in `sdlc/v0/tasks.md`. A typed entry point (`Summary main(...)` or `main(...) -> Summary`) is not in T41 and could come later.
