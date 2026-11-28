# Mini build: a live ultron demo

`mini-build.ult` is a short ultron program (about 60 lines) that builds one small JavaScript function with three
agents while the viewer watches and takes part:

1. The viewer types a one-line feature request.
2. A **Planner** agent (haiku) writes a short spec. A gate prints it and asks the viewer: `approve`, `changes`
   (with a comment, and the Planner revises), or `reject`.
3. A **Tester** agent (haiku) writes the tests first, in `project/test/`.
4. A **Developer** agent (sonnet) writes the code, in `project/src/`.
5. ultron itself runs `node --test` on the tests and decides pass or fail. A failed run's last lines go back to the
   Developer, up to 3 rounds (`try (rounds: 3)`).
6. The program prints one `result:` line: the spec, the files written and the test outcome.

No agent has a shell, and each one may write only its own folder: the Planner writes nothing in `project/`, the
Tester only `project/test/`, the Developer only `project/src/`. A run writes only inside the demo folder (in
`.agents/`, `.ultron/` and `project/`).

## Before you start

- Node.js 20 or newer (`node --version`).
- Claude Code installed and logged in on the viewer's own plan (Pro or Max): run `claude` once and log in.
- `ANTHROPIC_API_KEY` not set. ultron refuses to start while it is set, so a run never bills an API key.
- ultron installed (see `INSTALL.md` in the package), so `ultron --version` works. `<package>` is the installed
  package folder; the setup block below finds it from the `ultron` command itself.

## Make a working copy

A run writes next to where it starts, so work in a copy of the demo folder, never in the installed package. A fresh
copy also starts from an empty project. The block is safe to repeat: it deletes the old copy `~/mini-build` first
(keep nothing of your own in that folder), because `cp -R` onto an existing folder would nest the copy inside it.

```sh setup
PACKAGE="$(node -p "require('node:path').resolve(require('node:fs').realpathSync(process.argv[1]), '../../..')" "$(command -v ultron)")"
rm -rf ~/mini-build
cp -R "$PACKAGE/examples/demo" ~/mini-build
cd ~/mini-build
```

The first line follows the `ultron` command to the package it belongs to (`<package>`), whatever the folder is
called. If it fails (for example on Windows, where the command is a script and not a link), set `PACKAGE` by hand
to the package's folder inside the folder that `npm root -g` prints, and check that `"$PACKAGE/examples/demo"`
exists.

Every command below runs inside that copy (`<demo>`).

## Practice runs with the fake driver (no network)

These runs use recorded agent answers (`--driver fake --fixtures fixtures/<set>`), so they need no login and cost
nothing. Each one takes about 2 s. First, check the program:

```sh run
ultron check mini-build.ult
```

```text expect
ok: <path>mini-build.ult
```

Then the whole build, with `approve` typed at the gate (and an empty comment):

```sh run
ultron run mini-build.ult --arg "request=a slugify(text) function: lowercase, trim, join words with dashes" --driver fake --fixtures fixtures/pass
```

```text stdin
approve

```

```text expect
run: <run-id>

Gate "viewer" asks for a decision.
  Question id: <id>
  Subject: ult://Planner/<id>/public/spec.md
  File:    <path>spec.md
  Question: Build this spec?
  Notes:
    - slugify(text) is exported from src/slugify.js
    - it lowercases every letter
    - it trims spaces at both ends
    - it joins the words with single dashes and drops punctuation
Verdict: approve | changes | reject | sendBack (or quit to pause the run)
Comment (one line, may be empty):
Recorded: approve.
result: {"spec":"ult://Planner/<id>/public/spec.md","files":[["test/slugify.test.js"],["src/slugify.js"]],"tests":{"passed":true,"exitCode":0,"log":"<path>1.log"}}
```

