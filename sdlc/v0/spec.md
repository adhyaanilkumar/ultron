# spec.md — Vision language and ultron runtime, V0
Author: spec agent (Stage 2, Design), for adhyaanilkumar. Date: 2026-11-24. Status: approved by owner 2026-11-24.
Reads: `sdlc/v0/intent.md` (§6 answers are final), `docs/design-requirements.md` (L1–L16), `CLAUDE.md`, the AI-Native SDLC Playbook (Stage 2).

---

## 1. Overview

**Vision** is a programming language for agents. **ultron** is the runtime and CLI that runs it (`ultron run app.vis`), the same split as JavaScript and Node.js.

A Vision program declares agent classes, typed data, interfaces and a `program` body. ultron parses it, checks it, compiles each class to an intermediate form (IR) plus JSON Schema contracts, and runs each object as its own Claude Agent SDK session. Every rule (tools, file access, contracts, datatypes) is enforced by runtime code: schemas, SDK options and hook callbacks. Prompt text never carries a rule.

### 1.1 Goals (V0)
| # | Goal | Proof |
|---|---|---|
| G1 | A Langium grammar and parser for `.vis` files | parser tests on all examples |
| G2 | A checker: names, types, inheritance, abstract, access, overloads | one failing-program test per rule |
| G3 | A compiler: class IR, JSON Schema contracts, A2A-style `card.json` | snapshot tests |
| G4 | Objects: instance dirs, constructors, one SDK session per object, resume per method call | runtime tests on the fake agent |
| G5 | Contracts enforced in code: input schema, `outputFormat`, Ajv re-check, `ensures` | fake agent returns bad output; runtime rejects it |
| G6 | Access modifiers and tool allowlists enforced by a `PreToolUse` guard | fake agent tries a forbidden write; hook denies it |
| G7 | Single `extends`, many `implements`, overloaded constructors, interface dispatch | checker + runtime tests |
| G8 | `try … escalate` to an `Escalation` doc plus a Jira issue under ESC-1 | fake Jira HTTP test; one live dry run with owner approval |
| G9 | Gates: `await approval(...)` over `Gate` (`HumanGate`, `AutoGate`) | scripted gate tests |
| G10 | An offline fake agent driver, so the whole suite runs with no model calls | the full suite runs offline |
| G11 | **The old SDLC as a Vision program** (`examples/sdlc/sdlc.vis`) running end to end on a toy repo | offline e2e test, plus one live run on the Max plan |

### 1.2 Non-goals (V0)
- Design-pattern library (backlog, owner §6.7). Relationships (`has:`, composition) beyond plain object references.
- A language server or editor support (Langium can add it later; skip in wave 1).
- Worktrees, merges, git of any kind in the runtime. (`parallel for` IS in V0, see §4.1, but without git.)
- `trusted` classes and Bash (owner, 2026-11-24: deferred). In V0 no class may list `Bash`; the keyword `trusted` is reserved.
- Real embeddings or multimodal payloads: `embedding` and `blob` are URI refs only.
- Gate UI, eval harness, deploy and maintain stages, marketplace, Claude Code plugin packaging.
- "Send back to an earlier stage" with stale-marking (L3). V0 returns the verdict as data (`sendBack`, `to`) so a program can loop; automatic staleness comes later.

---

## 2. Prior art: what we borrow

| Source | What it does | What Vision takes |
|---|---|---|
| NVIDIA NOOA (arXiv 2607.20709) | "An agent is a Python object": fields are state, methods are actions, docstrings are prompts, type annotations are contracts; a method with body `...` is filled by a validated LLM loop, ordinary methods run as code | Methods are either **prompt methods** (LLM, schema-validated) or **native methods** (TypeScript). Types on params and results are the contract. |
| DSPy signatures | Typed inputs and outputs with field descriptions; the docstring is the instruction | `///` doc comments on fields and params become JSON Schema `description`s. The method prompt is the instruction; the signature is separate from it. |
| A2A Agent Card | JSON card: name, description, version, capabilities, skills (id, name, description, tags, input/output modes) | The compiler emits `card.json` per class in that shape; each method is a skill with its in/out schemas. |
| Agent Behavioral Contracts (arXiv 2602.22302) | Contract = preconditions, invariants, governance, recovery; enforced at runtime (AgentAssert); compliance is probabilistic | Pre = input schema. Post = output schema + `ensures`. Invariants = datatype validation of state files on write. Governance = tool allowlist + path guard. Recovery = retry rounds, then `escalate`. We promise "checked", never "always correct". |
| Claude Agent SDK (TypeScript) | `query()` with `resume`, `sessionId`, `outputFormat: {type:'json_schema', schema}`, `disallowedTools`, `permissionMode`, `hooks` (`PreToolUse`, `PostToolUse`, `StopFailure`, `SessionStart`, `SessionEnd`, …), `cwd`, `maxTurns`, `maxBudgetUsd`, `settingSources`, in-process MCP servers; result `subtype` is `success` or `error_max_turns` / `error_during_execution` / `error_max_budget_usd` / `error_max_structured_output_retries`, with `structured_output` on success | The whole session layer. A `PreToolUse` hook returning `permissionDecision: "deny"` is the guard; a deny from any hook wins. |
| Langium | Grammar file → generated parser, typed AST, cross-references, validation registry; language server optional | Parser and AST; the checker is a plain function over the AST so it can later be wired into Langium's validator. |

---

## 3. The Vision language

