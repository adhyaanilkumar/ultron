# Installing and running ultron

This guide takes you from an empty machine to a first ultron program, a gate you answer yourself, and the errors
people hit most. Every command in it is run by ultron's own tests, and its output is compared with what is shown
here, so the guide cannot drift from the program.

How to read the blocks:

- Type the lines of a command block in a terminal (bash, zsh or PowerShell). The commands are the same in each.
- In a command, `<project>` is your project folder and `<project-uri>` is the same folder written as a file URL
  with no slash at the end: `file:///C:/work/hello-ultron` on Windows, `file:///home/you/hello-ultron` on Linux
  or macOS. `<package>` is the folder npm installed ultron into (see "Install ultron").
- In expected output, a `<...>` part differs on your machine (a path, a run id), and a line that is only `...`
  stands for any number of lines.
- A block with a file name above it is a file: save it under that name in your project folder.

## Before you install

You need three things.

1. **Node 22 or newer** (22.22.2 at least), with npm. Check with `node --version`. Install it from
   https://nodejs.org if it is older or missing. On macOS with Homebrew, `brew install node` installs the current
   Node and puts it on your PATH. If you want Node 22 itself, Homebrew does not put a versioned Node on your PATH:
   after `brew install node@22`, also run `brew link --overwrite --force node@22`.
   Either way, open a new terminal and run `node --version`: it must print `v22.22.2` or newer.
2. **Claude Code**, the `claude` program. Install it with `npm install -g @anthropic-ai/claude-code`, then check
   that `claude --version` works in a new terminal.
3. **A plan login.** ultron runs its agents on your Claude plan (Pro or Max), not on an API key. Start `claude`,
   type `/login`, and log in with your Claude account. `claude auth status` shows how you are logged in.

`ANTHROPIC_API_KEY` (and `ANTHROPIC_AUTH_TOKEN`) must not be set. With either one set, every call would be billed
per call instead of using your plan, so ultron refuses to start an agent. To unset it: `unset ANTHROPIC_API_KEY` in
bash or zsh, `Remove-Item Env:ANTHROPIC_API_KEY` in PowerShell. Remove it from your shell profile too, or it comes
back in the next terminal. (`--allow-api-key` skips this check and bills per call; you do not need it.)

## Install ultron

The package is on the npm registry: `npm install -g ultron-lang` installs it. The steps below build the same package yourself from a checkout of the ultron repository:
run `npm install`, then `npm pack`, in the checkout. `npm pack` builds ultron, checks the file list, and writes
`ultron-lang-<version>.tgz` (for this version, `ultron-lang-0.0.2.tgz`). The npm package is named `ultron-lang`;
the command it installs is still `ultron`. Then install that file for your user:

```sh install
npm install -g ./ultron-lang-0.0.2.tgz
```

`-g` puts the `ultron` command on your PATH. To try it without touching your global packages, install it into a
folder of its own with `npm install ./ultron-lang-0.0.2.tgz --prefix <folder>` and run
`<folder>/node_modules/.bin/ultron` instead. Either way, the installed package folder (`<package>` below) holds
`README.md`, this guide, `examples/` and `std/`. `npm root -g` prints where global packages go; ultron is the
`ultron-lang` folder in there.

Open a new terminal and check that it worked with `ultron --version`. It prints the version and starts no agent:

```sh run
ultron --version
```

```text expect
ultron <version>
```

`ultron --help` lists the commands and flags, and `ultron run --help` the flags of a run.

## Your first program

Make an empty project folder (a name with no spaces is safest) and open a terminal in it. ultron treats the folder
you run it from as the project: everything a run writes goes there.

Save this as `hello.ult`. It is the same as `examples/hello.ult` in the package.

```ult file=hello.ult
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

`Summarizer` is an agent (a class). `new Summarizer(...)` creates an object with its own Claude session, and
`s.summarize(...)` asks that session for an answer that must fit the type `Summary`. The README explains each line.

**Step 1: check it.** `check` parses and checks the file and starts no agent:

```sh run
ultron check hello.ult
```

```text expect
ok: <the full path of hello.ult>
```

**Step 2: give it something to read.** Save this as `notes.md` in the project folder:

```text file=notes.md
Notes for the first ultron run.

