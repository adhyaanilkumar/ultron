# ultron

**ultron** is a programming language for agents. Source files end in `.ult`, and `ultron run app.ult` runs a program. ultron applies object-oriented ideas to LLM agents: an agent is a class, a running agent is an object, and a call to it is a typed method call. A pipeline (plan, design, build, test) is not hard-coded in the tool. It is a program you write, so stages can be composed and swapped. ultron is a thin layer on Claude Code and the Claude Agent SDK. It is not a new model runtime.

## Install

You need Node 22.22.2 or newer, and [Claude Code](https://claude.com/claude-code) logged in with your Claude plan (run `claude` once and sign in). No API key is needed, and none may be set in your shell.

```sh
npm install -g ultron-lang
ultron --version
```

`ultron run` checks Node, Claude Code and your login before it starts and tells you in plain words what to fix. The command the package installs is `ultron`. [INSTALL.md](INSTALL.md) walks through a first program step by step, with the expected output, where the logs are, how to answer a gate and the commonest errors.

## What works today

This is version 0.0.1, the first release. It is early: expect rough edges, and tell us what you hit.

- **Works:** writing agents as classes, creating objects, typed method calls with checked answers, access folders and a path guard, interfaces, abstract agents, inheritance, `bind`, gates (a human approves in the terminal), `try ... escalate`, `parallel for`, `exec` for running tests, and pause and `ultron resume`.
- **Tried against real Claude on a plan login:** `examples/hello.ult`, the eleven small programs in `examples/oop/` (one per object-oriented idea) and the Mini build demo in `examples/demo/`. The install from the packaged tarball is tested on Windows and Linux.
- **Not yet:** macOS is untested (the login kept in the Keychain especially). `skills`, `mcps` and `hooks` fields parse but do nothing yet. An agent cannot create or call another agent. There is no editor support yet. Models are probabilistic: ultron checks answers against their types and repairs a wrong shape twice, but it cannot make a model always right.
- **Billing:** ultron refuses to start a session when an API key is set, so a run cannot bill per call by accident. A run uses your plan's usage limits.

## A first example

This is `examples/main/hello.ult` (`examples/hello.ult` with its entry point written as `main`), without its first comment line:

```text
enum Tone { plain, formal }

type Summary {
  /// One-line headline
  title: text
  bullets: text[]
  tone: Tone
}

agent Summarizer {
  model: "sonnet"
  tools: ["Read"]
  workspace: "read"
  prompt: """You summarise documents for a busy reader."""
  private state notes: markdown

  constructor(tone: Tone) """Remember the tone {{tone}} for all summaries."""

  summarize(path: uri) -> Summary
    """Read {{path}} and summarise it in at most five bullets."""
}

main(file: uri) {
  let s = new Summarizer(tone: plain)
  let out = s.summarize(path: file)
  return out
}
```

- `enum Tone` is a closed set of values. It compiles to a JSON Schema `enum`.
- `type Summary` is a struct. It compiles to a closed JSON Schema object. A `///` comment becomes the field's schema description.
- `agent Summarizer` is a class. `model`, `tools`, `workspace` and `prompt` are settings. `tools` is an allowlist: this agent can only use `Read`. `workspace: "read"` lets it read the project folder but not write to it.
- `private state notes: markdown` is a state field. State is a file in the object's own folder. Only this object can touch a `private` file.
- `constructor(tone: Tone)` takes checked arguments. The text in `"""` is a prompt, and `{{tone}}` is filled with the argument. It runs as the first turn of the object's session.
- `summarize(path: uri) -> Summary` is a prompt method. The model must answer with a value that fits `Summary`. The runtime checks the answer against the schema.
- `main(file: uri)` is the entry point. Its parameters are filled from `--arg`, and its result is the value it returns. `new` creates the object and its session. `s.summarize(...)` resumes that session. All call arguments are named.
- A file has exactly one entry point, and `main` is a reserved word (no agent, type, `fn` or variable may be called `main`). The older form `program Hello(file: uri) { ... }` still works the same way; the shipped examples use it, and `examples/main/` has a copy of each one written with `main(...)`.

## Running programs

Save the example above as `hello.ult` (the same file is `examples/main/hello.ult` inside the installed package; `npm root -g` shows where global packages live). Then:

```sh
ultron check hello.ult
ultron run hello.ult --arg file=file:///path/to/notes.md
```

`check` starts no session. It prints `ok: <path>` and exits 0. `run` starts a real Claude session and uses your plan's limits. The `--arg` name must match a `main` parameter. A run writes `.agents/` and `.ultron/` in the folder you run from; the log of each run is in `.ultron/runs/<runId>/`.

The runtime refuses to start a session when `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` is set, because that would bill per call. `--allow-api-key` skips the check on purpose.

An offline run uses the **fake agent**: a driver that replays recorded steps from fixture files instead of calling a model. The tool calls in a fixture still go through the real guards. The package ships fixtures for the SDLC example and for the Mini build demo (below):

```sh
ultron run examples/sdlc/sdlc.ult --arg idea="Add a slugify() helper" --arg repo=examples/sdlc/toy-repo --driver fake --fixtures examples/sdlc/fixtures/pass --bind Gate=AutoGate --bind Escalator=FileEscalator
```

It prints a `run: <runId>` line, then `result: "ult://Decomposer/<id>/public/tasks.md"`, and exits 0. Other fixture sets are `fail`, `fail-then-fix` and `two-waves`. The project root is the folder you run from. A run writes `.agents/` and `.ultron/` there (you can delete them any time), and this example also writes four new files into `examples/sdlc/toy-repo` (`src/slugify.js`, `src/unslugify.js` and two tests under `tests/acceptance/`). So run it in a copy: copy `examples/` and `std/` from the installed package (`npm root -g`, then `ultron-lang/`) into an empty folder and run the same command from that folder. The fixtures name the toy repo by this relative path, so `repo=` stays as written.

**Mini build demo:** `examples/demo/` holds a short program (`mini-build.ult`) in which a Planner, a Tester and a Developer agent build one small function in a toy project while the viewer answers a gate, and ultron runs `node --test` itself to decide. It runs offline with recorded answers or live on a plan login. The guide, with every command and its expected output, is [examples/demo/DEMO.md](examples/demo/DEMO.md).

### Commands

| Command | Does |
|---|---|
| `ultron check <file.ult>` | Parse and compile, print diagnostics |
| `ultron build <file.ult>` | The same, then write `.ultron/build/` |
| `ultron run <file.ult> [flags]` | Build and run the file's `program` |
| `ultron resume <runId> [flags]` | Replay a run's journal and continue it. Takes the run flags except `--arg` |
| `ultron objects` | List objects as `<Class> <id> <sessionId>` |

| Run flag | Meaning |
|---|---|
| `--arg name=value` | A program argument. Repeat it for more |
| `--bind Interface=Class` | Override a `bind` in the program |
| `--driver fake --fixtures <dir>` | Offline run. The folder holds one `<Class>.<method>.json` per method |
| `--allow-api-key` | Skip the plan-login check |
| `--max-steps <n>`, `--max-depth <n>` | Interpreter limits: statements run, and call depth |

| Exit code | Meaning |
|---|---|
| 0 | Finished |
| 1 | Runtime error (also an unknown run id or a missing program argument) |
| 2 | Usage error, or errors in the source |
| 3 | Finished, but with open escalations |
| 75 | Paused (a human gate was left unanswered, or the plan's usage limit was hit). Continue with `ultron resume` |

Output is plain text with no colour.

## Language tour

Samples are cut from `examples/` and `std/`. The full grammar is `src/language/ultron.langium`.

### Agents

An agent holds settings, state, constructors and methods.

- **Settings:** `model`, `tools`, `workspace`, `commands`, `maxTurns`, `budget`, `prompt`. The grammar also accepts `skills`, `mcps` and `hooks`, but V0 does not wire them to sessions.
- **Constructors** can be overloaded. An unnamed one is chosen by the argument names you pass. A named one is a factory you can call directly.
- **Prompt methods** have a `"""` body and run in the model. **Native methods** (`native`) are TypeScript functions registered in the runtime. In V0 only the standard library has them.
- `ensures` adds a check after the call: `exists(x)` (the state file exists), `valid(x)` (it also fits its type), or `exists("project/test/*.test.js")` (at least one file in the project folder matches the pattern; the runtime looks itself). A failed check sends the agent back to fix it, twice at most.

```text
agent StyleCritic extends Critic {
  tools: ["Read", "Write"]
  constructor(rules: text) """Load these style rules: {{rules}}"""
  constructor fromFile(rulesFile: uri) """Read the style rules in {{rulesFile}}."""
  override review(subject: ref<Doc>) -> Decision
    ensures exists(findings)
    """Check {{subject}} against the rules. Write findings, then decide."""
}
```

`new StyleCritic(rules: "...")` picks the first constructor. `new StyleCritic(rulesFile: "file:///rules.md")` or `new StyleCritic.fromFile(rulesFile: "file:///rules.md")` picks the second. `new C(...) as "my-id"` sets the object's id.

### Types and agentic datatypes

- Primitives: `text`, `markdown`, `code`, `number`, `bool`, `uri`, `signal` (a boolean with a confidence), `embedding` and `blob<"mime">` (URI references only in V0). `T[]` is a list. `name?:` marks an optional field.
- `enum` and `type` are shown in the first example.
- A `doc` is an **agentic datatype**: a markdown file with typed YAML frontmatter and a body. The write is checked before it lands, so an agent cannot save a `Spec` with a missing field.
- `ref<T>` is a reference to a doc file, written as `ult://<Class>/<id>/<access>/<path>`. A method whose result is a doc type returns such a reference, and the runtime checks the file. When a call passes a reference to an agent, the prompt also names the file as a path from that agent's folder (for example `../../Planner/<id>/public/spec.md`), and as a full path, because file tools open paths, not references. A method that returns a doc is also told its own object's reference. An agent with `workspace` globs is told those folders as full paths too (its session starts in its own object folder, not in the project folder).

```text
doc Spec {
  title: text
  status: text
  decisions?: text[]
  body: markdown
}

type Decision {
  verdict: Verdict
  to?: text
  comment: text
}
```

`Decision`, `Verdict`, `Doc`, `Escalation` and the gate and escalator classes are in `std/core.ult`, which every file imports implicitly. The SDLC docs (`Intent`, `Spec`, `TaskList`, `Plan`) are library code in `std/sdlc.ult`: `import "std/sdlc.ult"`.

### Access modifiers

Each object has three folders: `public/`, `protected/` and `private/`. Each state field lives in the folder its modifier names.

```text
public state intent: Intent at "intent.md"
protected state log: markdown at "log.md"
private state notes: markdown
```

| Modifier | Who may read | Who may write |
|---|---|---|
| `public` | any object | the owner object |
| `protected` | the owner, objects of a subclass, objects of a class in the same package | the owner object |
| `private` | the owner object | the owner object |

The **path guard** enforces this. It is a hook that runs before every file tool call and denies paths the object may not touch. `workspace` controls the project folder the same way: `"none"`, `"read"`, `"write"`, or globs such as `{ write: ["**"], deny: ["**/tests/acceptance/**"] }`, where `deny` wins.

### Interfaces, abstract agents and inheritance

An `interface` is an **agent contract**: method signatures with typed inputs and outputs, and no prompts. An `abstract agent` leaves some methods without a prompt and cannot be created with `new`.

```text
interface Reviewer {
  review(subject: ref<Doc>) -> Decision
}

abstract agent Critic implements Reviewer {
  model: "sonnet"
  tools: ["Read", "Glob", "Grep", "Write"]
  prompt: """You review documents strictly and briefly."""
  protected state findings: markdown at "findings.md"
  abstract review(subject: ref<Doc>) -> Decision
}
```

An agent has one `extends` and any number of `implements`. `StyleCritic` above extends `Critic`. The checker's rules for a child:

- Its `prompt` is appended to the parent's.
- Its `tools` may only narrow the parent's list. `workspace` may only narrow too.
- It may add state fields. It may not remove or retype one.
- An `override` keeps the same signature.
- It may change `model`, `maxTurns` and `budget`.
- A concrete class must implement every abstract and interface method.

### Polymorphism

A variable typed by an interface holds any object that implements it. `bind I to C` makes `new I(...)` create a `C`. `--bind I=C` on the command line overrides it, which is how tests swap a human gate for an automatic one.

```text
program Review(doc: ref<Doc>) {
  bind Reviewer to StyleCritic
  let r: Reviewer = new Reviewer(rulesFile: "file:///rules.md")
  let d = r.review(subject: doc)
  return d
}
```

Here `bind` picks `StyleCritic`, the argument name `rulesFile` picks the `fromFile` constructor, and `r.review` is looked up in the object's class.

### The program body

A `program` has parameters, then `bind`s, then `fn`s, then statements: `let`, assignment, `if`/`else`, `while`, `for`, `match`, `try`, `raise`, `return`. Expressions have comparisons and `and`, `or`, `not`. There is no arithmetic and no list append.

```text
parallel for t in wave.tasks (max: 3) {
  let dev = new Developer(task: t, repo: repo)
  dev.build(lastError: "")
  let r = exec(cmd: "node --test", cwd: repo, under: "tests", files: t.tests,
               report: "node-test", timeout: "20m")
  if not r.passed { raise CommandFailed(r.log) }
}
```

- `parallel for` runs iterations at the same time, at most `max` at once (default 3). A **write claim** protects shared files: the first object to write a workspace file holds it until the loop ends, and a second writer gets a `WriteConflict` error. The runtime uses no git.
- `exec` runs a command the program's author wrote. The runtime owns the process, the log and the timeout. Only this result decides pass or fail; what an agent reports is advisory. `exec` exists only in program bodies. With `tail: N` the result also holds the last N lines of the output (`r.tail`, cleaned text with secret-looking environment values masked), so `raise CommandFailed(r.tail)` gives the next `try` round the failure text in `lastError` (`examples/demo/mini-build.ult`).
- Agents have no Bash. An agent that needs a command declares it (`commands: { test: "node --test" }`) and gets a tool that runs only that.

### Gates

A **gate** is a point where someone approves a document before the program goes on. `await approval(doc, by: g, ask: "...")` calls `g.approve(...)` on the `Gate` interface and returns a `Decision`. The four verdicts are `approve`, `changes`, `reject` and `sendBack`.

```text
fn gated(stage: Revisable, out: ref<Doc>, by: Gate) -> ref<Doc> {
  let d = await approval(out, by: by)
  while d.verdict == changes {
    out = stage.revise(comment: d.comment)
    d = await approval(out, by: by)
  }
  if d.verdict == reject { raise Rejected(d.comment) }
  return out
}
```

- `HumanGate` asks on the terminal and reads the verdict and a comment. Typing `quit` pauses the run with exit 75, and `ultron resume <runId>` asks again.
- `AutoGate` approves when the document fits its type, and answers `changes` with the errors otherwise.
- Any agent that implements `Gate` is a gate, so a model can review too (`CriticGate` in `examples/reviewers.ult`).

### Error handling

`try (rounds: n) { ... } escalate (e) to x { ... }` runs the block. On an error it runs the block again, up to `n` rounds. Inside the block, `round` is the round number and `lastError` is the previous round's error (`""` in round 1). When the last round fails, the runtime writes an `Escalation` doc to `.ultron/runs/<run>/escalations/E<n>.md`, hands it to the escalator `x`, runs the handler, and carries on after the `try`.

```text
try (rounds: 3) {
  let dev = new Developer(task: t, repo: repo)
  dev.build(lastError: lastError)
} escalate (e) to jira {
  log.escalated(task: t.id, escalation: e.id, kind: e.kind, doc: e.path)
}
```

- `FileEscalator` only writes the doc. `JiraEscalator` also files a Jira issue, logging in with `JIRA_EMAIL` and `JIRA_API_TOKEN` from the environment. Set `ULTRON_JIRA_SITE` to your site's host name (for example `your-site.atlassian.net`): `reference/facts.yaml` ships the placeholder `example.atlassian.net`, which the escalator refuses. `ULTRON_JIRA_PROJECT` and `ULTRON_JIRA_EPIC` override the project and epic from `facts.yaml`; `new JiraEscalator(project:, epic:)` overrides both.
- Error kinds are the `ErrorKind` enum in `std/core.ult`: `ContractViolation`, `MaxTurns`, `Budget`, `ApiError`, `UsageLimit`, `Stalled`, `GuardViolation`, `Rejected`, `CommandFailed`, `Raised`, `WriteConflict`.
- A program can `raise Rejected(...)`, `raise CommandFailed(...)` or `raise Raised(...)`.

## OOP to agents

| OOP | ultron | Enforced by |
|---|---|---|
| Class | `agent` in a `.ult` file, compiled to `.ultron/build/` | compiler, tool allowlist |
| Object | Folder `.agents/<Class>/<id>/` plus one SDK session. A method call resumes it | runtime |
| Constructor | Arguments checked against a schema, then folders and state files created, then the constructor prompt | runtime |
| State | Files, including docs with typed frontmatter | hook checks each write |
| Enum | JSON Schema `enum` in arguments, outputs and frontmatter | schema |
| Access modifiers | `public/`, `protected/`, `private/` under each object | path guard hook |
| Interface | Agent contract: input schema, output schema, per method | schema, SDK structured output |
| Abstract class | Methods without prompts; cannot be created | checker, runtime |
| Inheritance | One `extends`, many `implements` | checker |
| Polymorphism | Calls typed by interface, `bind`, constructors chosen by argument names | compiler, runtime |
| Encapsulation | A caller sees the contract output, never the transcript | runtime |
| Error handling | `try ... escalate` to an `Escalation` doc and a Jira issue | runtime |

LLMs are probabilistic. The promise is "checked", never "always correct".

Not in V0:

- A design-pattern library (Factory, Strategy, Decorator and others).
- Relationships between objects (`has:` references). An agent never owns another agent; composition was dropped from the language.
- Methods written as code in a `.ult` file.
- Wiring of `skills`, `mcps` and `hooks` to sessions.
- Bash for agents (`trusted` classes).
- A gate UI, an eval harness, deploy and maintain stages, a marketplace, editor support.

## How a run works

1. `ultron run` parses the file and its imports and compiles each class to `.ultron/build/<Class>.json`, with a `contract.json` and a `card.json` (a description in the shape of an A2A Agent Card) per class, and the program to `program.json`.
2. `new C(...)` creates `.agents/<C>/<id>/` with `public/`, `protected/`, `private/` and an `object.json` (class, id, arguments, session id, class hash). The constructor prompt starts the object's session.
3. Each method call checks the arguments, resumes the same session, and asks for output that fits the method's schema. The runtime checks the output again itself. On a bad answer it asks the session to repair it; when that fails the call raises `ContractViolation`.
4. Every effect (a `new`, a call, a gate answer, an `exec`, an escalation) is appended to the **journal**, `.ultron/runs/<runId>/journal.jsonl`. `ultron resume <runId>` replays the recorded effects without calling a model and goes live at the first one that is not recorded. This is how a run continues after a gate pause, a stall or a usage limit.
5. The run prints `escalation:` lines, if any, and a `result:` line with the program's return value as JSON.

## Safety model

Rules live in runtime code. Prompt text never carries a rule.

- **Tool allowlist.** A session gets only the tools its class lists. A hook denies anything else, including tools the runtime does not know.
- **Path guard.** Each object is locked to its own folder, the readable folders of other objects, and its `workspace` grant. Paths are resolved through `..`, symlinks and junctions before the check.
- **No Bash for agents.** Bash would bypass the path guard. Agents run declared `commands:` only.
- **Checked data.** Arguments, outputs and doc writes are validated against schemas.
- **Plan check.** No session starts while `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` is set, unless you pass `--allow-api-key`. More checks for other kinds of non-plan login are planned.
- **Fixed settings.** A session's policy is set before it starts.


## Contributing

To build ultron from source, run its tests or change it, read [CONTRIBUTING.md](https://github.com/adhyaanilkumar/ultron/blob/main/CONTRIBUTING.md). ultron is MIT licensed ([LICENSE](LICENSE)).
