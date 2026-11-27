// T16 argv parser (spec 5.5, decision 40): pure, no file system. Every problem is a UsageError (exit 2), so a
// usage error never starts a run or creates an object. T35: help and version are commands of their own, and a
// missing or empty program file is a FileProblem (two lines: the problem, then one line of advice).

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** T35: a usage error about the program file itself: printed as the message and one line of advice, no help. */
export class FileProblem extends UsageError {
  constructor(
    message: string,
    readonly advice: string,
  ) {
    super(message);
    this.name = "FileProblem";
  }
}

export interface RunFlags {
  /** `--arg k=v`: split at the first `=`; values stay text. */
  args: Record<string, string>;
  /** `--bind I=C`. */
  binds: Record<string, string>;
  driver: "sdk" | "fake";
  /** `--fixtures <dir>`, only with `--driver fake`. */
  fixtures?: string;
  allowApiKey: boolean;
  maxSteps?: number;
  maxDepth?: number;
}

export type CommandName = "check" | "build" | "run" | "resume" | "objects";

export type Command =
  | { cmd: "check" | "build"; file: string }
  | { cmd: "run"; file: string; flags: RunFlags }
  | { cmd: "resume"; runId: string; flags: RunFlags }
  | { cmd: "objects" }
  | { cmd: "help"; topic?: CommandName }
  | { cmd: "version" };

/** The top-level help (T35; it was the short usage block before). */
export { TOP_HELP as USAGE } from "./help.js";

const HELP_FLAGS = new Set(["--help", "-h"]);
/** The run flags that take a value: the token after one is its value, never a flag or help. */
const VALUE_FLAGS = new Set(["--arg", "--bind", "--driver", "--fixtures", "--max-steps", "--max-depth"]);
/** The example line of a file problem's advice. */
const EXAMPLE: Record<"check" | "build" | "run", string> = {
  check: "ultron check examples/hello.ult",
  build: "ultron build examples/hello.ult",
  run: "ultron run examples/hello.ult --arg file=file:///path/to/notes.md",
};

const COMMANDS = new Set(["check", "build", "run", "resume", "objects"]);
const RUN_ID = /^[A-Za-z0-9_-]+$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;
const WHOLE = /^[1-9][0-9]*$/;

/** True when `id` is a plain run id: letters, digits, `_` and `-` only (so never a path). */
export function isRunId(id: string): boolean {
  return RUN_ID.test(id);
}

function put(rec: Record<string, string>, key: string, value: string): void {
  Object.defineProperty(rec, key, { value, enumerable: true, writable: true, configurable: true });
}

function show(s: string): string {
  return JSON.stringify(s);
}

function isCommand(s: string | undefined): s is CommandName {
  return s !== undefined && COMMANDS.has(s);
}

/** True when `rest` holds --help or -h as a flag (not as the value of a value flag). */
function asksHelp(rest: readonly string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    if (HELP_FLAGS.has(a)) return true;
    if (VALUE_FLAGS.has(a)) i++;
  }
  return false;
}

function noFile(cmd: "check" | "build" | "run"): FileProblem {
  // check and build keep T16's wording, which T29 pins.
  const problem =
    cmd === "run" ? "ultron: run needs a program file (a .ult file)." : `ultron: ${cmd} takes exactly one file, got 0.`;
  return new FileProblem(problem, `Give the path of a .ult file, for example: ${EXAMPLE[cmd]}`);
}

function emptyFile(cmd: "check" | "build" | "run"): FileProblem {
  return new FileProblem(
    "The program file name is empty.",
    `Give the path of a .ult file, for example: ${EXAMPLE[cmd]}`,
  );
}

