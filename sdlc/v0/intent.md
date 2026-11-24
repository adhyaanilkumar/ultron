# intent.md — ultron: an Agentic Programming Language
Author: adhyaanilkumar. Cycle: V0 (restart, 2026-11-24). Status: draft, awaiting owner review.

## How to use this file
This says **what** to build and **why**, not how. Work in this order and stop for my review at each checkpoint:
1. Read this file plus `docs/design-requirements.md` (lessons from the scrapped engine) and write `spec.md` with an MCP plan. **Stop for review.**
2. Split `spec.md` into `tasks.md`, grouped into dependency waves (no task cap; owner, 2026-11-24). **Stop for review.**
3. Build one wave at a time. Each task gets its own subagent, branch, worktree, `plan.md` and tests. **Stop after each wave.**

Ask whenever something is unclear or contradicts itself. Don't guess.

---

## 1. Problem
- Old ultron hard-coded one SDLC pipeline (intent → spec → tasks → plan → code → test → gates) into about 8k lines of engine code. It never shipped: 51 tasks, 5 tasks escalated after 3 failed attempts, and most failures were Windows/git plumbing, not the actual idea.
- A fixed pipeline can't be reshaped. Every new workflow (a job-application pipeline, a daily-plan assistant, a different SDLC) means new engine code.
- Today's agent tools (Claude Code subagents, skills, hooks, MCP) are powerful but **flat**. They have no types, no contracts, no inheritance, no protected state and no structured error handling, so agent systems are hard to reuse, reason about, or trust.

## 2. Proposed outcome
A **programming language for agents**, built the way OOP structured code in the past. Agents become classes, and a workflow becomes a program that composes them.

| OOP idea | In ultron |
|---|---|
| Class | **Agent**: state (md files, code files, agentic datatypes) + behavior (prompts, skills, MCPs, hooks) |
| Object | A running instance of an agent |
| Constructor | A prompt/skill that assigns the md files and the initial state |
| Enums | Enums |
| Access modifiers | public / protected / private on state |
| Interface | **Agent Contract** |
| Abstract class | **Abstract Agent** |
| Encapsulation | An agent's state is protected from other agents |
| Abstraction | Run agents without knowing how they work inside |
| Polymorphism | An agent's initialisation changes with how it was called |
| Inheritance | Agents inherit other agents' properties |
| Error handling | Escalation to Jira (and later, other agile tools) |
| Relationships | Association, aggregation, composition, dependency between agents |
| Design patterns | Creational, structural and behavioral patterns for agents |

**V0 is done when:**
- A short language spec exists, plus a runtime that loads agent definitions, enforces contracts and access modifiers in code (not in prompt text), creates instances through constructors, and supports single inheritance, interfaces, polymorphic construction and `try … escalate` to Jira.
- **The old SDLC is rewritten as a sample ultron program** and runs end to end on a toy repo. This proves the static pipeline can now be orchestrated any way.
- ultron runs at least part of its own SDLC from wave 3–4 onward (self-hosting).

**Long-term vision (not V0):** every agent system Adhya builds becomes an ultron program. **friday** (the job-application pipeline) and **jarvis** (this personal assistant: daily plan, night log, sprint planning) would be rewritten as ultron programs and no longer need their own bespoke repos and logic. So would the SDLC used by social-grid and personal-website.

## 3. Affected users and systems
- **Owner (Adhya):** the only user in V0. Writes ultron programs and approves gates.
- **Claude Code / Claude Agent SDK:** the execution layer. ultron is a thin layer on top, not a new model runtime.
- **Jira (ESC project, epic ESC-1 "ultron V0"):** receives escalations.
- **Later:** friday, jarvis, social-grid, personal-website as ultron programs.

## 4. Constraints
- **Time:** no fixed deadline or hour budget (owner, 2026-11-24: lifted the 2026-12-06 deadline and the 15–25 h budget). Work in evenings, after MUST DO.
- **Budget:** ₹4,300 a month cap. Agent calls run on the Claude Max plan. State the INR cost before anything paid.
- **Enforcement lives in runtime code**, never only in prompts. LLMs are probabilistic, so don't promise exact OOP semantics.
- **Avoid Windows/git plumbing** (line endings, junctions, worktree internals) as a V0 dependency. That is what sank the old engine.
- Borrow before inventing. Prior art to read in Design: NVIDIA NOOA (arXiv 2607.20709), DSPy signatures, A2A Agent Cards, Agent Behavioral Contracts (arXiv 2602.22302), and the Claude Code subagent/hook/skill docs.
- Follow `docs/design-requirements.md` (lessons L1–L16) and the workflow in `CLAUDE.md`.

