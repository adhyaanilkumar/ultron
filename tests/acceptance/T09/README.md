# T09 acceptance tests: objects, constructors, overloads

Written by the independent tester before any implementation exists. Developers never edit files in
this folder. Spec refs: 3.3, 3.5 (`reviewers.vis`), 4 (Object, Constructor, Abstract agent,
Polymorphism: constructors, Native methods rows), 5.1-5.3, 6.2 (Objects / constructors row).

## API contract (implement to this)

Module `src/runtime/objects.ts` (spec 5.1 `runtime/objects`):

```ts
import type { ClassIR } from "../compiler/index.js";
import type { SessionRunner } from "../session/index.js";

export interface ObjectRef {
  class: string;            // ClassIR.name
  id: string;
  dir: string;              // absolute: <root>/.agents/<Class>/<id>
  sessionId: string | null; // null until a prompted constructor (or later a method call) ran
}

export interface NewObjectOptions {
  root: string;             // project root; objects live in <root>/.agents/<Class>/<id>/
  classIr: ClassIR;         // the compiled class (from .ultron/build/<Class>.json)
  args: Record<string, unknown>;  // named args, as written in `new C(a: ..)`
  factory?: string;         // `new C.factory(..)` names a constructor directly
  id?: string;              // `new C(..) as "id"`; generated when absent
  runner: SessionRunner;    // T06 interface; T10 implements it. Tests pass a fake.
  allowApiKey?: boolean;    // passed through to SessionCall.allowApiKey
}

export function newObject(o: NewObjectOptions): Promise<ObjectRef>;

/** Pure overload choice (spec 4). Throws ObjectError. index = position in classIr.constructors. */
export function chooseConstructor(
  classIr: ClassIR, args: Record<string, unknown>, factory?: string,
): { index: number; name?: string };

/** Stable hex digest of a ClassIR: same IR -> same hash; any change -> different hash. */
export function classHash(classIr: ClassIR): string;

export class ObjectError extends Error { code: ObjectErrorCode }
type ObjectErrorCode =
  | "abstract"               // class is abstract / not instantiable / has an abstract method
  | "bad-class"              // class name unusable as a dir name (not an ASCII ID, Windows device name)
  | "bad-id"                 // id not a safe single path segment
  | "exists"                 // an object with this id (compared ignoring case) already exists
  | "unknown-factory"        // `new C.f(..)` and C has no constructor named f
  | "bad-args"               // named factory given args that fail its name set or Ajv schema
  | "no-constructor-match"   // shape choice: zero candidates
  | "ambiguous-constructor"  // shape choice: more than one candidate
  | "bad-state-path"         // a state path in the IR escapes its access dir or is unsafe
  | "constructor-failed";    // the runner returned a non-success subtype or threw
```

Module `src/runtime/natives.ts` (spec 4 "Native methods" row):

```ts
export type NativeImpl = (self: ObjectRef, args: Record<string, unknown>) => unknown | Promise<unknown>;
export class NativeRegistry {
  register(className: string, method: string, impl: NativeImpl): void; // duplicate -> ObjectError "duplicate-native"
  get(className: string, method: string): NativeImpl | undefined;
  /** Looks up ir.methods[method]; finds the impl under its `definedIn` class; Ajv-checks args
   *  against method.input ("bad-args", impl not called) and the result against method.output
   *  ("contract-violation"). Non-native method -> "not-native"; no impl -> "missing-native". */
  invoke(classIr: ClassIR, self: ObjectRef, method: string, args: Record<string, unknown>): Promise<unknown>;
}
```
`ObjectError` codes used by the registry: `duplicate-native`, `not-native`, `missing-native`,
`bad-args`, `contract-violation`. The registry may import `ObjectError` from `objects.ts`.

## Behaviour the tests pin

- Overload choice (spec 4): candidates = constructors whose required params are a subset of the
  given names and the given names a subset of all params; then Ajv-validate args against each
  candidate's `input`. Exactly one wins. Named factories take part in shape choice too
  (`new Reviewer(rulesFile: ..)` picks `fromFile`, spec 3.5). `factory` skips the choice: the args
  must fit that constructor ("bad-args" otherwise).
- `new` creates `<root>/.agents/<Class>/<id>/{public,protected,private}/` and `object.json`:
  `{ class, id, package, classChain, ctor: { index, name? }, args, sessionId, classHash, createdAt }`.
  `classChain` and `package` are what the T07 guard reads; `classHash === classHash(classIr)`;
  `createdAt` is an ISO 8601 timestamp.
- State templates: every state field gets `<access>/<path>` (parent dirs created) except struct
  fields with no `init` (may be absent). `init` text is the file content; non-text `init` is JSON.
  Text/markdown without `init`: an empty file is fine. Doc fields: a YAML frontmatter skeleton
  (starts with a `---` line, has a closing `---` line).
- Constructor prompt: when the chosen constructor has a `prompt`, `runner.call` runs exactly once
  with `{ objectDir: <dir>, className, method: "init", args, sessionId: undefined }`. `object.json`
  (with `ctor`) already exists when the call starts, so the runner can find which constructor ran.
  The returned `sessionId` is saved in `object.json` and the `ObjectRef`. A promptless constructor
  makes no runner call and leaves `sessionId: null`. A non-success subtype or a throw raises
  "constructor-failed".
- Refusals (abstract, bad class/id/state path, args, exists) happen before anything is written,
  except `exists`, which leaves the existing object untouched.
- State paths from the IR are re-checked (do not trust the build dir): each must pass the
  compiler's `statePathProblem` (exported from `src/compiler/classes.ts`), `access` must be one of
  the three dirs, and no two fields may map to one file ignoring case ("bad-state-path").
- Class names must be an ASCII ID and not a Windows device name ("bad-class").
- Ids: a single segment `[A-Za-z0-9_-][A-Za-z0-9_.-]*`, at most 64 chars, no trailing `.`, no
  Windows device name (`con`, `nul`, `aux`, `prn`, `com1`-`com9`, `lpt1`-`lpt9`, with or without
  an extension, any case). Generated ids follow the same rule and are unique.
- Two concurrent `new` calls with the same id: exactly one succeeds.