ultron is a programming language for agents. A program creates agents as objects and calls their methods.
Each answer is checked against the method's type before the program goes on.
```

**Step 3: run it offline first.** The fake driver replays answers from fixture files instead of calling a model, so
this run costs nothing and works without a login. Save these two files under `fixtures/hello/` (one file per
constructor or method, named `<Class>.<method>.json`; `init` is the constructor):

```json file=fixtures/hello/Summarizer.init.json
[[]]
```

```json file=fixtures/hello/Summarizer.summarize.json
[[{ "structured": { "title": "A first ultron run", "bullets": ["ultron is a programming language for agents."], "tone": "plain" } }]]
```

The program argument `file` is a `uri`, so pass the notes as a file URL (`file=notes.md` is refused; see "Common
errors"):

```sh run
ultron run hello.ult --arg file=<project-uri>/notes.md --driver fake --fixtures fixtures/hello
```

```text expect
run: <run id>
result: {"title":"A first ultron run","bullets":["ultron is a programming language for agents."],"tone":"plain"}
```

`run:` names the run; `result:` is what the program returned, as JSON.

**Step 4: run it live.** Without `--driver`, the agent is a real Claude session on your plan. This is one small run
(a constructor turn and one answer) and uses a little of your plan's limit:

```sh live
ultron run hello.ult --arg file=<project-uri>/notes.md
```

```text expect
run: <run id>
...
result: <a Summary as JSON>
```

The `result:` line now holds the model's own summary of `notes.md`, for example
`result: {"title":"...","bullets":["..."],"tone":"plain"}`. The words differ from run to run; the shape (a title,
a list of bullets, the tone `plain`) is checked by ultron every time.

## Where the logs are

Everything a run writes stays in the project folder:

| Path | Holds |
|---|---|
| `.ultron/runs/<runId>/journal.jsonl` | The journal: one JSON line per effect (an object created, a call, a gate answer, a command, an escalation). `ultron resume` replays it. |
| `.ultron/runs/<runId>/run.json` | The run's status (`finished`, `paused`, `failed`) |
| `.ultron/runs/<runId>/cli.json` | Which file the run ran, so `ultron resume` can find it |
| `.ultron/runs/<runId>/escalations/E<n>.md` | One file per escalation, when a `try` ran out of rounds |
| `.ultron/build/` | The compiled classes, contracts and program of the last build |
| `.agents/<Class>/<id>/` | One folder per object: `object.json` (class, arguments, session id) and its `public/`, `protected/` and `private/` state files |

`<runId>` is the id the `run:` line printed. `ultron objects` lists the objects of the project, one per line, as
`<Class> <id> <session id>`:

```sh run
ultron objects
```

```text expect
Summarizer <id> <session id>
...
```

Errors are printed on the terminal (stderr) as they happen; there is no separate error log. Delete `.agents/` and
`.ultron/` to start the project fresh.

## Answering a gate

A **gate** is a point where a person (or a program) approves a document before the run goes on.
`await approval(doc, by: g, ask: "...")` asks the gate `g`. `HumanGate` asks you on the terminal. You answer with one
of four verdicts:

- `approve`: the document is good; the program goes on.
- `changes`: the program may ask the agent to revise it, then asks again.
- `reject`: the program usually stops (`raise Rejected(...)`).
- `sendBack`: send the work back to an earlier stage; the gate then asks which stage.

After the verdict the gate asks for a one-line comment (Enter for none), prints `Recorded: <verdict>.` and writes
the decision into `.agents/HumanGate/<id>/public/decisions/`. What each verdict does next is up to the program.

Try it offline. Save this as `gate.ult`: an agent drafts a note, and you approve it.

```ult file=gate.ult
doc Note {
  title: text
  body: markdown
}

agent Drafter {
  model: "haiku"
  tools: ["Write"]
  prompt: """You write short notes."""
  public state note: Note at "note.md"
  constructor(topic: text) """The topic is {{topic}}."""
  draft() -> Note ensures valid(note)
    """Write note.md about the topic: a title and a few lines."""
}

program Review(topic: text) {
  let d = new Drafter(topic: topic)
  let note = d.draft()
  let owner = new HumanGate(name: "owner")
  let verdict = await approval(note, by: owner, ask: "Is the note ready?")
  return verdict
}
```

And these two fixtures under `fixtures/gate/`. The fake `draft` writes `note.md` through the real tool guard,
then returns a reference to it:

```json file=fixtures/gate/Drafter.init.json
[[]]
```

```json file=fixtures/gate/Drafter.draft.json
[[
  { "tool": "Write", "input": { "file_path": "public/note.md", "content": "---\ntitle: Release notes\n---\nultron can now be installed from a package.\n" } },
  { "structured": "{{self}}/public/note.md" }
]]
```

Run it. The gate prints the question and waits; type `approve`, press Enter, type a comment, press Enter:

```sh run
ultron run gate.ult --arg topic=release --driver fake --fixtures fixtures/gate
```

```text stdin
approve
Looks good.
```

```text expect
run: <run id>

Gate "owner" asks for a decision.
  Question id: <question id>
  Subject: ult://Drafter/<id>/public/note.md
  File:    <the path of note.md>
  Question: Is the note ready?
Verdict: approve | changes | reject | sendBack (or quit to pause the run)
Comment (one line, may be empty):
Recorded: approve.
result: {"verdict":"approve","comment":"Looks good."}
```

**Pausing.** Type `quit` instead of a verdict to stop and answer later. The run pauses with exit code 75 and says
how to continue:

```sh run
ultron run gate.ult --arg topic=release --driver fake --fixtures fixtures/gate
```

```text stdin
quit
```

```text expect exit=75
run: <run id>

