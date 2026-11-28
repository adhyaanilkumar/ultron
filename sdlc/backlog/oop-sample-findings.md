# Findings from the live OOP sample run (items not yet tasks)

**Status:** parked
**Added:** 2026-11-27, owner ("if the sample programs work then put these issues in backlog"); found by the agent that ran `examples/oop/` live (branch `v0/oop-samples`, `examples/oop/RESULTS.md` has the reproductions)

All 11 concepts (class, object, constructor, enum, access modifiers, interface, abstract class, encapsulation, abstraction, inheritance, polymorphism) passed live on haiku with the plan login, 15 live runs, about 9 cents at API list price. The personal-context leak was filed as task T40. The rest:

1. **`ensures exists(x)` on markdown or text state always passes.** `new` creates an empty file for the state, so the check proves nothing (`examples/reviewers.ult` has the same problem). Repro: an agent with `tools: []`, `private state log: markdown`, and `note() -> bool ensures exists(log)`; the live run exits 0 with a 0-byte `log.md`. Idea: do not pre-create the file, or make `exists` mean non-empty.
2. **A class with `tools: ["Write"]` cannot write its own markdown state.** The file already exists and the Claude Code Write tool refuses a file it has not read first ("File has not been read yet"). The constructor still returns and `run.log` shows nothing. Idea: allow `Read` of the agent's own state, or let the runtime seed the state with content, or do not pre-create.
3. **`ToolSearch` is not in `KNOWN_TOOLS`** (the T31 tester found nine such tools), so it is never disallowed and the model wastes turns on it. A `Bash` call that the CLI itself refuses never reaches the hooks, so no `run.log` line. Idea: list the CLI's tools from one place, disallow them by name, log them.
4. **Transcripts are not written to `.ultron/runs/<run>/transcripts/`** as the spec says (section 4, Encapsulation row). They stay under the CLI's own projects folder.
5. **Two unclear messages:** `body` cannot name a `type` field because `type` is a reserved word, and the parse error does not say so; the refused-constructor message drops the reason the argument was rejected.

Concepts parked separately: association, aggregation, composition, dependency (`agent-relationships.md`).