### 3.1 Top-level declarations
| Keyword | Meaning |
|---|---|
| `import "path.vis"` | Bring in another file's declarations (`std/core.vis` is implicit) |
| `enum` | Closed set of literals → JSON Schema `enum` |
| `type` | Struct / DTO → JSON Schema object (closed: `additionalProperties: false`) |
| `doc` | Agentic document: a markdown file with typed YAML frontmatter plus a body |
| `interface` | Agent Contract: method signatures only |
| `agent` | Class: settings, state, constructors, methods. Modifier: `abstract` (`trusted` is reserved for v0.1) |
| `package` | Optional first line `package name` (default: the file's directory). Used by `protected` (Java-like) |
| `program` | Entry point with params, `bind`s, `fn`s and statements |

### 3.2 Grammar (Langium; synced with `src/language/vision.langium`, T18)
The block below is the real grammar, minus its file header. `src/language/vision.langium` is the source of truth; the T18 acceptance test checks that both define the same rules.
```langium
grammar Vision

entry Module:
    ('package' pkg=QualifiedName)?
    imports+=Import*
    decls+=Decl*;

QualifiedName returns string: ID ('.' ID)*;

// Soft keywords: keywords that may also name a parameter, field, method, variable or argument.
Name returns string:
    ID | 'doc' | 'type' | 'text' | 'markdown' | 'code' | 'number' | 'bool' | 'signal' | 'embedding' | 'uri'
    | 'state' | 'max' | 'rounds' | 'approval' | 'model' | 'tools' | 'skills' | 'mcps' | 'hooks' | 'workspace'
    | 'commands' | 'maxTurns' | 'budget' | 'prompt' | 'to';

Import: 'import' path=STRING;

Decl: Enum | TypeDecl | DocDecl | Interface | Agent | Program;

type Named = Enum | TypeDecl | DocDecl | Interface | Agent;

Enum:
    doc=DOC_COMMENT? 'enum' name=ID '{' values+=Name (',' values+=Name)* ','? '}';

TypeDecl:
    doc=DOC_COMMENT? 'type' name=ID '{' fields+=Field* '}';

DocDecl:
    doc=DOC_COMMENT? 'doc' name=ID '{' fields+=Field* ('body' ':' body=Primitive)? '}';

Field:
    doc=DOC_COMMENT? name=Name (optional?='?')? ':' type=TypeRef ('=' default=Literal)?;

TypeRef:
    (prim=Primitive
    | 'ref' '<' target=[Named:ID] '>'
    | 'blob' '<' mime=STRING '>'
    | named=[Named:ID])
    (list?='[' ']')?;

Primitive returns string:
    'text' | 'markdown' | 'code' | 'number' | 'bool' | 'signal' | 'embedding' | 'uri';

Interface:
    doc=DOC_COMMENT? 'interface' name=ID
    ('extends' supers+=[Interface:ID] (',' supers+=[Interface:ID])*)?
    '{' methods+=MethodSig* '}';

MethodSig:
    doc=DOC_COMMENT? name=Name '(' (params+=Param (',' params+=Param)*)? ')' '->' result=TypeRef;

Param:
    doc=DOC_COMMENT? name=Name (optional?='?')? ':' type=TypeRef;

Agent:
    doc=DOC_COMMENT? (abstract?='abstract')? 'agent' name=ID
    ('extends' parent=[Agent:ID])?
    ('implements' ifaces+=[Interface:ID] (',' ifaces+=[Interface:ID])*)?
    '{' members+=Member* '}';

Member: Setting | StateDecl | Constructor | Method;

Setting:
    key=('model' | 'tools' | 'skills' | 'mcps' | 'hooks' | 'workspace' | 'commands' | 'maxTurns' | 'budget' | 'prompt')
    ':' value=Value;

Value: Literal | ListLit | ObjectLit;

StateDecl:
    doc=DOC_COMMENT? access=('public' | 'protected' | 'private') 'state' name=Name ':' type=TypeRef
    ('at' path=STRING)? ('=' init=Literal)?;

Constructor:
    doc=DOC_COMMENT? 'constructor' name=Name? '(' (params+=Param (',' params+=Param)*)? ')' body=PROMPT?;

Method:
    doc=DOC_COMMENT? (abstract?='abstract' | native?='native' | override?='override')?
    name=Name '(' (params+=Param (',' params+=Param)*)? ')' '->' result=TypeRef
    ('ensures' ensures+=Expr (',' ensures+=Expr)*)?
    body=PROMPT?;

Program:
    doc=DOC_COMMENT? 'program' name=ID '(' (params+=Param (',' params+=Param)*)? ')'
    '{' binds+=Bind* fns+=Fn* body+=Stmt* '}';

Bind: 'bind' iface=[Interface:ID] 'to' cls=[Agent:ID];

Fn:
    'fn' name=Name '(' (params+=Param (',' params+=Param)*)? ')' ('->' result=TypeRef)? body=Block;

Block: '{' {infer Block} stmts+=Stmt* '}';

Stmt: Let | Assign | If | While | For | Match | Try | Raise | Return | ExprStmt;

Let: 'let' name=Name (':' type=TypeRef)? '=' value=Expr;
Assign: target=Name '=' value=Expr;
If: 'if' cond=Expr then=Block ('else' otherwise=(Block | If))?;
While: 'while' cond=Expr body=Block;
For:
    (parallel?='parallel')? 'for' item=Name 'in' coll=Path
    ('(' 'max' ':' max=INT ')')? body=Block;
Match: 'match' subject=Expr '{' cases+=Case+ '}';
Case: (value=CaseLabel | default?='_') '=>' body=Block;
// A case label is a bare enum value or a qualified one (`Verdict.approve`, decision 38).
CaseLabel returns string: Name ('.' Name)?;
Try:
    'try' ('(' 'rounds' ':' rounds=INT ')')? body=Block
    'escalate' '(' err=Name ')' 'to' target=Expr handler=Block?;
Raise: 'raise' kind=ID '(' message=Expr ')';
Return: 'return' {infer Return} value=Expr?;
ExprStmt: expr=Expr;

// Expressions (decision 23). Precedence low to high: or, and, not, comparisons (one level), unary minus,
// member/call. Binary operators loop, so they are left-associative. `and`, `or`, `not` are reserved words.
// `Expr` inlines the head of every level and runs the operator loops from high to low precedence, so the
// common path (no operator) is two rule calls deep: `Expr` then `Postfix`. Each nesting level of
// `new X(a: new X(...))` costs the parser stack, and the nesting limit (parse.ts) must still fit.
// The level rules below parse right operands only.
Expr:
    ({infer Unary} op='not' operand=Not | {infer Unary} op='-' operand=Postfix | Postfix)
    ({infer Binary.left=current} op=CompareOp right=Neg)*
    ({infer Binary.left=current} op='and' right=Not)*
    ({infer Binary.left=current} op='or' right=And)*;

And infers Expr:
    Not ({infer Binary.left=current} op='and' right=Not)*;

// `not` stacks (`not not a`); its operand is a comparison or another `not`.
Not infers Expr:
    {infer Unary} op='not' operand=Not | Compare;

Compare infers Expr:
    Neg ({infer Binary.left=current} op=CompareOp right=Neg)*;

CompareOp returns string: '==' | '!=' | '<' | '<=' | '>' | '>=';

// Unary minus does not stack: `--1` is an error, `-(-1)` is fine.
Neg infers Expr:
    {infer Unary} op='-' operand=Postfix | Postfix;

// Primary alternatives are inlined (one rule call less per nesting level). `( Expr )` is transparent.
Postfix infers Expr:
    ('(' Expr ')' | New | Approval | Exec | FnCall | Literal | ObjectLit | ListLit | VarRef) (
        {infer Call.receiver=current} '.' method=Name '(' args=NamedArgs? ')'
        | {infer Access.receiver=current} '.' member=Name
    )*;

// A `for` collection is a variable or member path only, so `(max: n)` after it is never call args.
Path infers Expr:
    VarRef ({infer Access.receiver=current} '.' member=Name)*;

New: 'new' cls=[Named:ID] ('.' factory=Name)? '(' args=NamedArgs? ')' ('as' id=STRING)?;
Approval: 'await' 'approval' '(' subject=Expr (',' args=NamedArgs)? ')';
Exec: 'exec' '(' args=NamedArgs ')';
// Free function call: a program `fn` (named args) or a predicate such as exists(x) / valid(x) (positional).
FnCall: fn=Name '(' (args=NamedArgs | positional+=Expr (',' positional+=Expr)*)? ')';
NamedArgs: args+=NamedArg (',' args+=NamedArg)*;
NamedArg: name=Name ':' value=Expr;
VarRef: name=Name;

Literal: StringLit | PromptLit | NumberLit | BoolLit;
StringLit: value=STRING;
PromptLit: value=PROMPT;
NumberLit: value=(DECIMAL | INT);
BoolLit: value?='true' | {infer BoolLit} 'false';
ListLit: '[' {infer ListLit} (items+=Expr (',' items+=Expr)* ','?)? ']';
ObjectLit: '{' {infer ObjectLit} (entries+=Entry (',' entries+=Entry)* ','?)? '}';
Entry: name=Name ':' value=Expr;

// Terminals: order matters (first match wins), so PROMPT precedes STRING and DOC_COMMENT precedes SL_COMMENT.
hidden terminal WS: /\s+/;
terminal PROMPT: /"""[\s\S]*?"""/;
terminal DOC_COMMENT: /\/\/\/[^\n\r]*(\r?\n[ \t]*\/\/\/[^\n\r]*)*/;
hidden terminal SL_COMMENT: /\/\/[^\n\r]*/;
terminal ID: /[_a-zA-Z][\w]*/;
terminal DECIMAL returns number: /[0-9]+\.[0-9]+/;
terminal INT returns number: /[0-9]+/;
terminal STRING: /"(\\.|[^"\\\r\n])*"/;
```
Notes:
- All receiver calls (`x.m(...)`) and `new`/`exec` arguments are **named**. Named args make "shape" well defined for overload choice. Free calls also take positional args, for predicates such as `exists(x)` / `valid(x)` (T03 allows positional args only there).
- Statements need no `;`. Comments are `//`; `///` is a doc comment (consecutive lines form one) that becomes a schema `description`.
- `Named` is any `enum`, `type`, `doc`, `interface` or `agent`. Agents and interfaces can be used as types (object handles).
- `exec` exists only in `program` bodies (owner-written code), never inside agents.
- **Expressions** (decision 23): precedence low to high is `or`, `and`, `not`, comparisons (`== != < <= > >=`, one level), unary minus, member/call. Binary operators are left-associative and build `Binary {op, left, right}`; `not` and `-` build `Unary {op, operand}`; `not` stacks, `-` does not (`--1` is an error; `-1` is `Unary` over `NumberLit 1`). Parentheses are transparent (no node). `and`, `or`, `not` are reserved and can never be names. `Expr` inlines the head of each level so plain operands cost two rule calls per nesting level.
- **Nesting limit**: `parse()` never throws. Before parsing it rejects input nested deeper than 64 levels of `{ [ (`, `else if` links and runs of `not`, with one diagnostic.
- **Departures from the first sketch** (T02, `sdlc/v0/tasks/T02/plan.md`): soft keywords via `Name` (`program Review(doc: ref<Doc>)`; `to` added for T04's `Edge { to: ... }`); free calls `FnCall`; `for` iterates a `Path` (so `xs (max: 3)` is never a call); variables are plain names (`VarRef`, `Assign.target`), resolved by the checker; the else branch is `If.otherwise`; no member assignment; `Call`/`Access` come from the `Postfix` loop; literals are typed nodes plus `ListLit`/`ObjectLit`; `DECIMAL` numbers; `doc=DOC_COMMENT?` on declarations; the parser is LL(3).

### 3.3 Datatypes (owner §6.4 mapped to V0)
| Owner mapping | Vision type | JSON Schema / storage in V0 | Checked by |
|---|---|---|---|
| string → text tokens | `text`, `markdown`, `code` | `string` (+ `contentMediaType` hint) | Ajv |
| int/float → embeddings | `embedding` | `string`, format `uri` (a URI ref to a vector file or store) | Ajv + ref exists |
| byte[]/blob → multimodal tokens | `blob<"image/png">` | `string`, format `uri`, mime recorded | Ajv + ref exists |
| bool → classification signal | `signal` | `{value: boolean, confidence: number 0..1}` | Ajv |
| struct/DTO → JSON Schema | `type X {…}` | closed object schema | `outputFormat` + Ajv |
| enum → constrained literal | `enum X {…}` | `enum` | `outputFormat` + Ajv |
| pointer/ref → URI / artifact id | `ref<T>`, `uri` | `string` `vis://<Class>/<id>/<access>/<path>` | Ajv + target exists + target validates as `T` |
| array/list → history / trajectory | `T[]` | `array` of `T` | Ajv |
| graph/tree → KG / execution DAG | `type` with `nodes[]` and `edges[]` (std `Dag<T>` is backlog) | object schema | Ajv |
| (control-flow scalars) | `number`, `bool` | `number`, `boolean` | Ajv | 

`number` and `bool` are plain scalars for counts, exit codes and flags (owner, 2026-11-24: keep them).

**Docs** (`doc Spec {…}`) are files: YAML frontmatter typed by the declared fields, then a markdown body. A method whose result is a doc type returns `ref<Doc>`; the runtime then validates the file. The six SDLC datatypes (`Intent`, `Spec`, `TaskList`, `Plan`, `Review`, `Decision`) and `Escalation` are **library code** in `std/`, not built-ins. Only `Decision`, `Escalation`, `Verdict` and `ErrorKind` are in `std/core.vis` because the runtime uses them (with the `Gate` and `Escalator` interfaces and their classes). In `std/sdlc.vis` (T17), `Intent`, `Spec`, `TaskList` and `Plan` are docs; `Task`, `Wave` and `Review` are plain types.

### 3.4 Example 1: `examples/hello.vis`
```vis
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

program Hello(file: uri) {
  let s = new Summarizer(tone: plain)
  let out = s.summarize(path: file)
  return out
}
```

### 3.5 Example 2: `examples/reviewers.vis` (interfaces, inheritance, overloads, gates)
```vis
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

agent StyleCritic extends Critic {
  tools: ["Read", "Write"]                       // narrows the parent's tools: allowed
  constructor(rules: text) """Load these style rules: {{rules}}"""
  constructor fromFile(rulesFile: uri) """Read the style rules in {{rulesFile}}."""
  override review(subject: ref<Doc>) -> Decision
    ensures exists(findings)
    """Check {{subject}} against the rules. Write findings, then decide."""
}

// A gate is just a class implementing Gate (std/core.vis), so an LLM reviewer can be one.
agent CriticGate implements Gate {
  model: "haiku"
  tools: ["Read"]
  approve(subject: ref<Doc>, ask: text) -> Decision """{{ask}} Review {{subject}}."""
}

program Review(doc: ref<Doc>) {
  bind Reviewer to StyleCritic
  let r: Reviewer = new Reviewer(rulesFile: "file:///rules.md")  // bind → StyleCritic; shape → fromFile
  let d = r.review(subject: doc)                                  // interface dispatch
  let g = new CriticGate()
  let d2 = await approval(doc, by: g, ask: "Is this ready?")     // sugar for g.approve(...)
  match d2.verdict {
    approve => { return d2 }
    _       => { raise Rejected(d2.comment) }
  }
}
```

### 3.6 Example 3 (the V0 proof): `examples/sdlc/sdlc.vis`
The old hard-coded pipeline as an ordinary program. Stages are classes; the pipeline is the program; gates and escalation are language features.
```vis
import "std/sdlc.vis"     // doc Intent, Spec, TaskList (waves of Task), Plan; type Review; interface Revisable

abstract agent Stage implements Revisable {
  model: "sonnet"
  tools: ["Read", "Glob", "Grep", "Write", "Edit"]
  workspace: "read"
  prompt: """You are one stage of a software delivery pipeline. Write only your own state files."""
  protected state log: markdown at "log.md"
  revise(comment: text) -> ref<Doc>
    """The owner asked for changes: {{comment}}. Update your output document and return it."""
}

agent Planner extends Stage {
  public state intent: Intent at "intent.md"
  constructor(idea: text) """The idea to plan: {{idea}}"""
  plan() -> Intent ensures valid(intent)
    """Write intent.md: Problem, Proposed outcome, Affected users and systems, Constraints, Open questions."""
}

agent SpecWriter extends Stage {
  public state spec: Spec at "spec.md"
  constructor(intent: ref<Intent>) """Your input is {{intent}}."""
  design() -> Spec ensures valid(spec)
    """Write spec.md from the intent. Flag every area of concern."""
}

agent Decomposer extends Stage {
  public state tasks: TaskList at "tasks.md"
  constructor(spec: ref<Spec>) """Your input is {{spec}}."""
  split() -> TaskList ensures valid(tasks)
    """Split the spec into at most 12 tasks grouped into dependency waves. Name each task's test files under tests/."""
}

agent Tester extends Stage {
  workspace: "write"
  commands: { test: "node --test" }              // exposed as the tool mcp__ultron__run(name: "test")
  constructor(task: Task, repo: text) """Task {{task}} in repo {{repo}}."""
  writeTests() -> Review """Write failing tests for each acceptance criterion. Run them; they must fail."""
}

agent Developer extends Stage {
  // The repo is writable except the tester's acceptance tests (spec 4 Workspace row, decision 22).
  workspace: { write: ["**"], deny: ["**/tests/acceptance/**"] }
  commands: { test: "node --test" }
  public state plan: Plan at "plan.md"
  constructor(task: Task, repo: text) """Task {{task}} in repo {{repo}}."""
  planWork() -> Plan ensures valid(plan) """Write plan.md: files, order, risks, proof."""
  build(lastError: text) -> Review
    """Implement the plan until the tests pass. Never edit the tests. Previous failure: {{lastError}}"""
}

// `repo` is a path relative to the project root (where `ultron run` starts), so it is text, not a uri.
program Sdlc(idea: text, repo: text) {
  bind Gate to HumanGate
  bind Escalator to JiraEscalator

  fn gated(stage: Revisable, out: ref<Doc>, by: Gate) -> ref<Doc> {
    let d = await approval(out, by: by)
    while d.verdict == changes {
      out = stage.revise(comment: d.comment)       // interface dispatch on Revisable
      d = await approval(out, by: by)
    }
    if d.verdict == reject { raise Rejected(d.comment) }
    return out
  }

  let owner = new Gate(name: "owner")
  let jira  = new Escalator(project: "ESC", epic: "ESC-1")

  let planner = new Planner(idea: idea)
  let intent  = gated(stage: planner, out: planner.plan(), by: owner)
  let writer  = new SpecWriter(intent: intent)
  let spec    = gated(stage: writer, out: writer.design(), by: owner)
  let splitter = new Decomposer(spec: spec)
  let tasks   = gated(stage: splitter, out: splitter.split(), by: owner)

  for wave in tasks.waves {
    // The end-of-wave gate shows this wave's escalations (decision 51). `changes` re-runs each task whose latest
    // try escalated, in a fresh try, and asks again (at most 3 times); `approve` goes on to the next wave;
    // `reject` (or sendBack, which has no stage to go back to inside a wave) ends the run with Rejected.
    let log = new WaveLog(wave: wave, tasks: tasks)
    // At most 3 `changes` re-runs per wave; a 4th stops the run (decision 52). Vision has no arithmetic, so the
    // count is three flags: re-run 1, 2 and 3 were asked for.
    let rerun1 = false
    let rerun2 = false
    let rerun3 = false
    let again = true
    while again {
      // The whole wave is looped every time, so each task keeps its index [i]; only due tasks run.
      parallel for t in wave.tasks (max: 3) {      // a wave's tasks run in parallel (§4.1)
        if log.due(task: t.id) {
          // A fresh try with new Tester and Developer objects in every round. The log records how it ended.
          try (rounds: 3) {
            // The try sets `round` and `lastError` in its block: "" in round 1, then the previous round's error.
            let tester = new Tester(task: t, repo: repo)
            tester.writeTests()
            let dev = new Developer(task: t, repo: repo)
            gated(stage: dev, out: dev.planWork(), by: owner)
            dev.build(lastError: lastError)
            // Only this run counts (L10). The command is the program's; the task only narrows it to its own
            // test files, and exec refuses any file outside the repo's tests/ folder.
            let r = exec(cmd: "node --test", cwd: repo, under: "tests", files: t.tests,
                         report: "node-test", timeout: "20m")
            // A pass needs exit 0 and a TAP summary with at least one real test and no failure (decision 50).
            if not r.passed { raise CommandFailed(r.log) }
            log.passed(task: t.id)
          } escalate (e) to jira {
            // `e` names the escalation the try filed, so the wave gate can list it (decision 51).
            log.escalated(task: t.id, escalation: e.id, kind: e.kind, doc: e.path)
          }
        }
      }
      // Escalations whose task passed later are resolved, so the run can still exit 0.
      jira.resolve(ids: log.fixed(), note: "a later try of its task passed")
      // A gate's subject is a doc ref: the WaveReport carries the TaskList ref and this wave's escalations.
      let w = await approval(log.report(), by: owner, ask: "Wave done. Continue?")
      if w.verdict == reject or w.verdict == sendBack { raise Rejected(w.comment) }
      again = w.verdict == changes
      if again and rerun3 { raise Rejected(log.limit(max: 3)) }
      if again and rerun2 { rerun3 = true }
      if again and rerun1 { rerun2 = true }
      if again { rerun1 = true }
    }
  }
  return tasks
}
```
Run it: `ultron run examples/sdlc/sdlc.vis --arg idea="Add a slugify() helper" --arg repo=examples/sdlc/toy-repo`.
Offline: `ultron run … --driver fake --fixtures examples/sdlc/fixtures/pass --bind Gate=AutoGate --bind Escalator=FileEscalator` (fixture sets `pass`, `fail`, `two-waves`, `fail-then-fix`).
Loose ends of the first sketch, fixed in T17 (decisions 46-50; a test pass also needs a real TAP summary, decision 50): `lastError` is the one the `try` declares in each round; the wave gate's subject is a doc ref (since T27, the wave's `WaveReport`, below); `repo` is `text` (a path relative to the project root, which `--arg` gives as text); the test command is the program's own `node --test`, and a task only narrows it to its own test files, which `exec` refuses outside the repo's `tests/` folder (`under`); an import resolves relative to the importing file, else relative to the project root, so `import "std/sdlc.vis"` finds `<root>/std/sdlc.vis`. `ultron run` and `ultron resume` go through the T12 journal and one T13 write-claim table, so a run paused at a `HumanGate` continues with `ultron resume <runId>`.

The end-of-wave gate (decision 51, T27). Vision has no list append, so the program cannot collect what a `parallel for` did; the std native class `WaveLog` (`std/sdlc.vis`, natives in `src/std/wavelog.ts`) keeps one wave's record in its own `public/report.md`, a `WaveReport` doc: the TaskList ref and a copy of its waves, the wave's task ids, which tasks passed and which are still escalated, and every escalation of the wave (`id`, `task`, `kind`, `status`: `open`, `retried` or `fixed`, and its doc path). The escalation handler's `e` names the escalation the try filed (`e.id`, `e.path`, and `e.issue` once filed), so the try's handler records it. The gate asks about `log.report()`; HumanGate prints the report's `notes`, one line per escalation, under the question. `approve` goes on to the next wave; `changes` loops the wave again and runs only the tasks `log.due` names (never tried, or latest try escalated), each in a fresh `try (rounds: 3)` with new objects, at most 3 times per wave (decision 52: a 4th `changes` raises `Rejected` with `log.limit(max: 3)`, which names the wave and says the re-run limit of 3 was reached; the count is three flags, since Vision has no arithmetic); `reject` and `sendBack` raise `Rejected` (exit 1). A task that passes after escalating makes its escalations `fixed`; the program resolves them (`jira.resolve(ids: log.fixed(), note: ..)`, a native on `FileEscalator` and `JiraEscalator` that writes `resolved:` into the Escalation doc), and a run whose escalations are all resolved exits 0, not 3. `JiraEscalator.resolve` leaves the Jira issue open in V0. All wave gates share the question id `owner@[]` (the sequential `for` adds no path entry); the journal replays in order, so resume still re-asks the right one (T27 unit test, two waves).

---

## 4. Semantics and enforcement

Rule: every row's "Enforced by" is code. Prompt text may *explain* a rule to the model but never *is* the rule.

| Feature | Semantics | Enforced by |
|---|---|---|
| Class (`agent`) | Settings + state + constructors + methods. Compiles to `ClassIR` (JSON, Zod-typed) in `.ultron/build/<Class>.json` plus `contract.json` and `card.json` | compiler |
| Object | `new C(...)` creates `.agents/<C>/<id>/` with `public/ protected/ private/`, `object.json` (class, id, ctor, args, sessionId, classHash, createdAt). One Agent SDK session per object; every method call resumes it (`resume: sessionId`) | runtime (objects, session manager) |
| Constructor | Pick overload (below); validate args with Ajv; create dirs; write state templates (`init` values, or a frontmatter skeleton for docs); run the constructor prompt as the session's first turn; save `sessionId` | runtime |
| State | Each `state` field is a file under its access dir (`at` path, or `<name>.md` / `.json` by type). Doc and struct fields are validated **before** each write | `PreToolUse` hook on Write/Edit: parse the would-be content (Edit is applied in memory first), validate frontmatter/JSON with Ajv, deny with the errors |
| `public` | Any object may read; only the owner object writes | path guard hook |
| `protected` | Java-like (owner, 2026-11-24). Owner object reads and writes. Objects of a **subclass** of the owner's class, and objects of any class in the **same package**, may read. Others are denied. Cross-object writes stay denied, as for `public` | path guard hook (package and class chain recorded in `object.json`) |
| `private` | Owner object only | path guard hook |
| Workspace | Per class, for the program's target directory: `workspace: none | read | write`, or path-level `workspace: { read: [globs], write: [globs], deny: [globs] }` (globs relative to the workspace root; `read` defaults to `["**"]` when `write` is given; **`deny` wins** over read and write, for every file tool and for `commands:` that the runtime can attribute). Children may only narrow (fewer write globs, more deny globs). Use: a Developer gets `deny: ["tests/acceptance/**"]` so it can never weaken the tester's check (playbook Stage 4, step 7; owner, 2026-11-25) | checker (narrowing) + path guard hook |
| Everything else | Denied: other `.agents/` dirs not allowed above, `.ultron/` (transcripts, journal), any path outside the instance dir and workspace | path guard hook |
| Tools | Class `tools:` is an allowlist. Session gets `disallowedTools` = every known tool not in the list, `permissionMode: "dontAsk"`, and a no-matcher `PreToolUse` hook that denies any tool not in the list (catches tools we did not know about) | SDK options + hook |
| Bash | No class may list `Bash` in V0 (`trusted` deferred to v0.1); the checker rejects it and the allowlist hook denies it. Commands an agent needs (tests) go through `commands:` → in-process SDK MCP tool `mcp__ultron__run(name)` that runs only declared commands, in one fixed shell, with timeout and log | checker + hook + runtime-owned exec |
| Contract (interface) | Method = in-schema, out-schema, allowed tools, raised errors. Compiled to `contract.json` | compiler |
| Contract input | Args validated by Ajv before the session resumes | runtime |
| Contract output | `outputFormat: {type: "json_schema", schema}`; then the runtime re-validates `structured_output` with Ajv (never trusts the SDK alone); doc results: the ref must exist and validate; `ensures exists(x)`, `valid(x)` checked after | runtime |
| Contract repair | On invalid output: resume the same session with the Ajv errors, up to 2 repairs per call; then raise `ContractViolation` | runtime |
| Abstract agent | Has `abstract` methods (no prompt). `new` on it is a checker error; the runtime also refuses (defence in depth). A concrete subclass must implement every abstract and interface method | checker + runtime |
| Inheritance | Single `extends`. Prompt: parent's `prompt` first, child's appended. `tools`: child ⊆ parent. `skills`, `mcps`, `hooks`: union. State: child may add fields, never remove or retype (same name ⇒ same type and access). `override` must keep an identical signature in V0. `model`, `maxTurns`, `budget` may be overridden | checker |
| `implements` | Many interfaces; every method present with an identical signature | checker |
| Polymorphism: constructors | Args are named. Candidates = constructors whose required params ⊆ given names ⊆ all params; then Ajv-validate the args against each candidate's schema. Exactly one match wins; zero or more than one is an error. The checker flags two overloads with the same required-name set as ambiguous. `new C.factory(...)` names one directly | checker + runtime |
| Polymorphism: dispatch | A variable typed by an interface holds any implementing object; `x.m(...)` looks up `m` in the object's class method table (built by the compiler, inheritance resolved). `bind I to C` makes `new I(...)` construct `C`; `--bind I=C` on the CLI overrides it (tests use this) | compiler (vtable) + runtime |
| Enums | JSON Schema `enum` everywhere they appear (args, outputs, frontmatter). `match` on an enum must cover all values or use `_` | schema + checker |
| Encapsulation | Callers get the contract output only. Transcripts go to `.ultron/runs/<run>/transcripts/`, which no agent can read | runtime + path guard |
| `try … escalate` | Run the block; on an error, record it and rerun the block, up to `rounds` (default 1). Each round declares `round` (1, 2, ...) and `lastError` (`""` in round 1, then `Kind: message` of the previous round's error) in the block scope (decision 46). After the last round: write an `Escalation` doc and call `target.escalate(e)` (an `Escalator`), then run the handler block if any (its `e` has `kind`, `message`, `raisedAs?`, and, since T27, the filed escalation's `id`, `path` and `issue?`), then continue after the `try` | interpreter |
| Errors (`ErrorKind`) | `ContractViolation`, `MaxTurns` (`error_max_turns`), `Budget` (`error_max_budget_usd`), `ApiError` (`error_during_execution`, `StopFailure` hook), `UsageLimit`, `Stalled`, `GuardViolation` (more than 5 hook denials in one call), `Rejected` (gate), `CommandFailed` (exec), `Raised` (program `raise`) | session manager maps SDK results; hooks count denials |
| Escalation | `Escalation` doc in `.ultron/runs/<run>/escalations/E<n>.md` (class, object, method, kind, rounds with what each did, last errors, links). `JiraEscalator` creates a Bug (errors) or Story (`Rejected`) under the epic via Jira REST, logging in with `JIRA_EMAIL` + `JIRA_API_TOKEN` from env (never stored in the repo). If the epic is closed, it reopens it first (owner, 2026-11-24); `FileEscalator` only writes the doc. Issue key goes back into the doc. Both have a native `resolve(ids, note)` (T27, decision 51) that writes `resolved: <note>` into the doc when a later try passed; the Jira issue stays open in V0 | runtime + std native classes |
| Gates | `await approval(s, by: g, ask: q)` compiles to `g.approve(subject: s, ask: q)` on interface `Gate` → `Decision {verdict: approve | changes | reject | sendBack, to?: text, comment: text}`. `HumanGate` (native): prints the subject path and question, reads the verdict and comment on stdin, writes a `Decision` doc. If the owner quits, the run pauses (exit 75) and `ultron resume <run>` asks again (owner, 2026-11-24). `AutoGate` (native): approves when the subject validates as its type, else `changes` with the errors. Any class implementing `Gate` is a gate | compiler (desugar) + runtime |
| Native methods | `native` methods are implemented in TypeScript and registered by name (`std/core.vis` classes). They have contracts like any method | runtime registry |
| Facts | Model aliases (`sonnet` → id), prices, Jira site/project come from `reference/facts.yaml` (dated). Injected into system prompts and used by the runtime; agents never guess them (L7) | runtime |

### 4.1 `parallel for` (owner, 2026-11-24: in V0, without git)
- `parallel for x in xs (max: n) { … }` runs iterations concurrently, at most `n` at once (default 3; usage limits on the Max plan argue for small `n`). The loop ends when all iterations end; errors inside an iteration stay in that iteration (its own `try`).
- Each object already has its own instance dir and session, so object state never collides.
- Shared workspace writes are guarded by **write claims**: the first object to write a workspace file in a `parallel for` claims it until the loop ends; another iteration writing the same file is denied by the path guard and raises `WriteConflict` (escalated like any error). No worktrees, branches or merges in the runtime.
- The journal records an iteration index per entry, so `ultron resume` replays each iteration's effects in its own order.
- Tasks in one wave are independent by definition (tasks.md), so conflicts mean the task split was wrong; that is what the escalation says.

### 4.2 The path guard in detail
- Inputs: tool name and input. File tools: `Read`, `Write`, `Edit`, `NotebookEdit` (`file_path`), `Glob`, `Grep` (`path`, and `pattern` if absolute).
- Resolve to an absolute path: `path.resolve(cwd, p)`, then `fs.realpath` on the longest existing prefix (defeats `..` and symlinks). Compare case-insensitively on Windows.
- `Glob`/`Grep` with no path search the session `cwd`, which is the instance dir. A path that is an ancestor of a forbidden dir (for example `.agents/`) is denied.
- Decision table from §4. Deny returns `permissionDecision: "deny"` with a reason. Every decision goes to the run journal.
- Policy is fixed when the session starts (L8). If a class changes, its `classHash` changes and the runtime refuses to resume old sessions unless `--rebind`; then it starts a new session on the same state dir.

---

## 5. Runtime architecture

### 5.1 Modules
| Module | Job | Key types |
|---|---|---|
| `language/` | Langium grammar, generated parser, `parse(file) → Module AST` with diagnostics | `Module`, `Agent`, … (generated) |
| `checker/` | Pure functions over the AST: name resolution, types, inheritance, abstract, overload ambiguity, Bash only in `trusted`, `match` coverage | `Diagnostic {code, message, range}` |
| `compiler/` | AST → `ClassIR`, `ProgramIR`; Vision types → JSON Schema 2020-12 (closed objects, no recursion); `contract.json`, `card.json`; method tables; desugar `await approval` | `ClassIR`, `MethodIR`, `ProgramIR` (Zod) |
| `runtime/interpreter` | Runs `ProgramIR` statements; scopes; `fn`; loops; `try` rounds; `exec` | `Value`, `RunContext` |
| `runtime/objects` | Instance dirs, `object.json`, constructors and overload choice, state templates | `ObjectRef` |
| `runtime/journal` | Append-only `journal.jsonl` per run: every effect (`new`, call, gate, exec, escalate) with seq, input hash and output. `ultron resume <run>` replays recorded effects and goes live at the first unrecorded one (L11, L16) | `JournalEntry` |
| `session/` | `AgentDriver` interface; `SdkDriver` (real `query()`); `FakeDriver`; `SessionManager` (build options, resume, repair loop, heartbeat, stall watchdog, error mapping, cost) | `SessionRequest`, `SessionResult` |
| `guard/` | Hook callbacks: tool allowlist, path guard, doc validator, Bash logger, denial counter | `HookCallbackMatcher[]` |
| `escalation/` | `Escalation` doc writer; Jira REST client; file escalator | `EscalationDoc` |
| `std/` | `core.vis` (`Gate`, `HumanGate`, `AutoGate`, `Escalator`, `JiraEscalator`, `FileEscalator`, `Decision`, `Escalation`, `Verdict`, `ErrorKind`) and `sdlc.vis` | Vision source + native impls |
| `cli/` | `ultron check | build | run | resume | objects` | — |

### 5.2 Data flow
```
app.vis ──parse──▶ AST ──check──▶ diagnostics (exit 2 on error)
                      └─compile─▶ .ultron/build/{Class.json, contract.json, card.json, program.json}
ultron run ──▶ interpreter ──new/call──▶ objects ──▶ SessionManager ──▶ AgentDriver (Sdk | Fake)
                    │                                   │  options: cwd=instance dir, outputFormat,
                    │                                   │  disallowedTools, permissionMode dontAsk,
                    │                                   │  hooks (guard/*), settingSources [], resume
                    ├─▶ journal.jsonl (every effect)    └─▶ result → Ajv check → repair or ContractViolation
                    ├─▶ gates (HumanGate stdin | AutoGate)
                    └─▶ escalation (doc + Jira)
```

### 5.3 Session manager
- `AgentDriver.run(req: SessionRequest): AsyncIterable<DriverEvent>` ending in a `SessionResult {sessionId, subtype, structured?, errors[], costUsd, turns}`. `SdkDriver` wraps `query()`; `FakeDriver` replays fixtures. Both call the **same** hook callbacks for every tool use, so guard tests on the fake prove the real guard.
- Options per call: `cwd` = instance dir; `systemPrompt` = preset `claude_code` with `append` = class prompt chain + facts; `settingSources: []` (no user or project settings leak in; config is fixed before start, L8); `model` from facts; `maxTurns`, `maxBudgetUsd` from class; `mcpServers` = class `mcps` + in-process `ultron` server (`run` tool for `commands:`).
- **Max plan only (owner, 2026-11-24).** ultron runs on the owner's Max plan through `claude login`, never on per-call API billing. Before starting any SDK session, `SessionManager` checks `process.env.ANTHROPIC_API_KEY`. If it is set, it refuses with a clear error: "ANTHROPIC_API_KEY is set, so this session would bill per call. Unset it to use your Claude plan, or pass --allow-api-key." Only `--allow-api-key` (CLI) / `allowApiKey: true` (API) skips the check. The check runs in code before `query()`, for every session, including constructors and repairs. Source: https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-plan (a plan login draws from the plan's limits; an API key draws on API billing instead). Owner's note: plan login is for personal use only (the article as fetched on 2026-11-24 does not state this or name the env var; recheck it before the live run).
- Heartbeat: a line to the run log every 30 s while a call runs. Stall watchdog: no SDK message for 10 min → abort, then resume the same session once with "You were resumed after a stall; re-read files before editing" (L12, L16); a second stall raises `Stalled`.
- Usage limit: raise `UsageLimit`, exit 75; the journal and saved session ids let `ultron resume` continue later.
- Cost: sum `costUsd` per run; print it in INR using the rate in `facts.yaml` (estimate only; Max plan usage is not billed per call).