The `fail-then-fix` set shows a retry: the Developer's first code fails `node --test`, the failure text goes into
its next prompt, and round 2 passes (the passing log is the run's second test run, `2.log`):

```sh run
ultron run mini-build.ult --arg "request=a slugify(text) function: lowercase, trim, join words with dashes" --driver fake --fixtures fixtures/fail-then-fix
```

```text stdin
approve

```

```text expect
run: <run-id>
...
Recorded: approve.
result: {"spec":"ult://Planner/<id>/public/spec.md","files":[["test/slugify.test.js"],["src/slugify.js"]],"tests":{"passed":true,"exitCode":0,"log":"<path>2.log"}}
```

A gate can be paused: type `quit` and the run stops with exit code 75 and prints how to continue.

```sh run
ultron run mini-build.ult --arg "request=a titleCase(text) function: capitalise each word; an empty string stays empty" --driver fake --fixtures fixtures/edge-case
```

```text stdin
quit
```

```text expect exit=75
run: <run-id>
...
Verdict: approve | changes | reject | sendBack (or quit to pause the run)
paused: Gate paused (the owner quit) while asking about ult://Planner/<id>/public/spec.md; run `ultron resume` to answer it.
To continue this run: ultron resume <run-id>
```

`ultron resume` asks the same question again and finishes the same run:

```sh run
ultron resume <run-id> --driver fake --fixtures fixtures/edge-case
```

```text stdin
approve

```

```text expect
run: <run-id>
...
Recorded: approve.
result: {"spec":"ult://Planner/<id>/public/spec.md","files":[["test/title-case.test.js"],["src/title-case.js"]],"tests":{"passed":true,"exitCode":0,"log":"<path>1.log"}}
```

## The live demo

Start from a fresh copy (see "Make a working copy"), so the project is empty again. Then let the viewer type the
request and answer the gate. A run takes about 2 min (the Developer's rounds take most of it; allow 5 min when a
retry happens). The Notes under the gate and the file names depend on what the Planner writes.

```sh live
ultron run mini-build.ult --arg "request=a slugify(text) function: lowercase, trim, join words with dashes"
```

```text stdin
approve

```

```text expect
run: <run-id>
...
Recorded: approve.
...
result: {"spec":"ult://Planner/<id>/public/spec.md","files":<files>,"tests":{"passed":true,"exitCode":0,"log":"<log>"}}
```

A second request type, a function with an edge case, shows the demo is not tuned to one example (fresh copy
again):

```sh live
ultron run mini-build.ult --arg "request=a titleCase(text) function: capitalise each word; an empty string stays empty"
```

```text stdin
approve

```

```text expect
run: <run-id>
...
Recorded: approve.
...
result: {"spec":"ult://Planner/<id>/public/spec.md","files":<files>,"tests":{"passed":true,"exitCode":0,"log":"<log>"}}
```

Afterwards, `npm test` inside `project/` runs the Tester's tests against the Developer's code by hand.

## Rehearsal checklist

- [ ] On the demo machine: `node --version` is 20 or newer, `claude` starts and is logged in on the viewer's plan.
- [ ] `ANTHROPIC_API_KEY` is not set in the demo terminal.
- [ ] The fake-driver runs above pass in a fresh copy (about 10 s for all of them).
- [ ] One live run finishes with exit 0 and a `"passed":true` result, in a fresh copy.
- [ ] The plan's usage limit has room for a few runs today (each live run uses a few minutes of plan usage).
- [ ] A spare fresh copy is ready, so a failed take can restart from an empty project.

## If a call fails or the plan limit is reached

- **Plan or usage limit reached:** the run stops at the first usage-limit message and pauses (exit code 75) instead
  of drawing on extra usage. Do not continue live; switch to the offline fallback below. Later, after the limit
  resets, `ultron resume <run-id>` continues the same run from where it stopped.
- **A call fails** (network, login expired): the run prints an `error:` line. Run `claude` to log in again, then
  start a fresh copy.
- **The Tester wrote no test file:** the runtime looks in `project/test/` itself after the Tester's call and asks
  it again, twice at most. If there is still no test file the run ends with `ContractViolation` before any
  Developer call. Start again in a fresh copy.
- **The tests still fail after 3 rounds:** the run ends with `CommandFailed` and a non-zero exit code. That is ultron
  doing its job: only its own `node --test` run decides. Show the escalation file under `.ultron/runs/<run-id>/`.
- **Offline fallback:** in a fresh copy, run the same command with `--driver fake --fixtures fixtures/pass` added
  (or `fixtures/edge-case` for the titleCase request). It runs the same program, gates and test runs, with
  recorded agent answers instead of live calls.
