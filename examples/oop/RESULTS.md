# OOP concepts 1-11 on ultron V0: live results

Date: 2026-11-27. Branch `v0/oop-samples` from `v0/wave11-trial` (`a663bf2`, with T30 and T31). Every agent uses
`model: "haiku"` and runs on the Claude plan login (no `--allow-api-key`). Concepts follow
algomaster.io "15 must-know OOP concepts", items 1-11; items 12-15 (relationships) are in the backlog and are out of
scope. Each file's header gives the concept, the expected outcome, the exact command and the mechanical check.

Runs: **17 in total** (15 live, plus 2 that are refused before any session starts). The cost column is the SDK's
`total_cost_usd` summed over the run's sessions, as recorded in `object.json` (`sessionCostUsd`). It is an estimate
only; the Max plan is not billed per call.

## Matrix

| # | Concept | File | `check` | Live run id | Exit | Mechanical check and verdict | Cost (USD est.) | Class | Notes |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Class | `01-class.ult` | ok (0) | r-20261127-072053-0e1a58 | 0 | `{"wrong":"failed","right":"success","user":"Asha"}`: wrong == failed, right == success, user == Asha. **PASS** | 0.0038 | - | 3 calls in one session |
| 2 | Object | `02-object.ult` | ok (0) | r-20261127-072121-81f26f | 0 | `{"name":"Ravi","email":"ravi@example.com"}`; `.agents/User/asha` and `.agents/User/ravi` have the same layout, different `args.name` and different `sessionId`. **PASS** | 0.0032 | - | |
| 3 | Constructor | `03-constructor.ult` | ok (0) | r-20261127-072139-7b8e24 | 0 | `{"owner":"Meera","currency":"INR"}`; `object.json` `ctor.index` 0 (chosen by arg shape); `public/ledger.md` is `# Ledger` (state template). **PASS** | 0.0029 | - | |
| 3b | Constructor validation | same, `--arg currency=YEN` | - | r-20261127-072152-b91e82 | 1 | `ContractViolation: No constructor of Account accepts the args ["owner","currency"].` No object folder, no session. **PASS** (refused as designed) | 0 | - | The message does not say why (the Ajv enum error is dropped) |
| 4 | Enum | `04-enum.ult` | ok (0) | r-20261127-072204-686b1b | 0 | `{"change":{"from":"pending","to":"shipped"},"message":"on its way"}`. **PASS** | 0.0018 | - | Exhaustive `match` over the enum result |
| 4b | Enum, outside value | same, `--arg status=shiped` | - | r-20261127-072214-1293b2 | 1 | `ProgramError: Bad program args for EnumDemo: /status must be equal to one of the allowed values.` No session. **PASS** (refused) | 0 | - | |
| 4r | Enum, refused | `04-enum-refused.ult` | exit 2: `unknown-name` (typo `shiped`), `match-not-exhaustive` | - | - | **PASS** | 0 | - | |
| 5 | Access modifiers | `05-access-modifiers.ult` | ok (0) | r-20261127-072219-86ae5a | 0 | `{"publicReadable":false,"publicEmail":"","privateReadable":false}`. **FAIL** | 0.0097 | b, and bug 2 | Profile only had `Write`: all 3 writes failed with the CLI's "File has not been read yet" (state files pre-exist, empty). Auditor turned the relative path into a wrong absolute one (`C:\git\Profile\...`), so both reads were denied as outside |
| 5 | (retry) | same, Read+Write, absolute paths | ok (0) | r-20261127-072640-249a8d | 0 | `{"publicReadable":true,"publicEmail":"asha@example.com","privateReadable":false}`; run.log `deny Auditor.peek Read: private/ is owner-only`. **PASS** | 0.0079 | - | |
| 5r | Access, refused | `05-access-modifiers-refused.ult` | exit 2: `access-denied` | - | - | **PASS** | 0 | - | |
| 6 | Interface | `06-interface.ult` | ok (0) | r-20261127-072710-d0d58a | 0 | `{"first":{"backend":"local","saved":true},"second":{"backend":"cloud","saved":true}}`; `private/backup.json` = `{"content": "hello"}` (`ensures valid(stored)`). **PASS** | 0.0063 | - | Changed to JSON state before running, because of bug 1 |
| 6r | Interface, refused | `06-interface-refused.ult` | exit 2: `missing-interface-method`, `bind-not-implemented` (+ `missing-implementation`) | - | - | **PASS** | 0 | - | Known duplicate line from checker and compiler |
| 7 | Abstract class | `07-abstract-class.ult` | ok (0) | r-20261127-072724-5e20c0 | 0 | `draft.section == "summary"` (inherited shared method), `formatted.format == "pdf"` (child). **PASS** | 0.0114 | - | Model tried `Bash` (refused by the CLI, not logged) and `ToolSearch` (hook deny, logged): bug 3 |
| 7r | Abstract, refused | `07-abstract-class-refused.ult` | exit 2: `abstract-new`, `missing-abstract-method` (+ `missing-implementation`) | - | - | **PASS** | 0 | - | |
| 8 | Encapsulation | `08-encapsulation.ult` | ok (0) | r-20261127-072828-93c0c3 | 0 | `{"afterDeposit":{"ok":true,"balance":150},"afterWithdraw":{"ok":false,"balance":150}}`; `private/balance.json` = `{"balance": 150}`. **PASS** | 0.0136 | - | |
| 8r | Encapsulation, refused | `08-encapsulation-refused.ult` | exit 2: `access-denied` | - | - | **PASS** | 0 | - | |
| 9 | Abstraction | `09-abstraction.ult` | ok (0) | r-20261127-072904-674cfd | 0 | `{"state":"playing","title":"Intro"}` (only the two keys); `private/steps.json` has 3 steps. **PASS** | 0.0045 | - | Changed to JSON state before running, because of bug 1 |
| 10 | Inheritance | `10-inheritance.ult` | ok (0) | r-20261127-072917-4f763b | 1 | `ContractViolation: SmsNotification.send output still breaks its contract after 2 repairs: no structured output was returned`. **FAIL** | 0.0046 | b | The parent prompt said "You never call tools"; haiku refused the StructuredOutput tool 3 times, citing that line |
| 10 | (retry) | same, that line removed | ok (0) | r-20261127-073031-a13555 | 0 | `email.channel == "email"`, `sms.channel == "sms"`, `signature.sender == "ultron-notify"` (inherited `sign`). **PASS** | 0.0047 | - | |
| 10r | Inheritance, refused | `10-inheritance-refused.ult` | exit 2: `tools-widened`, `signature-mismatch` | - | - | **PASS** | 0 | - | |
| 11 | Polymorphism | `11-polymorphism.ult` | ok (0) | r-20261127-073050-c55052 | 0 | `{"first":"email","second":"sms","third":"push"}`. **PASS** | 0.0036 | - | Third object made by `new Notifier()` with `bind Notifier to PushNotification` |
| 11b | Polymorphism, swap | same, `--bind Notifier=SmsNotification` | - | r-20261127-073108-08f1ca | 0 | `{"first":"email","second":"sms","third":"sms"}`, no source change. **PASS** | 0.0016 | - | |
| 11r | Polymorphism, refused | `11-polymorphism-refused.ult` | exit 2: `bind-not-implemented` | - | - | **PASS** | 0 | - | |
| - | Bug 1 repro | (not committed, see below) | ok (0) | r-20261127-073131-9e3eed | 0 | `result: false`, `log.md` 0 bytes, `ensures exists(log)` passed | 0.0019 | a | |