### 5.4 Runtime-owned commands (L5, L10, L15)
`exec(cmd, cwd, timeout)` in programs (plus `under` and `files`, decision 49: `files` narrows the program's command to files inside `<cwd>/<under>`; and `report: "node-test"`, decision 50: the result's `passed` also needs a TAP summary with real tests and no failure) and `mcp__ultron__run(name)` for agents both use one runner: spawn in one fixed shell, stream to `.ultron/runs/<run>/exec/<n>.log`, enforce the timeout, return `{exitCode, log: uri, durationMs}`. A test that fails then passes on an immediate rerun is recorded as flaky in the journal. Only the program's own `exec` result decides pass/fail; agent-reported results are advisory.

### 5.5 CLI
| Command | Does | Exit codes |
|---|---|---|
| `ultron check app.vis` | parse + check | 0 ok, 2 errors |
| `ultron build app.vis` | + compile to `.ultron/build/` | 0, 2 |
| `ultron run app.vis --arg k=v … [--driver fake --fixtures dir] [--bind I=C] [--allow-api-key]` | build + run | 0 ok, 1 runtime error, 3 finished with escalations (not counting resolved ones, T27; a missing doc counts as open), 75 paused |
| `ultron resume <runId>` | replay the journal, continue | as `run` |
| `ultron objects` | list instances and session ids | 0 |
Output is plain text, no colour or ANSI in V0 (avoids L1). `NO_COLOR` is honoured anyway.

