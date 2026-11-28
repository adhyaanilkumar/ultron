// The in-process `ultron` SDK MCP server (spec section 4 Bash row, 5.4): one `run({name})` tool that runs only
// the class's declared `commands:` through the runtime's command runner. Agents never get a shell.
import { z } from "zod";

export interface CommandRequest {
  name: string;
  command: string;
  cwd: string;
  /** Aborted when the command times out (round 3): the runner should stop the process. */
  signal?: AbortSignal;
}
export interface CommandResult {
  exitCode: number;
  log: string;
  durationMs: number;
}
export type RunCommand = (req: CommandRequest) => Promise<CommandResult>;

export interface UltronServerOptions {
  commands: Record<string, string>;
  cwd: string;
  runCommand?: RunCommand;
  /** Called with true when a command starts and false when it ends (the stall watchdog's activity signal). */
  onBusy?: (busy: boolean) => void;
  /** Kills the wait after this long (default COMMAND_TIMEOUT_MS); the agent gets a CommandFailed error result. */
  timeoutMs?: number;
}

/** Spec 5.4 names no default; 20 min matches the spec's own `exec(..., timeout: "20m")` example. */
export const COMMAND_TIMEOUT_MS = 20 * 60_000;

export const ULTRON_RUN_TOOL = "mcp__ultron__run";

type ToolText = { content: { type: "text"; text: string }[]; isError?: boolean };

function errorResult(text: string): ToolText {
  return { content: [{ type: "text", text }], isError: true };
}

/** Handles one `run` call; exported for tests. */
export async function runDeclared(opts: UltronServerOptions, name: unknown): Promise<ToolText> {
  if (typeof name !== "string" || !Object.hasOwn(opts.commands, name)) {
    const known = Object.keys(opts.commands).join(", ") || "(none)";
    return errorResult(`ultron: "${String(name)}" is not a declared command. Declared: ${known}`);
  }
  const command = opts.commands[name] as string;
  if (!opts.runCommand) return errorResult("ultron: no command runner is configured for this run");
  const limit = opts.timeoutMs ?? COMMAND_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = new AbortController();
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      stop.abort();
      resolve("timeout");
    }, limit);
  });
  opts.onBusy?.(true);
  try {
    const run = opts.runCommand({ name, command, cwd: opts.cwd, signal: stop.signal });
    run.catch(() => {});
    const r = await Promise.race([run, timeout]);
    if (r === "timeout") {
      return errorResult(`CommandFailed: command "${name}" timed out after ${Math.round(limit / 1000)} s`);
    }
    const text = JSON.stringify({ exitCode: r.exitCode, log: r.log, durationMs: r.durationMs });
    return { content: [{ type: "text", text }] };
  } catch (e) {
    return errorResult(`ultron: command "${name}" could not run: ${(e as Error).message}`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    opts.onBusy?.(false);
  }
}

/** Builds the SDK server config (`type: "sdk"`, `name: "ultron"`, live `instance`). Loads the SDK lazily. */
export async function createUltronServer(opts: UltronServerOptions): Promise<Record<string, unknown>> {
  const sdk = await import("@anthropic-ai/claude-agent-sdk");
  const names = Object.keys(opts.commands);
  const run = sdk.tool(
    "run",
    `Run one of this agent's declared commands by name (${names.join(", ")}). Returns {exitCode, log, durationMs}.`,
    { name: z.string().describe("A declared command name") },
    async (args) => runDeclared(opts, args.name),
  );
  return sdk.createSdkMcpServer({ name: "ultron", version: "0.0.2", tools: [run] }) as unknown as Record<
    string,
    unknown
  >;
}