export function parseArgv(argv: readonly string[]): Command {
  const [cmd, ...rest] = argv;
  if (cmd === undefined) throw new UsageError("no command given.");
  if (cmd === "help" || HELP_FLAGS.has(cmd)) {
    const topic = rest.find((a) => !HELP_FLAGS.has(a));
    if (topic === undefined) return { cmd: "help" };
    if (!isCommand(topic)) throw new UsageError(`unknown command ${show(topic)}.`);
    return { cmd: "help", topic };
  }
  if (cmd === "--version") {
    if (rest.length > 0) throw new UsageError("--version takes no arguments.");
    return { cmd: "version" };
  }
  if (!isCommand(cmd)) {
    throw new UsageError(
      cmd.startsWith("-") ? `unknown option ${show(cmd)} before the command.` : `unknown command ${show(cmd)}.`,
    );
  }
  if (asksHelp(rest)) return { cmd: "help", topic: cmd };
  if (cmd === "objects") {
    const [first] = rest;
    if (first !== undefined) {
      throw new UsageError(
        first.startsWith("-") ? `objects takes no options: ${first}.` : `objects takes no arguments: ${show(first)}.`,
      );
    }
    return { cmd: "objects" };
  }
  if (cmd === "check" || cmd === "build") {
    const flag = rest.find((a) => a.startsWith("-") && a !== "-");
    if (flag !== undefined) throw new UsageError(`${cmd} takes no options: ${flag}.`);
    if (rest.length === 0) throw noFile(cmd);
    if (rest.length !== 1) throw new UsageError(`${cmd} takes exactly one file, got ${rest.length}.`);
    const file = rest[0] as string;
    if (file === "") throw emptyFile(cmd);
    return { cmd, file };
  }
  const { positional, flags } = parseRunFlags(cmd as "run" | "resume", rest);
  if (cmd === "run" && positional.length === 0) throw noFile("run");
  if (positional.length !== 1) {
    throw new UsageError(
      cmd === "run"
        ? `run takes exactly one file, got ${positional.length}.`
        : `resume takes exactly one run id, got ${positional.length}.`,
    );
  }
  const target = positional[0] as string;
  if (cmd === "run") {
    if (target === "") throw emptyFile("run");
    return { cmd: "run", file: target, flags };
  }
  if (!isRunId(target)) {
    throw new UsageError(`resume: ${show(target)} is not a run id (letters, digits, _ and - only).`);
  }
  return { cmd: "resume", runId: target, flags };
}

function parseRunFlags(cmd: "run" | "resume", rest: readonly string[]): { positional: string[]; flags: RunFlags } {
  const flags: RunFlags = { args: {}, binds: {}, driver: "sdk", allowApiKey: false };
  const positional: string[] = [];
  let driverGiven = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    if (!a.startsWith("-") || a === "-") {
      positional.push(a);
      continue;
    }
    const value = (): string => {
      const v = rest[i + 1];
      if (v === undefined) throw new UsageError(`${a} needs a value.`);
      i++;
      return v;
    };
    switch (a) {
      case "--arg": {
        if (cmd === "resume") throw new UsageError("resume takes no --arg: the run's args are kept from the run.");
        const v = value();
        const eq = v.indexOf("=");
        if (eq < 0) throw new UsageError(`--arg ${show(v)}: expected name=value.`);
        const name = v.slice(0, eq);
        if (name === "") throw new UsageError(`--arg ${show(v)}: the name before '=' is empty.`);
        if (Object.hasOwn(flags.args, name)) throw new UsageError(`--arg ${name} is given more than once.`);
        put(flags.args, name, v.slice(eq + 1));
        break;
      }
      case "--bind": {
        const v = value();
        const eq = v.indexOf("=");
        const iface = eq < 0 ? "" : v.slice(0, eq);
        const cls = eq < 0 ? "" : v.slice(eq + 1);
        if (!NAME.test(iface) || !NAME.test(cls)) {
          throw new UsageError(`--bind ${show(v)}: expected Interface=Class.`);
        }
        if (Object.hasOwn(flags.binds, iface)) throw new UsageError(`--bind ${iface} is given more than once.`);
        put(flags.binds, iface, cls);
        break;
      }
      case "--driver": {
        const v = value();
        if (v !== "fake" && v !== "sdk") throw new UsageError(`--driver ${show(v)}: expected fake or sdk.`);
        if (driverGiven) throw new UsageError("--driver is given more than once.");
        driverGiven = true;
        flags.driver = v;
        break;
      }
      case "--fixtures": {
        const v = value();
        if (flags.fixtures !== undefined) throw new UsageError("--fixtures is given more than once.");
        if (v === "") throw new UsageError("--fixtures: the folder name is empty.");
        flags.fixtures = v;
        break;
      }
      case "--allow-api-key":
        flags.allowApiKey = true;
        break;
      case "--max-steps":
        flags.maxSteps = positiveWhole(a, value());
        break;
      case "--max-depth":
        flags.maxDepth = positiveWhole(a, value());
        break;
      default:
        throw new UsageError(`unknown option ${a} for ${cmd}.`);
    }
  }
  if (flags.driver === "fake" && flags.fixtures === undefined) {
    throw new UsageError("--driver fake needs --fixtures <dir>.");
  }
  if (flags.fixtures !== undefined && flags.driver !== "fake") {
    throw new UsageError("--fixtures works only with --driver fake.");
  }
  return { positional, flags };
}

function positiveWhole(flag: string, v: string): number {
  const n = Number(v);
  if (!WHOLE.test(v) || !Number.isSafeInteger(n)) {
    throw new UsageError(`${flag} ${show(v)}: expected a positive whole number.`);
  }
  return n;
}