### 5.6 Repo layout
```
package.json  tsconfig.json  biome.json  vitest.config.ts  langium-config.json  .gitattributes (eol=lf)
reference/facts.yaml              dated facts: model ids, INR rate, Jira site/project/epic
src/language/vision.langium       grammar (generated/ is produced by `npm run build`, gitignored)
src/language/parse.ts
src/checker/  src/compiler/  src/runtime/  src/session/  src/guard/  src/escalation/  src/cli/
src/std/natives.ts                HumanGate, AutoGate, JiraEscalator, FileEscalator
std/core.vis  std/sdlc.vis
examples/hello.vis  examples/reviewers.vis
examples/sdlc/sdlc.vis  examples/sdlc/toy-repo/  examples/sdlc/fixtures/
tests/unit/**  tests/e2e/**  tests/fixtures/bad/*.vis
scripts/lint-chars.mjs            BOM / invisible / control-character check (L14, L15)
```
Package manager: **npm** (pnpm uses junctions on Windows; avoid). ESM, Node 20+. Commands: `npm run build` (langium generate + tsc), `npm run lint` (biome + tsc --noEmit + lint-chars), `npm test` (vitest, offline). No git calls anywhere in `src/`.

---

## 6. Testing strategy

TDD per task: commit failing tests first, then code. For a bug, a failing test first; fix code, never the test. At most 3 rounds, then the owner. All tests run **offline** on `FakeDriver`; no model calls in `npm test`.