Gate "owner" asks for a decision.
...
Verdict: approve | changes | reject | sendBack (or quit to pause the run)
paused: Gate paused (the owner quit) while asking about <the note>; run `ultron resume` to answer it.
To continue this run: ultron resume <run id>
```

`ultron resume <runId> --driver fake --fixtures fixtures/gate` (with the run id it printed) replays the journal,
so the agent is not asked again, and the gate asks its question again. Answer it and the run finishes. For a live
run, leave out `--driver` and `--fixtures`. A run also pauses with exit code 75 when your plan's usage limit is hit;
resume it the same way later.

## The SDLC example

The package ships a bigger program, `examples/sdlc/sdlc.ult`: a software pipeline (plan, design, tasks, build,
test) with gates, a toy repository and offline fixtures. It starts with `import "std/sdlc.ult"`, and an import is
found inside your project, not inside the package. So copy both into an empty project folder first, keeping the
paths: `<package>/examples/sdlc/` to `examples/sdlc/`, and `<package>/std/sdlc.ult` to `std/sdlc.ult`. Then, from
that folder:

`ultron run examples/sdlc/sdlc.ult --arg "idea=Add a slugify() helper" --arg repo=examples/sdlc/toy-repo --driver fake --fixtures examples/sdlc/fixtures/pass --bind Gate=AutoGate --bind Escalator=FileEscalator`

It prints `run: <runId>`, then `result: "ult://Decomposer/<id>/public/tasks.md"`, and exits 0. `--bind Gate=AutoGate`
answers the gates automatically; leave it out to answer them yourself. The README describes the other fixture sets.

## Common errors

These are the messages exactly as ultron prints them, each with its fix.

```text error
ultron needs Node 22.22.2 or newer, but this is Node 18.19.0.
Install a newer Node (the LTS from https://nodejs.org, or nvm install 22), then run ultron again.
```

Your Node is too old. Install Node 22 or newer (the LTS from https://nodejs.org is fine; on macOS with Homebrew,
`brew install node`), open a new terminal, and check with `node --version`: it must print `v22.22.2` or newer. If
an older Node still answers, an old copy is first on your PATH. On a Mac this also happens after
`brew install node@22` alone, because Homebrew does not put a versioned Node on your PATH: run
`brew link --overwrite --force node@22`, then check again.

```text error
Claude Code (the claude program) was not found on PATH.
Install it with: npm install -g @anthropic-ai/claude-code, log in by running claude, then run ultron again.
```

A live run needs Claude Code. Install it as the message says, then open a new terminal so the PATH is read again,
and check with `claude --version`. Offline runs (`--driver fake`) and `ultron check` do not need it.

```text error
Claude Code is not logged in.
Start claude and type /login to log in with your Claude plan, then run ultron again.
```

Start `claude`, type `/login` and log in with your Claude plan account. `claude auth status` shows the login; ultron
reads only whether you are logged in and how, never your account details.

```text error
ANTHROPIC_API_KEY is set, so this run would bill per call instead of using your Claude plan.
Unset it to use your Claude plan, or pass --allow-api-key. To unset it: unset ANTHROPIC_API_KEY (bash, zsh) or Remove-Item Env:ANTHROPIC_API_KEY (PowerShell).
```

An API key in your environment would make every call bill per call. Unset it with the command for your shell, and
remove it from your shell profile so it stays unset. The same message names `ANTHROPIC_AUTH_TOKEN`,
`CLAUDE_CODE_USE_BEDROCK` or `CLAUDE_CODE_USE_VERTEX` when one of those is set.

```text error
error: ProgramError: Bad program args for Hello: /file must match format "uri".
```

A program parameter typed `uri` needs a URL, not a plain path. Write the file as a file URL:
`--arg file=file:///C:/work/hello-ultron/notes.md` on Windows, `--arg file=file:///home/you/hello-ultron/notes.md`
on Linux or macOS. A missing argument says `must have required property 'file'`: add `--arg file=...`.

```text error
ultron: no such file: <path>
Check the name and the folder; a relative path starts in the current folder.
```

The `.ult` file is not where the command says. A relative path is read from the folder you are in: `cd` into your
project folder, or give the full path.

Any other problem: `ultron <command> --help` shows the flags, and the README describes the language and the exit
codes.

## macOS dry run checklist

ultron has been tested on Windows and in a Linux container, not yet on a Mac. On macOS, Claude Code keeps its login
in the Keychain, not in a file, so ultron's plan-login check (it reads `claude auth status`) is unproven there
until a person runs this list once on a real Mac and records the result. Until then, treat a login message on a
Mac as possibly wrong and run `claude auth status` yourself.

1. Install Node 22 or newer (`brew install node`, which also puts it on your PATH), then open a new terminal and
   check that `node --version` prints `v22.22.2` or newer. If it prints an older version or nothing, stop and fix
   that first (see "Before you install").
2. Install Claude Code and log in with `/login` in `claude`.
3. Install the package as in "Install ultron", then check that `ultron --version` prints the version.
4. In a new project folder, save `hello.ult` from "Your first program" and check that `ultron check hello.ult`
   prints `ok: <path>`.
5. Run a shipped example offline, as in "The SDLC example" (with `--driver fake`), and check that it exits 0.
6. Run `hello.ult` live, on that Mac's own plan login (no `ANTHROPIC_API_KEY` set), and check that it prints a
   result instead of a login or billing message.
7. Write down the macOS version, `node --version`, `claude --version` and what each step printed, and send it
   to the ultron maintainers.
