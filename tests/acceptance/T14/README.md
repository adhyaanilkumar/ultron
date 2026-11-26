# T14 acceptance tests: gates

Written by the independent tester before any implementation exists. Developers never edit files in this
folder. Spec refs: 3.3, 3.5 (`reviewers.ult`), 3.6 (`sdlc.ult`), 4 (Gates, Native methods, Errors rows),
5.1, 5.5 (exit 75), 5.6, 6.2 (Gates row), decisions 8 and 16.

## API contract (implement to this)

### `std/core.ult` (repo root, spec 5.6)

Must parse with zero diagnostics, compile on its own with zero errors (no `program`), pass lint-chars, and
replace the T05/T09 test stub: `core.ult` + `examples/reviewers.ult` concatenated compiles with zero errors.
Required declarations (the compiled schemas are checked, not the text):

```vis
enum Verdict { approve, changes, reject, sendBack }          // this order
enum ErrorKind { ... }      // every value of T15's ERROR_KINDS; WriteConflict (spec 4.1) allowed too
doc Doc { }                 // so ref<Doc> resolves
type Decision {             // a `type`, not a `doc`: a gate returns the value, so `d.verdict` works
  verdict: Verdict
  to?: text                 // set for sendBack
  comment: text
}
doc Escalation { ... }      // frontmatter T15's writeEscalationDoc writes must validate (id, class,
                            // object, method, kind: ErrorKind, rounds[{round, did, error}], lastErrors,
                            // links), with or without `issue` (setEscalationIssue)
interface Gate {
  approve(subject: ref<Doc>, ask?: text) -> Decision          // ask is optional (sdlc.ult omits it)
}
agent HumanGate implements Gate {   // no prompted constructor: a gate never starts an SDK session
  constructor(name?: text)          // `new Gate(name: "owner")` in sdlc.ult
  native approve(subject: ref<Doc>, ask?: text) -> Decision
}
agent AutoGate implements Gate {
  constructor(name?: text, verdict?: Verdict)                  // verdict = fixed answer
  native approve(subject: ref<Doc>, ask?: text) -> Decision
}
```

### `src/std/natives.ts` (spec 5.6)

```ts
import type { ClassIR } from "../compiler/index.js";
import type { NativeRegistry } from "../runtime/natives.js";

export const EXIT_PAUSED = 75;
export class GatePaused extends Error {   // name "GatePaused"
  readonly exitCode: 75;
  readonly subject: string;               // the subject ref as passed
  readonly ask?: string;                  // the question as passed
}
export interface GateOptions {
  root: string;                                    // project root; refs resolve to <root>/.agents/...
  classes: Record<string, ClassIR>;                // to map a ref to its state field
  schemas: { docs: Record<string, JsonSchema>; types: Record<string, JsonSchema> };  // T04 validate mode
  input?: NodeJS.ReadableStream;                   // HumanGate stdin; default process.stdin
  output?: NodeJS.WritableStream;                  // HumanGate prompt; default process.stdout
  signal?: AbortSignal;                            // abort while waiting -> GatePaused
}
/** Registers HumanGate.approve and AutoGate.approve. Reads nothing at registration time. */
export function registerGates(registry: NativeRegistry, options: GateOptions): void;
```

Tests call gates as the interpreter will: `registry.invoke(classIr, objectRef, "approve", args)` on
objects made by T09's `newObject` from the compiled `core.ult` (a runner that throws if called).

### HumanGate behaviour

1. Prints the subject (the ref, or its resolved path: the tests look for `public/spec.md`), the `ask` text
   if given, and the four verdict words. Never prints ESC, bidi, invisible or control characters, even if
   `ask` or the subject contains them.
2. Reads lines (LF or CRLF). Verdict line: trimmed, case-insensitive `approve | changes | reject | sendBack`.
   `quit` or `q` pauses. Anything else, including a line holding any invisible, bidi or control character,
   is not a verdict: ask again and read the next line.
3. `sendBack`: the next non-empty line is `to`. Then one line is the comment (EOF there: comment `""`).
4. Returns `{verdict, comment}`, plus `to` only for sendBack. The comment keeps its text (200,000 chars
   intact) but loses every character lint-chars forbids (tab is fine).
5. Writes exactly one new `.md` file under the gate object's dir per decision: YAML frontmatter equal to the
   returned Decision, body naming the subject; the whole file passes lint-chars. No file on a pause.
6. EOF before a verdict, `quit`, or `signal` abort (also an already-aborted signal, which reads nothing)
   rejects with `GatePaused` (exitCode 75). Never a decision, never a default approve.
7. No timeout of its own: an open, silent stdin keeps the call pending.
8. Takes only the lines it needs: two calls in a row on one stream each get their own answer, and after a
   call the stream is not left flowing (`readableFlowing !== true`), so the CLI can exit.
9. Resume: calling `approve` again with the same args (new process, fresh stdin; or the same stream later)
   prints the same question again and returns the new answer.

### AutoGate behaviour

- Configured `verdict` (from `object.json` `args`): always returned, subject not checked. A stored verdict
  that is not a Verdict is never returned (throw, or fall back to checking).
- Otherwise: `ult://<Class>/<id>/<access>/<path>` -> `<root>/.agents/<Class>/<id>/<access>/<path>`, matched to
  the class's state field with that access and path. Doc type: frontmatter checked against
  `schemas.docs[type]`; struct type: JSON against `schemas.types[type]`; plain markdown/text: exists is enough.
  Valid -> `approve`. Invalid -> `changes` with the Ajv errors in `comment` (naming the field).
- Never `approve` what it cannot check: missing file, unknown class or object, a file that is no state
  field, unparsable frontmatter (YAML aliases refused, as T08), the empty template `new` writes.
- Never reads stdin, prints, or starts a session.

## Files

| File | Covers |
|---|---|
| `core.test.ts` | `std/core.ult`: parse, compile, schemas, Escalation vs T15, gate classes |
| `human-gate.test.ts` | stdin protocol, Decision doc, exit 75 pause, resume re-asks |
| `auto-gate.test.ts` | validate-as-type, configured verdict, registration |
| `adversarial.test.ts` | garbage/EOF, long comment, invisible/control chars, bad Decisions, no answer |
| `helpers-proof.test.ts` | proves the helpers on hand-built fixtures (passes before T14 exists) |
