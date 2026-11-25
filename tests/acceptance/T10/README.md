# T10 acceptance tests: Session manager

Written by the independent tester (round 0, red first) from `sdlc/v0/tasks.md` T10 and `sdlc/v0/spec.md`
§4 (Object, Tools, Bash, Contract rows, Errors), §4.2, §5.3, §5.4, §6.1, §6.2 (Sessions, Contracts, Max plan
rows). Developers never edit this folder.

## Expected API (implement to this contract)

Exported from `src/session/index.ts` (the code may live in e.g. `src/session/manager.ts`). The tests load the
module by file URL, so they compile before the code exists.

```ts
import type { ClassIR, JsonSchema } from "../compiler/index.js";
import type { Facts } from "../facts.js";
import type { JournalEntry } from "../guard/index.js";
import type { ErrorKind } from "../escalation/index.js";

export class SessionManager implements SessionRunner {      // SessionRunner / SessionCall / SessionResult: T06 types, unchanged
  constructor(opts: SessionManagerOptions);
  call(c: SessionCall): Promise<SessionResult>;
  readonly costUsd: number;   // sum of costUsd of EVERY driver result this manager saw (repairs and stall resumes too)
  costInr(): number;          // costUsd * facts.inr.usd_rate (estimate)
}

export interface SessionManagerOptions {
  driver: AgentDriver;                          // FakeDriver in tests
  classes: Record<string, ClassIR>;             // compiled classes by name (T05)
  schemas: { docs: Record<string, JsonSchema>; types: Record<string, JsonSchema> }; // T04 SchemaSet (compileSchemas)
  projectRoot: string;                          // holds .agents/ and .ultron/
  workspaceRoot: string;                        // the program's target directory
  facts?: Facts;                                // default: loadFacts() (reference/facts.yaml)
  log?: (line: string) => void;                 // run log; heartbeat lines contain the word "heartbeat"
  journal?: (e: JournalEntry) => void;          // passed to the path guard and doc validator
  runCommand?: (req: { name: string; command: string; cwd: string }) =>
    Promise<{ exitCode: number; log: string; durationMs: number }>;   // §5.4 runner behind mcp__ultron__run
  rebind?: boolean;                             // --rebind
}

export function classHash(ir: ClassIR): string;  // deterministic; equal for structurally equal IRs;
                                                 // changes when prompt, tools, methods, ... change

// Failures reject with an Error that has `kind: ErrorKind` (spec §4 Errors), e.g. a `SessionError` class.
// Exceptions: the Max-plan refusal rejects with T06's PlanAuthError; a classHash refusal rejects with an
// Error whose message names `--rebind` (kind not fixed by the tests).
```

### Behaviour the tests pin down
- **Request**: `key` = `<Class>.<method>` (`init` for constructors); `prompt` = the method (or constructor) prompt
  with `{{param}}` replaced by the arg value.
- **Options** (§5.3): `cwd` = `objectDir`; `systemPrompt` = `{type: "preset", preset: "claude_code", append}`
  where `append` holds the class prompt chain (parent first) and the facts (at least `facts.date`);
  `settingSources: []`; `permissionMode: "dontAsk"`; `model` = `facts.models[alias]`; `maxTurns` = class
  `maxTurns`; `maxBudgetUsd` = class `budget`; `disallowedTools` = known tools not in `tools:` (always `Bash`);
  `allowedTools` = the class tools (never `Bash`) plus `mcp__ultron__run` when the class has `commands:`
  (under `dontAsk` the SDK denies every tool that is not pre-approved, SDK 0.3.331 `PermissionMode`);
  `outputFormat: {type: "json_schema", schema}` for methods; `hooks.PreToolUse` with a no-matcher allowlist +
  path guard hook (T07/T20/T22) and the doc validator (T08), all `onFailure: "block"`;
  `hooks.PostToolUse` (T20 search filter); `mcpServers.ultron` = in-process SDK server (`type: "sdk"`) with a
  `run` tool taking `{name}` that runs only declared `commands:` through `runCommand`.
- **State files** for the doc validator: `<objectDir>/<access>/<path>`; a field whose type is in
  `schemas.docs` is `kind: "doc"`, in `schemas.types` (struct) `kind: "json"`; `markdown`/`text` are not validated.
- **resume**: `options.resume = c.sessionId` when given. Before resuming, `<objectDir>/object.json` must have
  `classHash === classHash(ir)`; on mismatch or a missing file the call is refused with zero driver requests
  unless `rebind`, which starts a new session (no `resume`) on the same dir.
- **Contracts**: args Ajv-checked against `method.input` before any driver request (`ContractViolation`).
  Output: `structured` Ajv-checked against `method.output`; a missing/invalid output or a failed `ensures`
  (`exists(x)`: state file exists; `valid(x)`: it exists and validates) resumes the same session with a repair
  prompt holding the errors, at most 2 repairs (3 requests), then `ContractViolation`.
- **Errors**: `error_max_turns` -> `MaxTurns`, `error_max_budget_usd` -> `Budget`, `error_during_execution`
  -> `ApiError`, `error_max_structured_output_retries` -> `ContractViolation`; more than 5 hook denials in one
  call -> `GuardViolation`; a result without a session id -> an ErrorKind (not a success).
- **Max plan**: `assertPlanAuth` before every driver request (FakeDriver itself never checks).
- **Heartbeat**: a `log` line containing "heartbeat" every 30 s while a call runs, none after it ends.
- **Stall watchdog**: no driver event for 10 min -> abort (`options.abortController`) and resume the same session
  once with a prompt containing "resumed after a stall"; a second stall -> `Stalled`. Must also work when
  the driver ignores the abort.

Files: `helpers.ts` (loader, sample program, worlds, scripted driver), `helpers-proof.test.ts` (proves the
helpers against the real T05/T07/T08 code; passes before T10 exists), `options.test.ts`, `contracts.test.ts`,
`watchdog.test.ts`.
