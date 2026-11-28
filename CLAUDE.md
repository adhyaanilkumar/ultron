# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# ultron: an Agentic Programming Language

**ultron** is a **programming language for agents** (source files end in `.ult`); `ultron run app.ult` runs a program. ultron applies object-oriented programming's ideas to LLM agents. A pipeline (like the AI-Native SDLC) is no longer hard-coded. It is a **program** written in ultron, so stages can be composed, swapped, and orchestrated any way. It runs as a thin layer on Claude Code and the Claude Agent SDK. It is not a new model runtime.

Status (2026-11-24): **restart.** All of the old pipeline-engine code is scrapped (archived as git tag `v0-archive`). The language is still **V0**: new work lives in `sdlc/v0/` (the old `intent.md` there gets replaced), and escalations go under ESC-1 `ultron V0`. Commands are under "Commands" below (T01). The method is Anthropic's *AI-Native SDLC Playbook* (the PDF in the repo root). Until ultron can run itself, run the SDLC below by hand in Claude Code.

## The language model
| OOP | ultron | Enforced by |
|---|---|---|
| Class | `agent` in an ultron `.ult` file (model, tools, skills, MCPs, hooks, state, constructors, methods). Compiled to `.ultron/build/` | compiler + tool allowlist |
| Object | Instance dir `.agents/<Class>/<id>/` + an SDK session id. A method call resumes that session | runtime |
| Constructor | Args validated against a schema, then dirs and template md files created, then an `init` skill | runtime (args) |
| State | md/code files plus **agentic datatypes**: md files with a typed frontmatter (`Spec`, `Plan`, `TaskList`, `Escalation`, `Review`); `Decision` is a plain `type` (decision 35) | hooks validate on write |
| Enums | JSON Schema `enum` in args, outputs, and frontmatter | schema |
| Access modifiers | `public/` `protected/` `private/` under each instance; a `PreToolUse` guard hook denies other classes. No Bash in V0 (Bash would bypass the guard); agents run declared `commands:` | hook |
| Interface | **Agent Contract** `contract.json`: in-schema, out-schema, allowed tools, raised errors | schema + SDK `output_format` |
| Abstract agent | Declares contract methods without prompts; the compiler refuses to instantiate it | compiler |
| Inheritance | **Single** `extends` + many `implements`. Child prompt appends to the parent's; tools may only narrow; skills, MCPs, and hooks are combined; the child may add state fields but never remove or retype them | compiler |
| Polymorphism | Calls are typed by interface; the router picks the class; overloaded constructors are named factories chosen by arg shape | runtime |
| Encapsulation / abstraction | Callers only see the contract output, never the transcript | runtime |
| Error handling | `try … escalate`: failed schema retries, turn and budget limits, and hook denials become an `Escalation` doc and a Jira issue | runtime |
| Association / aggregation / dependency | `has:` refs. No composition: an agent never owns another agent (owner, 2026-11-26) | later (v0.1+) |
| Design patterns | Factory, Builder, Strategy, Chain of Responsibility, Decorator, Proxy, Composite, Template Method (skip Singleton, Flyweight, Visitor, Memento) | later (v0.1+) library |

LLMs are probabilistic: never promise exact OOP semantics. Contracts and enforcement live in **runtime code**, never in prompt text. Prefer composition over deep inheritance (it hides what text the model sees). Before designing, read NVIDIA NOOA (arXiv 2607.20709), DSPy signatures, A2A Agent Cards, and Agent Behavioral Contracts (arXiv 2602.22302). Borrow; don't reinvent.

**v0 scope:** language spec (`sdlc/v0/spec.md`), ultron grammar + checker + compiler (TypeScript, Langium), contracts, constructor/instances, access-modifier guard, inheritance, polymorphism, `try/escalate` → Jira, an offline fake agent for tests, and **the old SDLC rewritten as a sample ultron program** (proof). Cut: the full pattern library, gate UI, eval harness, deploy and maintain stages, parallel-merge engine, and marketplace.

## Design rules (from old-ultron lessons, `docs/design-requirements.md`)
- Only the runtime's own contract run counts; agent-reported results are advisory. Record flaky tests.
- Enforce constraints in the agent's tools **before** it starts. Messages to a running agent arrive late, and a rule change restarts the affected agents.
- Lock each agent to its folder (path guard). Check that the main checkout is clean before a merge.
- Inject facts (model prices, keys) from a dated reference file; agents guess otherwise.
- A human at any gate can send work back to any earlier stage. Everything downstream is marked stale; that isn't a failed attempt.
- The runtime owns long jobs (background run + log + exit code), sends heartbeats, and resumes on stall or usage limit.
- Visual output needs a visual check (`verify_with` per criterion).
- Lint for invisible chars, `\u` escapes, and BOMs. **Don't build v0 on Windows/git plumbing** (line endings, junctions, worktree prune); that sank old ultron.