### 6.1 The fake agent
`FakeDriver` reads fixtures keyed by `<Class>.<method>` (and call index): a list of steps, each a tool call (`{tool: "Write", input: {...}}`) or a final `{structured: {...}}` or an error (`{error: "error_max_turns"}`). Each tool call is passed through the real hook callbacks; allowed file tools are executed for real inside a temp dir. This proves guards, doc validation, repair loops and error mapping without a model.

### 6.2 Which tests prove each feature
| Feature | Test (Vitest) |
|---|---|
| Parser | every `examples/*.vis` and `std/*.vis` parses with no diagnostics; each `tests/fixtures/bad/*.vis` gives its expected error code |
| Checker | one bad program per rule: unknown name, `new` on abstract, tools widened in child, state retyped, missing interface method, ambiguous overloads, Bash outside `trusted`, non-exhaustive `match` |
| Compiler | snapshot of `ClassIR`, JSON Schemas, `contract.json`, `card.json` for `reviewers.vis`; every emitted schema compiles in Ajv |
| Objects / constructors | `new` creates the dir tree and `object.json`; overload picked by shape; zero/two matches raise |
| Sessions | second call passes `resume` with the saved id (asserted on the fake's recorded requests) |
| **Max plan guard** | with `ANTHROPIC_API_KEY` set in the test env, `run` fails before any driver call with the "unset it" error and the driver records zero requests; with `--allow-api-key` it proceeds; with the variable unset it proceeds |
| Contracts | fake returns invalid output → repair prompt with Ajv errors → valid output accepted; three bad outputs → `ContractViolation`; `ensures valid(spec)` fails on a bad doc |
| Access modifiers | fake object A tries to Read B's `private/` → denied; Read B's `public/` → allowed; Write B's `public/` → denied; protected read by a subclass object → allowed, by a same-package object → allowed, by an unrelated class in another package → denied; `..` and absolute-path escapes denied |
| Tool allowlist | `Bash` in any class → checker error, and denied by the hook; tool not in `tools:` → denied |
| `parallel for` | 3 fake iterations with `max: 2` never exceed 2 concurrent sessions; two iterations writing the same workspace file → second gets `WriteConflict`; resume replays per iteration |
| Datatypes | Write a `Spec` doc with a missing frontmatter field → denied with the error; valid one → allowed; Edit that breaks the frontmatter → denied |
| Inheritance / dispatch | child prompt = parent + child (asserted on the system prompt sent); `bind` + interface call reaches the right class |
| try / escalate | three failing rounds → `Escalation` doc with three rounds recorded + one `FileEscalator` call; `JiraEscalator` against a stubbed `fetch` sends the right project, parent and issue type |
| Gates | `AutoGate` approves a valid doc and returns `changes` for an invalid one; `HumanGate` with a scripted stdin |
| Journal / resume | kill after effect 3 (simulated), `resume` replays 1–3 without driver calls and continues live |
| Exec | timeout kills; log file written; exit code returned |
| Lint | `lint-chars` fails on a BOM and on U+2028 in a fixture |
| **SDLC e2e (G11)** | `sdlc.vis` with `--driver fake --bind Gate=AutoGate --bind Escalator=FileEscalator` runs plan → spec → tasks → tests → build → `exec` on `toy-repo`, ends with exit 0; a second fixture set fails one task three times and ends with exit 3 and one escalation |

### 6.3 Live checks (owner approval first)
- One live `hello.vis` run, then one live `sdlc.vis` run on the toy repo with `HumanGate`, on the Max plan. Before it, state the expected usage (number of sessions and turns) and get approval.
- One live `JiraEscalator` call creating a test issue under ESC-1 only after the owner says yes.

### 6.4 verify_with
V0 has no visual output: everything is plain text, no ANSI. Every acceptance criterion uses `verify_with: vitest` or `verify_with: cli-output` (exact text compare). If colour or a gate UI is added later, criteria must name a visual check (terminal render with carried-over ANSI state, or a screenshot through playwright), per L1.

---

## 7. MCP plan

Owner permission (2026-11-24): spec and SDLC agents may use any available MCP server without asking per call. Guards: inspect and research only during Design; no paid resources, deploys or DNS changes without approval; Gmail drafts only.

| MCP / tool | Agent / stage | Why |
|---|---|---|
| WebFetch (built-in, not an MCP) | This spec agent (Design) | Read the NOOA and ABC abstracts, Agent SDK TypeScript reference and hooks guide, the Max-plan SDK article. **No MCP servers were used for this spec.** |
| WebFetch on code.claude.com docs (or the `claude-code-guide` agent) | Build: session and guard tasks | Confirm exact SDK option names before coding (`outputFormat`, `disallowedTools`, `tools`, hook output shape) |
| Atlassian MCP (read only) | Build: escalation task | Inspect ESC issue types, the epic link field and transitions to shape the REST payload. No writes until the owner approves |
| Atlassian MCP (write) | Main session, per CLAUDE.md | File escalations when a task fails 3 rounds (existing rule) |
| GitHub MCP | Deploy | Open PRs from task branches; never push `main` |
| git MCP | Build subagents (optional) | Status and diff in their own worktree; the runtime itself never uses git |
| playwright / claude-in-chrome | None in V0 | No visual output. Reserved for `verify_with` if a gate UI appears |
| In-process `ultron` SDK MCP server | Vision runtime, every class with `commands:` | Runs declared commands for agents so they need no Bash |

---

## 8. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Langium learning curve; ESM and generation setup eats a wave | Grammar task is first and alone; no language server; the checker is plain TS, not Langium validators; keep the grammar small (this sketch); use Langium's test helper `parseHelper` |
| Structured outputs reject some JSON Schema features | Compiler emits a conservative subset (closed objects, no recursive `$ref`, no `oneOf` on outputs); the runtime re-validates with Ajv anyway; snapshot tests on emitted schemas |
| SDK tool names change, so `disallowedTools` misses a new tool | The no-matcher `PreToolUse` allowlist hook denies any tool not on the class list |
| Bash bypasses the path guard | No Bash in V0 at all; agents use `commands:` |
| `parallel for` races and hits usage limits faster | Write claims in the path guard; `max` cap (default 3); per-iteration journal; no git merges |
| LLMs ignore instructions | Nothing depends on obedience: outputs are schema-checked, writes are hook-checked, results come from `exec` |
| Windows: paths with spaces, case, `\` vs `/`, CRLF | One path module (resolve + realpath + case fold); `.gitattributes eol=lf`; files written with `\n`; tests run from a temp dir; no git, junctions or worktrees in the runtime; npm, not pnpm |
| Invisible characters and BOMs in agent-written source (L14, L15) | `lint-chars` in `npm run lint` |
| Usage limits or stalls mid-run (L11, L16) | Journal + saved session ids; `ultron resume`; watchdog with one resume |
| Accidental per-call API billing | Session manager refuses when `ANTHROPIC_API_KEY` is set unless `--allow-api-key` |
| Live runs cost plan usage | Offline fake driver for all tests; live runs only with a stated estimate and owner approval |
| Scope creep | Non-goals list; 17 tasks in tasks.md; patterns, relationships, Bash/trusted and LSP deferred |
| Self-hosting slips | Target: from wave 3–4, run `sdlc.vis` with real Planner/SpecWriter on the next small task; if the runtime is not ready, keep running the SDLC by hand |

---

## 9. Suggested split (input to Stage 3, not final)
| # | Task | Est. h |
|---|---|---|
| 1 | Scaffold: npm, tsconfig, biome, vitest, `lint-chars`, `facts.yaml` | 1 |
| 2 | Grammar + parser + bad-program fixtures | 2.5 |
| 3 | Checker | 2 |
| 4 | Compiler: IR, JSON Schema, contract/card, vtables | 2 |
| 5 | Driver interface + FakeDriver + SdkDriver + Max-plan guard | 2 |
| 6 | Guard hooks: tool allowlist, path guard, doc validator | 2 |
| 7 | Objects + constructors + overloads + session manager (resume, repair, watchdog) | 2 |
| 8 | Interpreter: statements, `fn`, dispatch, `bind`, `exec`, `parallel for` + write claims, journal/resume | 3.5 |
| 9 | Gates: `HumanGate`, `AutoGate`, desugar | 1 |
| 10 | Escalation: doc, `FileEscalator`, `JiraEscalator` | 1 |
| 11 | CLI | 1 |
| 12 | `std/sdlc.vis`, `sdlc.vis`, toy repo, fixtures, offline e2e, live demo | 2 |
Total ≈ 22 h.

---

## 10. Decisions log

### 10.1 Owner decisions, 2026-11-24 (final)
1. Syntax: custom syntax with a real parser (md + YAML can't capture state).
2. Runtime: TypeScript on Node 20+; Langium parser (no language server in wave 1); Zod 4 + Ajv; Vitest.
3. Objects: each object is its own Agent SDK session; contract output is schema-checked by the runtime.
4. Agentic datatypes: the primitive/composite mapping of intent §6.4; embeddings and blobs are URI refs in V0.
5. Polymorphism: both overloaded constructors by arg shape and interface dispatch.
6. Inheritance: single `extends` + many `implements`.
7. Design patterns: backlog, not V0.
8. Gates: `await approval(...)` sugar over a `Gate` interface with `HumanGate` and `AutoGate`.
9. Bash: most agents get none; only a few trusted classes.
10. Names: language **Vision** (`.vis`), runtime **ultron**; CLI first (`ultron run app.vis`), plugin later.
11. MCP use: spec and SDLC agents may use any available MCP without asking per call; recorded in §7.
12. Build in waves: `tasks.md` groups tasks into dependency waves; one wave at a time, parallel subagents, review after each wave.
13. Max plan only: ultron runs via `claude login` on the owner's Max plan, never per-call API billing; the runtime refuses to start a session when `ANTHROPIC_API_KEY` is set unless `--allow-api-key` is passed (§5.3, test in §6.2).

14. Compile target: `.ultron/build/` only; no `.claude/agents/` output (CLAUDE.md updated).
15. Keep plain `number` and `bool` next to the agentic types.
16. HumanGate: terminal prompt; quitting pauses the run, `ultron resume` continues.
17. `parallel for` is in V0, without git: concurrency cap plus write claims (§4.1).
18. Jira: `JIRA_EMAIL` + `JIRA_API_TOKEN` from env; reopen ESC-1 automatically when closed.
19. `protected` is Java-like: subclass objects and same-package objects may read (§4).
20. `trusted` classes and Bash are deferred to v0.1; no Bash in V0.
21. Toy repo: plain JavaScript tested with `node --test`, no install step.
22. Path-level workspace rules (`read`/`write`/`deny` globs, deny wins) so a Developer can never edit acceptance tests (2026-11-25).
23. Expressions (2026-11-25, from T02 testing): parentheses, `<` `<=` `>` `>=`, `and` `or` `not`, unary minus (negative numbers). Precedence low→high: `or`, `and`, `not`, comparisons, unary minus, member/call. Also record T02's grammar departures (soft keywords as names, free calls `exists(x)`/`valid(x)`, `If.otherwise`, `for` over a path, no member assignment) in §3.2. Task T18.
24. The Max-plan check (§5.3) also refuses `ANTHROPIC_AUTH_TOKEN` (process env and `options.env`), since it also bypasses plan login (2026-11-25). Task T19.
25. Path guard: a wildcard must not reach a file through an existing junction or symlink inside an allowed folder; Glob/Grep results are realpath-checked, and any hit outside the allowed set is filtered out or the call is denied (2026-11-25). Task T20.
26. Path-level read globs: a search (Glob/Grep) from a folder that is not itself a read glob is allowed, but its results are filtered to files the read/write globs allow and that deny does not cover; nothing outside them is listed or read (2026-11-25). Task T20.

27. The Max-plan check also refuses when any other non-plan auth is configured: `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, `ANTHROPIC_PROFILE`, or an `apiKeyHelper` setting, unless `--allow-api-key` (2026-11-25). Task T21, after ESC-10 is fixed.
28. Consistent search rule: any read or write grant allows a Glob/Grep search from a folder that contains denied or ungranted paths; results are always filtered to allowed, non-denied files (supersedes T07's stricter rule for write grants; 2026-11-25). Task T22.
29. A constructor that fails leaves its object folder marked `failed`. A later `new` with the same id moves that folder to `.agents/<Class>/.failed/<id>-<time>/` (kept for debugging) and builds a fresh object, so a `try` rerun works (owner, 2026-11-25). Task T09.
30. Agent `commands:` runs are stopped after 20 minutes (from the §5.4 exec example). The agent gets `CommandFailed`; a session that stays stuck ends as `Stalled` (owner, 2026-11-25). Task T10.
31. Stall watchdog: a session is stalled after 10 minutes with no SDK message, hook call or running command; one resume, then `Stalled`. Streaming text counts as activity (owner, 2026-11-25). Task T10.
32. `SdkDriver` emits a progress event for every SDK message so the stall watchdog sees activity (owner, 2026-11-25). Task T10 (changes T06).
33. `UsageLimit` only on the SDK's rejected `rate_limit_event` or Claude's own "usage limit reached" error; any other 429 or rate-limit text is `ApiError` (owner, 2026-11-25). Task T10.
34. Wave 6 choices approved after research (owner, 2026-11-25): block-scoped `let`; a bare enum value is its name as text; a program bug (`ProgramError`, `LimitExceeded`, `Internal`) inside `try` is fatal (exit 1), not escalated; default limits 1M steps and call depth 200; user code may raise only `Rejected`, `CommandFailed`, `Raised`; gate pause (quit/EOF/cancel) exits 75 and resume re-asks; human gates have no timeout; parallel gates take turns on one terminal; T23's Windows rules (`.cmd`/`.bat` via System32 `cmd.exe /d /s /c` with `% ! ^ & | < > "` and CR/LF refused, PATH-only lookup, `NoDefaultCurrentDirectoryInExePath=1`).
35. `Decision` is a plain `type` (so `d.verdict` works), not a `doc`; the decision `.md` files gates write get their own `doc` schema so the write hook can check them (owner, 2026-11-25; supersedes §3.3's doc wording). Task T25.
36. A fatal program bug still writes its journal entry, so `ultron resume` continues after the code is fixed (like Temporal retrying a failed workflow task) (owner, 2026-11-25). Task T12.
37. Each gate question shows a stable id (gate object + loop iteration path), and the journal records it, so resume re-asks in iteration order. On a TTY, lines typed before a question is printed are dropped; piped stdin keeps its buffer (owner, 2026-11-25). Tasks T12, T13, T25.
38. Enum values may be qualified (`Verdict.approve`); a bare enum name that is ambiguous (two enums share it, or a variable shadows it) is an error (owner, 2026-11-25). Task T25.
39. When a user `raise` is mapped to `Raised`, the original kind name is kept in its own field (`raisedAs`), not only in the message (owner, 2026-11-25). Task T25.
40. CLI flags `--max-steps` and `--max-depth` set the interpreter limits (owner, 2026-11-25). Task T16.
41. Lock `owner.json` records the process start time and host, so a reused pid cannot hold a stale lock; the tree kill snapshots all descendants (by parent pid) before `taskkill`, so fewer orphans survive. Job objects stay deferred (owner, 2026-11-25). Task T25.
42. Resume rules (owner, 2026-11-25): source changes are accepted only when resuming a run that failed on a program bug, and only if no recorded effect before the failure changes; a paused run refuses any change. An uncaught failed effect is retried live on resume (checked against the journal); a `new` whose journal line was lost adopts the object only when this run created it (`createdByRun`) and class, classHash, args and ctor match. Task T12.
43. Loop rules (owner, 2026-11-25): when iterations fail, the loop waits for all of them, then raises the lowest-index failure; each `parallel for` has its own cap (default 3); calls on one object take turns; a `UsageLimit` stops new iterations run-wide and the run pauses; a bad `max` is a `ProgramError`. Task T13.
44. CLI rules (owner, 2026-11-25): usage errors and bad flag values exit 2; a missing or unknown program arg or run id exits 1; special characters in `result:` print as JSON unicode escapes; each file keeps its own package; duplicate type, enum, doc or interface names across files are compile errors. Task T16.
45. Build tests run in temporary copies inside the gitignored `.t24-build/`, never in the working tree and never through a junction (owner, 2026-11-25). Task T24.
46. `try` rounds declare `round` and `lastError` in the block scope (`""` in round 1, then `Kind: message` of the previous round's error), as T11 built it; §3.6 passes it to `dev.build(lastError: lastError)`, so no new syntax is needed (dev choice, approved by owner 2026-11-25, 2026-11-25). Task T17.
47. A gate's subject is always a doc ref (the `Gate` contract). The §3.6 wave gate asks about the TaskList doc and raises `Rejected` unless the answer is `approve`. Consequences for the owner to decide: a `changes` (or `reject`/`sendBack`) answer on the wave gate ends the whole run with exit 1 (an uncaught `Rejected`, no revise loop and no escalation), and the gate sees only the TaskList, not the wave's escalations or results superseded by decision 51 (owner, 2026-11-25), 2026-11-25). Task T17.
48. `FakeDriver` fills `{{self}}` in `structured` values with the calling object's `vis://<Class>/<id>`, so a static fixture can return a doc ref of an object made in a loop (random id). Tool-step paths never hold placeholders (dev choice, approved by owner 2026-11-25, 2026-11-25). Task T17.
49. §3.6 repo and test rules (T17 round 2 replaces round 1's agent-chosen test command, which broke L10): `repo` is `text` (a path relative to the project root; `uri` needs a scheme and `--arg` gives text). The check command is the owner-written program's: `exec(cmd: "node --test", cwd: repo, under: "tests", files: t.tests)`. A task (written by the Decomposer, an agent) only narrows it to its own test files: `exec` appends `files` to the command and refuses any that is absolute, starts with `-`, holds whitespace or resolves outside `<cwd>/<under>` (realpath), and `files` needs `under`. `ultron run`/`resume` create one T13 `WriteClaims` for the SessionManager and the run, so each task writes only its own files; in the fixtures each call holds every task's steps marked `when: '"id":"T1"'`, which FakeDriver runs only in the session whose prompts name that task (calls of one key may reach any task). An import resolves relative to the importing file, else relative to the project root (dev choice, approved by owner 2026-11-25, 2026-11-25). Task T17.
50. A trusted test run needs more than exit 0: `exec(..., report: "node-test")` adds `--test-reporter=tap`, and the result's `passed` is true only when the run exits 0, the last TAP summary reports `# tests` and `# pass` above 0 and `# fail 0`, and no test file shows up as a top-level test of its own (what Node reports when a file ends before its tests, e.g. `process.exit(0)` in the code it loads). A missing or zero-test summary is a failure; §3.6 raises `CommandFailed` unless `r.passed`. Write claims survive `ultron resume`: each `new` or call journals the claim keys it took (`claims`), and replay claims them again at the same iteration path before the run goes live; loop ends still release them (dev choice, approved by owner 2026-11-25, 2026-11-25). Task T17.
51. The end-of-wave gate in §3.6 shows the wave's escalations in its subject (the TaskList plus the Escalation docs raised in that wave). Answering `changes` re-runs the escalated tasks of that wave (a fresh `try` for each) instead of exiting 1; `approve` continues; `reject` raises `Rejected` (owner, 2026-11-25; supersedes 47). Task T27.
52. At most 3 `changes` re-runs per wave. A 4th `changes` stops the run as `Rejected` (exit 1); the message names the wave and says the re-run limit of 3 was reached. Resuming that run replays the recorded answers and stops again, so the way forward is a fresh `ultron run` after the fix (wording corrected 2026-11-25 after T27 round 2 verification) (owner, 2026-11-25). Task T27 round 2.
53. The Max-plan check fails closed on SDK options it cannot fully read. Unless `--allow-api-key`, it refuses a request whose options could make the child load settings the check did not read: `extraArgs` carrying a settings-related flag (`settings`, `setting-sources`, `project-config-root`, `managed-settings`), `projectConfigRoot`, a `settings` value that is not a plain object or a string it can resolve, `settingSources` entries other than exactly `user`, `project` or `local`, and a blank `CLAUDE_CONFIG_DIR`. The error names the option. Copying the CLI's parsing rules is not attempted (owner, 2026-11-26, after T21 round 1 found 14 apiKeyHelper bypasses). Task T21 round 2.
54. Decision 27 also covers settings that bill per call: an `env` block in any settings source the check reads that sets `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or a decision 27 variable (non-blank), and managed settings: the SDK `managedSettings` option or `CLAUDE_CODE_MANAGED_SETTINGS_PATH` in the effective env. Managed settings fail closed: set at all is refused unless `--allow-api-key` (owner, 2026-11-26). Task T21 round 2.
55. After T21 round 2 (owner, 2026-11-26), the Max-plan check also: (a) refuses settings-related flags in `executableArgs`, as for `extraArgs`; (b) refuses a settings file it reads that exists but is not UTF-8 JSON (optionally with a UTF-8 BOM), since the CLI also loads UTF-16 files; (c) on POSIX also reads `settings.local.json` under the git root above cwd; (d) refuses these billing variables like decision 27: `CLAUDE_CODE_USE_GATEWAY`, `CLAUDE_CODE_USE_ANTHROPIC_AWS`, `CLAUDE_CODE_USE_MANTLE`, `CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD`, `ANTHROPIC_AWS_API_KEY`, `ANTHROPIC_FOUNDRY_API_KEY`, `ANTHROPIC_FOUNDRY_AUTH_TOKEN`, `ANTHROPIC_IDENTITY_TOKEN`, `ANTHROPIC_IDENTITY_TOKEN_FILE`, `CLAUDE_CODE_HOST_AUTH_ENV_VAR`, `CLAUDE_CODE_HOST_CREDS_FILE`, and the settings `awsAuthRefresh`, `awsCredentialExport`, `gcpAuthRefresh` like `apiKeyHelper`; (e) snapshots the options once, checks the snapshot and hands that same snapshot to `query()`; (f) refuses when a managed settings file or policy exists: `C:/Program Files/ClaudeCode/managed-settings.json` (and the POSIX managed paths), or the `ClaudeCode` policy registry keys under HKLM or HKCU. Each refusal names its source; `--allow-api-key` opts out. Task T21 round 3.

56. The Max-plan check builds the value it checks. (a) `SdkDriver` reads the request's options once and hands `query()` a runtime-built frozen object; its `env`, `settings`, `settingSources`, `cwd`, `extraArgs` and `executableArgs` are new plain data (never the caller's objects, so T19 round 4's "query() gets the very `options.env` object" is replaced by "query() gets an equal frozen copy"). (b) `SdkDriver` always passes an explicit `env` (the caller's, or a copy of `process.env` taken with the snapshot) and an absolute `cwd`, so `query()` can get an `env` or `cwd` key the caller did not pass (T06's "options pass through with the same keys" becomes "the same keys plus pinned `env` and `cwd`"). (c) Accessors and Proxies in those fields are read once and stored as data; a part that throws or has no checkable form is refused as `<field> (unreadable)`. (d) Nothing awaits and no caller code runs between the check and `query()`. (e) Callbacks, handles and non-auth data pass by identity; `spawnClaudeCodeProcess`, `pathToClaudeCodeExecutable` and `executable` choose the program and are not checked. (f) Settings files and the registry are read at check time; a change made after the check is outside the check. (g) `extraArgs`/`executableArgs` keep the deny list of settings flags; they move to an allow list if a tester gets a flag past it (owner, 2026-11-26, after T21 round 3 and ESC-12). Supersedes the identity rule of T19 round 4 and the same-keys rule of T06. Task T21 round 4.
57. The Max-plan check is enforced where the child starts. `SdkDriver` always gives `query()` its own `spawnClaudeCodeProcess` (wrapping the caller's, if any). At that call, before any child exists, it checks what the child will really get: every env name the child would read (own and inherited keys of the env object, read as the child reads them) and the settings under the child's `CLAUDE_CONFIG_DIR`, by the rules of decisions 24, 27 and 53-55; it then starts the child with a null-prototype env holding exactly the checked names. A failure refuses the session with a PlanAuthError and no child starts. So caller code that the SDK runs inside `query()` (option getters, `sessionStore.load()`) cannot give the child billing auth. The earlier check stays as the fast first refusal. `--allow-api-key` switches both off (owner, 2026-11-26, after T21 round 4 failed on an `Object.prototype` key and on live `CLAUDE_CONFIG_DIR`/home reads during a sessionStore resume). Task T21 round 5.
58. `extraArgs` and `executableArgs` move from the deny list to an allow list (decision 56 g is used: `--env-file` and `--require` in `executableArgs` gave a JS program the billing key). Unless `--allow-api-key`, a flag that is not on the runtime's list of known-safe flags is refused, naming the option and the flag. The list lives in one exported constant with a reason per flag (owner, 2026-11-26). Task T21 round 5.
59. The child's env is an allow list, not a deny list (owner, 2026-11-26, after T21 round 5 failed on `BUN_OPTIONS`, `.claude.json` and `hostSpawn`). Unless `--allow-api-key`: (a) the child is started with only env names on the runtime's known-safe list, one exported constant `SAFE_ENV_NAMES` with a reason per name (a name goes on it only if it cannot make the CLI or its runtime load auth, settings or code); the names the SDK itself adds are listed there too. (b) A name inherited from `process.env` that is not on the list is left out of the child's env. A name the caller wrote in `options.env` that is not on the list is refused, naming it, so a dropped name is never silent for the caller who asked for it. (c) Names on the billing lists of decisions 24, 27, 54 and 55 still refuse the session when set, wherever they come from. (d) The check at the spawn (decision 57) applies (a)-(c) to the env the child really gets, own and inherited keys. (e) The check also reads `.claude.json` wherever the CLI reads it (the child's config dir, the home fallback, the SDK's resume copy) and refuses a non-blank `primaryApiKey`; a file it cannot parse is refused (as decision 55 b). (f) The SDK option `hostSpawn` is refused: it runs after the check and can change what the child gets. (g) `CLAUDE_CODE_OAUTH_TOKEN` is on the list: it is the plan login, not per-call billing (T19). (h) A billing name set to blank in `options.env` counts as unset (decision 24): the session goes ahead and the name is left out of the child's env. (i) The legacy `.config.json` is read like `.claude.json`, and any non-empty `primaryApiKey`, even whitespace only, is refused, since the CLI takes it as a key; only a missing key or an empty string goes ahead. (g)-(i): owner, 2026-11-26, after the round 6 tester's questions. Task T21 round 6.
60. Settings `env` blocks follow the same allow list as `options.env` (owner, 2026-11-26, after T21 round 6 failed on `ANTHROPIC_CUSTOM_HEADERS` in a settings block carrying the caller's key). Unless `--allow-api-key`: (a) an `env` block in any settings source the check reads (the `settings` option as object, JSON text or file path; user, project and local settings files; the settings under the child's config dir at the spawn, including the SDK's resume copy) may set only names on `SAFE_ENV_NAMES`; any other name set to a non-blank value is refused, naming the source and the name, never the value. (b) A blank value counts as unset (decision 59 h). (c) Billing names keep their own refusal text (decisions 24, 27, 54, 55). (d) So `ANTHROPIC_BASE_URL` in a settings block is refused: it would send the plan login to another server. (e) Proxy and certificate names stay off `SAFE_ENV_NAMES`; a machine that needs them uses `--allow-api-key` until the owner revisits this. (f) The doubtful names `PATH`, `SYSTEMROOT`, `WINDIR`, `TEMP`, `TMP`, `TMPDIR` stay on the list (measured safe by the round 6 tester). Task T21 round 7.
61. After T21 round 7 (owner, 2026-11-26; the extra tester got a key into the started child through a plugin). Unless `--allow-api-key`: (a) Plugins are refused: the SDK options `plugins` and `pluginDelivery` when set at all, a plugin flag in the child's real argv at the spawn (`--plugin-dir` and the like, so a value planted late is caught), and `enabledPlugins` or a plugin marketplace key in any settings source the check reads, including the child's config dir at the spawn. A plugin's hooks module runs inside the started child and can set its env there, behind every check. V0 wires no plugins. Each refusal names the option or the source and key. (b) One rule for blank: only a missing name or an empty string counts as unset. A whitespace-only value counts as set, everywhere: `process.env`, `options.env`, settings `env` blocks and config files. This replaces "blank" in decisions 24, 54, 59 (h) and 60 (b), where spaces counted as unset; the CLI applies such a value as text. (c) `CLAUDE_CODE_OAUTH_TOKEN` stays on `SAFE_ENV_NAMES` (59 g) only by shape: the value must look like a plan OAuth token (the prefix the CLI uses for them, confirmed in the CLI source); an API-key shape or any other non-empty value is refused, naming the name, never the value. (d) The `env` block of `.claude.json` and `.config.json` is judged like a settings block (proposed as 60 g in round 7, kept on the first tester's word). (e) Skills folders: when the user settings source is on, a folder under the child's config dir `skills/` that carries a hooks module (plugin shape: `hooks/hooks.json` naming modules) is refused, naming its path; the CLI loads it with no plugin setting. A plain skill (a `SKILL.md` and its files) still works (owner, 2026-11-26, after the round 8 tester measured it). Task T21 round 8.
62. [Withdrawn by decision 63; never built.] Command-running settings keys are refused (owner, 2026-11-27, after the round 8 tester measured a `SessionStart` hook command rewriting the user `settings.json` with the caller's key, which the CLI's second model call then sent; decision 56 (f) leaves a settings change after the check outside the check, but this one is made by code the caller put in the settings). Unless `--allow-api-key`: (a) a `hooks` key in any settings source the check reads (the `settings` option as object, JSON text or file path; user, project and local settings files; the settings under the child's config dir at the spawn, including the SDK's resume copy) is refused, naming the source and the key; an empty `hooks` object counts as unset. (b) The SDK `hooks` option (callbacks the runtime passes by identity, decision 56 e) is not a settings key and stays allowed: ultron's own sessions use it. (c) Sibling keys that also start a command or program from settings (`statusLine`, `fileSuggestion`, `otelHeadersHelper`, MCP server definitions in settings and in `.mcp.json`, and any other the developer finds in the CLI) are measured in round 9: a key that can rewrite a settings file the CLI re-reads, or set the CLI's own env, within the same run is refused the same way and listed in `plan.md` for the owner; a key that cannot is left allowed and the measurement is recorded. (d) The SDK option `mcpServers`: an entry that starts a program or connects out (stdio `command`, `http`, `sse`) is refused, naming the server and its type, never its command line or headers; an in-process `sdk` server instance, such as the runtime's own `mcp__ultron__run` server, passes by identity (decision 56 e). A stdio server is a program the CLI starts, and the round 9 tester measured one rewriting a settings file with the caller's key. The MCP keys measured in (c) follow the same line: server definitions in `.mcp.json` (project source on) and in `.claude.json` (the `projects[cwd]` entry with the local source on; the top-level entry with the user source on) are refused at the spawn, and the same files with their source off stay allowed (owner, 2026-11-27). Task T21 round 9.
63. Threat model of the Max-plan check (owner, 2026-11-27, after T21 round 9 showed that refusing started MCP servers would make almost every MCP unusable). The check stops the owner from billing per call by accident. It does not defend against a hostile program author: the owner writes every program and can always pass `--allow-api-key`. Code the owner puts into a session on purpose runs as the owner and is outside the check: (a) `hooks` in settings and the sibling command keys (`statusLine`, `fileSuggestion`, `otelHeadersHelper`, `proxyAuthHelper`, `processWrapper`, ...); (b) plugins, plugin flags, `enabledPlugins` and marketplace keys, and skills folders of any shape; (c) MCP servers of any type, in settings, `.mcp.json`, `.claude.json` or the SDK option `mcpServers`. This withdraws decision 62 (never built) and the refusals of decision 61 (a), (e) and proposed (f) (plugin options and flags, plugin settings keys, plugin-shaped skills folders, the project skills folder at the spawn), and narrows decision 56 (e) accordingly. Kept as built: decisions 24, 27, 53-55, 56 (a-d, f), 57, 58 (flag allow list), 59 (env allow list, `.claude.json` and `.config.json` `primaryApiKey`, `hostSpawn`), 60 (settings `env` blocks), and 61 (b) whitespace counts as set, (c) OAuth token by shape, (d) the `env` block of `.claude.json`/`.config.json`. The testers' probes of the withdrawn paths stay as `[outside 63]` facts that pass either way and print what got through. A tester attacks accident paths only: a billing route the owner can reach without writing code for it. Task T21 round 9.

### 10.2 Design choices made in this spec (approve or change)
- All call args are named; overloads are chosen by name set, then by Ajv validation.
- `doc` types are files with typed frontmatter; a method returning a doc returns a `ref` that the runtime validates.
- The SDLC datatypes live in `std/sdlc.vis` as library code, not built-ins.
- Agents run commands through `commands:` and an in-process MCP tool, so the SDLC sample needs no Bash.
- A run journal gives `ultron resume` after stalls, usage limits and human-gate waits.
- `settingSources: []`: user and project Claude Code settings never leak into object sessions.
- npm, Biome, no ANSI output, no git in the runtime.

### 10.3 Open questions for owner
Questions 1–8 were answered on 2026-11-24 (decisions 14–21). None are open.
