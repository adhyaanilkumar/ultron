// T35: the help texts of `ultron --help` and `ultron <command> --help`. Every command and flag in README.md is
// here, plus --help and --version, and every flag shown is one that args.ts parses. Plain text, lines under 120.
import type { CommandName } from "./args.js";

const EXAMPLE_RUN = "ultron run examples/hello.ult --arg file=file:///path/to/notes.md";

const RUN_FLAGS = [
  "  --arg name=value          A program argument. Repeat it for more",
  "  --bind Interface=Class    Use Class wherever the program asks for Interface",
  "  --driver fake             Run offline with recorded answers (needs --fixtures)",
  "  --fixtures <dir>          The folder of recorded answers: one <Class>.<method>.json per method",
  "  --allow-api-key           Allow an API key or a cloud login instead of your Claude plan (bills per call)",
  "  --max-steps <n>           Stop the run after n statements",
  "  --max-depth <n>           Stop the run when calls nest deeper than n",
];

export const TOP_HELP = [
  "usage: ultron <command> [flags]",
  "",
  "Runs programs written in Vision (.ult files) with Claude Code, on your Claude plan.",
  "",
  "commands:",
  "  check <file.ult>    Parse and check a program file and its imports. Writes nothing",
  "  build <file.ult>    Check, then write the build to .ultron/build/",
  "  run <file.ult>      Build and run the file's program",
  "  resume <runId>      Continue a run that paused (at a gate or a plan usage limit)",
  "  objects             List the objects in .agents/",
  "",
  "run flags (resume takes them all except --arg):",
  ...RUN_FLAGS,
  "",
  "other flags:",
  "  -h, --help                Show this help. For one command: ultron run --help",
  "  --version                 Show the version of ultron",
  "",
  "example:",
  `  ${EXAMPLE_RUN}`,
].join("\n");

const HELP_FLAG = "  -h, --help                Show this help";

export const COMMAND_HELP: Record<CommandName, string> = {
  check: [
    "usage: ultron check <file.ult>",
    "",
    "Parses and checks the program file and the files it imports, and prints every problem with its line.",
    "Writes nothing and starts no session. Exits 0 when the file is fine, 2 when it has errors.",
    "",
    "flags:",
    HELP_FLAG,
    "",
    "example:",
    "  ultron check examples/hello.ult",
  ].join("\n"),
  build: [
    "usage: ultron build <file.ult>",
    "",
    "Checks the program file like ultron check, then writes the build to .ultron/build/.",
    "Starts no session. Exits 0 when the build is written, 2 when the file has errors.",
    "",
    "flags:",
    HELP_FLAG,
    "",
    "example:",
    "  ultron build examples/hello.ult",
  ].join("\n"),
  run: [
    "usage: ultron run <file.ult> [flags]",
    "",
    "Builds the program file, then runs its program. Prints run: <runId>, then result: <value>.",
    "Agents need Claude Code (the claude program) logged in with your Claude plan, unless you pass --driver fake.",
    "Exits 0 when done, 1 when the run failed, 2 for a problem with the command or the file,",
    "3 when it finished with escalations, 75 when it paused (continue it with ultron resume <runId>).",
    "",
    "flags:",
    ...RUN_FLAGS,
    HELP_FLAG,
    "",
    "example:",
    `  ${EXAMPLE_RUN}`,
  ].join("\n"),
  resume: [
    "usage: ultron resume <runId> [flags]",
    "",
    "Continues a run that paused at a gate or at a plan usage limit. The run id is the one run: printed.",
    "The run keeps its own program arguments, so resume takes every run flag except --arg.",
    "",
    "flags:",
    ...RUN_FLAGS.filter((l) => !l.startsWith("  --arg ")),
    HELP_FLAG,
    "",
    "example:",
    "  ultron resume r-20261127-101500-a1b2c3",
  ].join("\n"),
  objects: [
    "usage: ultron objects",
    "",
    "Lists every object in .agents/ as one line: <Class> <id> <sessionId>.",
    "",
    "flags:",
    HELP_FLAG,
    "",
    "example:",
    "  ultron objects",
  ].join("\n"),
};

/** The help of `cmd`, or the top-level help. */
export function helpFor(cmd?: CommandName): string {
  return cmd === undefined ? TOP_HELP : COMMAND_HELP[cmd];
}