Final verdict: all 11 concepts PASS live. 2 first runs failed, both from sample mistakes (class b), and passed after
the sample was fixed. No class c (unsupported) was needed for items 1-11, with two limits: access modifiers apply to
state files, not to methods (V0 has no private methods), and "BackupService depends on FileStorage" is a program
`fn` with an interface-typed parameter, because V0 has no agent-to-agent relationships.

## Every `deny` line in run.log

| Run | Line | Expected? |
|---|---|---|
| r-20261127-072219-86ae5a | `deny Auditor.peek Read: outside the instance dir and the workspace` (2 times) | Correct deny, but not the planned one: the model invented the wrong absolute path `C:\git\Profile\p1\...` |
| r-20261127-072640-249a8d | `deny Auditor.peek Read: private/ is owner-only` | Yes: this is the access-modifier demo |
| r-20261127-072724-5e20c0 | `deny PdfReport.draft ToolSearch: ToolSearch is not in this class's tools: allowlist` | Safe but not wanted: see bug 3 |

## ultron bugs found (class a; src not changed)

**Bug 1: `ensures exists(x)` on a `markdown` or `text` state is always true.** `new` writes an empty template file
for every markdown/text state (`template()` in `src/runtime/objects.ts` returns `""`), and `checkEnsures` in
`src/session/contracts.ts` only tests `existsSync`. So the post-condition never fails, whatever the agent did.
`examples/reviewers.ult` (`ensures exists(findings)`) has this problem. Reproduction (`.ultron/repro/ensures.ult`):