## How we work: the AI-native SDLC (playbook)
Every stage commits an artifact the next stage reads, and the owner approves each one. Cycles live in `sdlc/v<version>/`.
1. **Plan:** propose the version (big feature 1→2; small feature 1→1.1; fix 1.1→1.1.1); the owner confirms. Then `intent.md` (Author/Status; Problem, Proposed outcome, Affected users and systems, Constraints, Open questions).
2. **Design:** `spec.md`. Resolve every open question with the owner; record dated decisions. Include an **MCP plan** (which MCP, which agent, why). Spec agents may use any available MCP without asking per call (owner, 2026-11-24). Design is inspect/research only. **Stop for review.**
3. **Tasks:** `tasks.md` (id, title, description, acceptance criteria, depends-on, ships-independently), grouped into dependency **waves** with a wave table. **Stop for review.**
4. **Build:** one wave at a time. Each task in the wave gets its own subagent, branch, worktree, `plan.md` (files, order, risks, proof, MCPs used) and tests, all running in parallel. If the code departs from the plan, update `plan.md` in the same commit. **Stop for owner review after each wave.**
5. **Test:** every task has a **separate tester agent** (never the developer). The tester writes failing acceptance tests from the task's criteria in `tests/acceptance/T<nn>/` (developers never edit them), then runs them against the developer's code. A failure goes back to the developer; at most 3 rounds, then escalate to Jira under ESC-1. For a bug, first commit a failing test, then fix the code, never the test.
   - **Models (owner, 2026-11-26):** developer round 1 runs on Opus 5.5; after a tester fail, rounds 2 and 3 run on Fable 5.2. The tester stays on Opus 5.5. One extra Fable 5.2 tester pass runs before any Jira escalation and on security-guard tasks (path guard, Max-plan check).
   - **Round-1 attack checklist:** the tester's first tests must probe every kind: missing, repeated, wrong type, nested, indirection, consumer's view. The developer fixes the model, not the latest bypass.
   - **Record model and effort:** every commit carries an `Effort: <level>` line next to `Co-Authored-By`; round records name both.
   - **Live smoke rule (owner, 2026-11-27):** a task that changes what ultron sends to or reads back from the real Claude CLI/SDK (options, output schemas, tool names, hooks, result messages) is not done on offline tests alone. Its tester also makes at most 8 tiny live calls on the plan login (haiku, 1 turn, isolated temp folder, no API key set) and records each call and result in the report. Re-run them when the SDK or CLI version changes. Real CLI messages are kept as fixtures for the fake driver. Standing approval for these calls is given here; any longer live run still needs a stated estimate first (see Budget).
6. **Deploy:** branches only; never push to `main`. The PR is the gate; the owner reviews and merges. **Publish (owner, 2026-11-27):** getting ultron to users is part of deploy: a package that passes the clean-machine test (T36). Publishing to npm or any public registry happens only on the owner's explicit go-ahead at that moment, after a dry run is shown; `package.json` keeps `private: true` until then (removed 2026-11-28 on the owner's go-ahead).
7. **Maintain:** anything found becomes the next cycle's `intent.md`.

Self-host as early as possible (target: right after V0, when `sdlc.ult` from T17 runs; it needs waves 1–7). When Claude makes the same mistake twice, add it under "Things Claude gets wrong". Keep this file short.

## Jira
Site `adhyasworkspace-45421657.atlassian.net`, project **ESC** (kanban, no sprints). Escalate **only** when a task fails 3 rounds or is rejected: a Story, Feature, or Bug under the epic **ESC-1 `ultron V0`** (closed 2026-11-24 when the old engine was scrapped; reopen it at the first new escalation; never rename it). Put the key next to the task in `tasks.md`.
The shipped `reference/facts.yaml` holds only the placeholder site `example.atlassian.net` (T37a). To file escalations from a run, set `ULTRON_JIRA_SITE=adhyasworkspace-45421657.atlassian.net` (optionally `ULTRON_JIRA_PROJECT`, `ULTRON_JIRA_EPIC`) next to `JIRA_EMAIL` and `JIRA_API_TOKEN`.

## Talking to the owner
Within 280 characters unless the content needs more. Explain new terms in one line.

## Commands
npm (not pnpm), ESM, Node 22.22+ (owner, 2026-11-28: langium needs it). Run `npm install` once.
| Command | Does | Success line |
|---|---|---|
| `npm run build` | `langium generate` (`src/language/ultron.langium` to gitignored `src/language/generated/`), then `tsc` to `dist/` | exits 0; `Langium generator finished successfully`, no tsc output |
| `npm run lint` | `biome check .` + `tsc --noEmit` (tsconfig.check.json) + `scripts/lint-chars.mjs` (BOM, invisible, bidi, U+2028/9, control chars, literal `\u` escapes) | `lint-chars: N files clean` |
| `npm test` | `vitest run` (projects `process`, 2 files at a time, then `default`), offline | `Test Files  N passed (N)` |
| `npm run test:stress` | T26 stability check: 3 child runs of the process-heavy files under CPU load. Run before merging a wave | `Tests  N passed (N)` |
Write special characters as `String.fromCodePoint(0x...)`, never as `\u` escape text; lint-chars rejects it (L14, L15).

## Verifying your work
Run build, lint, and test before reporting anything done, and paste the result lines. Never skip, weaken, or delete a failing test.

## Budget
₹4,300 a month cap for all personal projects. Claude Max is paid by the owner's father and doesn't count toward it, but usage credits beyond the plan do. Before anything that costs money, state the monthly INR cost and stop for approval. Estimate the usage of a long run and get approval first. No live deploys or DNS changes without approval.

## Things Claude gets wrong
- PowerShell 5.1 breaks quoted arguments to git. Write the message to a file and run `git commit -F <file>`.
- The user folder path has spaces (`C:\Users\Anil Kumar ML`). Tools that break on it need a work dir without spaces, such as `C:\git\.<name>-work`.
- Build subagents must not test their own work: a separate tester agent writes and runs the acceptance tests (step 5). T01 was first built without one (2026-11-25).
- Worktree subagents may start from `main`; tell them to branch from `v0-lang` and check `git merge-base`.
- If `make` isn't recognized: `$env:Path += ";C:\msys64\usr\bin"`.