## 5. Open questions (resolve in Design)
1. **Syntax:** markdown + YAML frontmatter (`*.agent.md`) for V0, or a real custom syntax with a parser? (Research recommends md + YAML first.)
2. **Runtime language:** Python (Pydantic, `jsonschema`) or TypeScript (richer Agent SDK options)?
3. **Objects:** run each object as its own Agent SDK session (contracts are fully enforced) or as Claude Code subagents (simpler, but output isn't schema-checked)?
4. **"Agentic datatypes":** which typed md documents ship in V0 (Spec, Plan, TaskList, Escalation, Review, Decision)?
5. **Polymorphism:** is "init changes with how it was called" constructor overloading (picked by argument shape), dynamic dispatch through interfaces, or both?
6. **Inheritance:** single `extends` + many `implements` (recommended), or multiple inheritance?
7. **Design patterns:** which ~8 go in V0 or V0.1 (Factory, Builder, Strategy, Chain of Responsibility, Decorator, Proxy, Composite, Template Method)? Which are explicitly out (Singleton, Flyweight, Visitor, Memento)?
8. **Gates:** how do human approvals appear in the language (a `HumanGate` vs `AutoGate` interface)?
9. **Bash and private state:** shell commands can bypass file guards. Strip Bash from most agents, use a sandbox, or inspect commands in a hook?
10. **Name and packaging:** is the language just "ultron"? File extension? Installed as a CLI, a Claude Code plugin, or both?

## 6. Owner answers (2026-11-24)
1. **Syntax:** a custom syntax with a real parser. md + YAML can't capture an agent's state properly.
2. **Runtime language:** TypeScript on Node 20 or later, after a research agent compared the options. Parse with Langium, validate with Zod 4 plus Ajv, test with Vitest. Why: the TypeScript Agent SDK has about 15 hooks that Python lacks (for example `StopFailure`, which maps to `try … escalate`, and `SessionStart`/`End`), and Langium generates a parser and editor support from the grammar. Risks: Langium's learning curve (skip the language server in wave 1), weaker embedding support (treat it as URI refs in V0), and the loss of the old Python tooling habits.
3. **Objects:** each object runs in its own Agent SDK session, and the runtime schema-checks its contract output.
4. **Agentic datatypes:** the type system is the OOP-to-AI mapping below, not a list of md documents.
   - *Primitives:* string becomes text tokens (prose, markdown, logs, code); int/float become embeddings; byte[]/blob become multimodal tokens (images, audio, video, PDF); bool becomes a classification signal or logprobs (a binary decision with a confidence score).
   - *Composites:* struct/DTO becomes a JSON Schema enforced by structured outputs; enum becomes a constrained literal or tool choice; pointer/ref becomes a URI, resource handle or artifact ID; array/list becomes message history or a trajectory; graph/tree becomes a knowledge graph or an execution DAG.
   - *Key shift:* traditional code checks memory-layout contracts at compile time, while ultron enforces semantic contracts at runtime, through constrained decoding and validators.
5. **Polymorphism:** both. Overloaded constructors are chosen by argument shape, and calls typed by an interface are dispatched dynamically.
6. **Inheritance:** a single `extends` plus many `implements`.
7. **Design patterns:** these go in the backlog, not V0. They are guidelines rather than language features, so we experiment first and then write the guidelines.
8. **Gates:** both forms. A keyword such as `await approval(...)` is sugar that compiles to a call on the `Gate` interface, which has `HumanGate` and `AutoGate` classes.
9. **Bash:** most agents get no Bash. Only a few trusted classes get it.
10. **Name:** the language is **Vision** and the runtime is **ultron**, the same split as JavaScript and Node.js. In the Marvel story Ultron builds Vision's body, and here the ultron runtime is what runs Vision programs. The file extension is `.vis`, because LabVIEW already uses `.vi` and people associate it with the vi editor. **Packaging:** a CLI first (`ultron run app.vis`), with a Claude Code plugin later.