```text
agent Scribe {
  model: "haiku"
  tools: []
  private state log: markdown at "log.md"
  note() -> bool
    ensures exists(log)
    """You have no tools and cannot write files. Answer false."""
}
program Repro() {
  let s = new Scribe() as "s1"
  return s.note()
}
```

`node dist/cli/bin.js run .ultron/repro/ensures.ult` gives exit 0 and `result: false`, and `.agents/Scribe/s1/private/log.md`
is 0 bytes. Expected: a ContractViolation (`private/log.md does not exist; write it`). Workaround used in 06 and 09: a
typed JSON state (`type X {...}`), which starts absent, with `ensures valid(x)`.

**Bug 2: a class with `tools: ["Write"]` (and no `Read`) cannot write its own markdown state.** The file already
exists (empty, bug 1's template), and the CLI's Write tool refuses an existing file that was not read in this session:
`<tool_use_error>File has not been read yet. Read it first before writing to it.</tool_use_error>`. The constructor
still returned (constructors have no output contract), so the object was left with empty state. Reproduction: run 1 of
05, i.e. `agent P { model: "haiku" tools: ["Write"] public state email: markdown at "email.md" constructor(email: text) """Write {{email}} to public/email.md. Reply OK.""" }` with
`program X() { let p = new P(email: "a@b.c") return 1 }`; `public/email.md` stays empty. These are tool errors, not hook
denials, so run.log shows nothing.

**Bug 3: `ToolSearch` is not in `KNOWN_TOOLS` (`src/session/options.ts`), so it is never in `disallowedTools`.** The
CLI offers it to every session; the catch-all hook then denies it (safe), but the model wastes turns on it (07:
`deny PdfReport.draft ToolSearch: ...`). Same family as T31's StructuredOutput. Related: a `Bash` call refused by
`disallowedTools` (07 transcript: `No such tool available: Bash`) never reaches the hooks, so run.log has no line for
it. Reproduction: `07-abstract-class.ult` (the model is not deterministic, so it may not try again).

**Bug 4 (isolation): every agent session gets the owner's personal context.** All 14 session transcripts hold a
system reminder with the owner's auto-memory (`~/.claude/projects/C--git-ultron/memory/MEMORY.md`), the owner's email
address (`# userEmail`) and `# gitStatus`, although `settingSources: []` is set. The CLAUDE.md files were not loaded.
This breaks "a session's policy is set before it starts; prompt text is the class's" and leaks personal data into
every agent. Reproduction: any live run, e.g. `node dist/cli/bin.js run examples/oop/04-enum.ult --arg status=pending`,
then grep the session's transcript `~/.claude/projects/<cwd-of-.agents-OrderDesk-<id>>/<sessionId>.jsonl` for
`auto-memory` and `userEmail`. (It is likely the CLI's auto-memory and user-context injection; options or env that
turn these off are not set by `buildOptions`.)

**Bug 5 (spec gap): transcripts are not written to `.ultron/runs/<run>/transcripts/`.** Spec section 4
(Encapsulation row) says they are; no code writes that folder. Transcripts stay in the SDK default
`~/.claude/projects/<encoded cwd>/`. The path guard still keeps agents out (that folder is outside every grant), but
the run folder cannot be used to audit a run.

Smaller notes (not bugs): `body` is a reserved word (doc bodies) and cannot name a `type` field, and the parse error
lists 27 token kinds without saying why; the refused constructor in 3b drops the Ajv reason
(`errors: []` in the journal); the known checker and compiler duplicate (`missing-implementation` next to
`missing-interface-method` or `missing-abstract-method`) shows in 06r and 07r.

## Sample lessons (class b)

- A prompt that says "never call tools" can make the model refuse StructuredOutput, which is how every method answers.
- Give an agent absolute paths for another object's files. The language has no string concatenation, so they come in
  as `--arg`.
- Use typed JSON state, not markdown, when an `ensures` must prove that a write happened (bug 1).
