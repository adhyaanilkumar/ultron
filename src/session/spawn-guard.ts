// The driver's own `spawnClaudeCodeProcess` (spec decision 57): the Max-plan check where the child starts.
// SdkDriver hands this function to the SDK's `query()` in place of the caller's. When the SDK calls it, and
// before any child exists, the request is checked (`assertSpawnPlanAuth`) and the child is then started with
// exactly the checked request, whose env holds only names on SAFE_ENV_NAMES (decision 59): by the caller's spawn
// function when there is one, else by `spawnAsSdk`, a copy of what SDK 0.3.331 does in
// `ProcessTransport.spawnLocalProcess`, without its `hostSpawn` hook (decision 59 f).
import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { assertSpawnPlanAuth, type CheckedSpawn, PlanAuthError, SDK_LEADING_FLAGS, sdkFlagsAt } from "./plan-guard.js";

export interface SpawnGuard {
  /** The function to hand `query()` as `spawnClaudeCodeProcess`; the SDK calls it on its transport options. */
  readonly spawn: (this: unknown, request: unknown) => unknown;
  /** The PlanAuthError of a refused start, if there was one. */
  refusal(): PlanAuthError | undefined;
}

/** The process shape SDK 0.3.331 hands back from its own spawn (`SpawnedProcess`). */
interface SpawnedLike {
  stdin: unknown;
  stdout: unknown;
  readonly killed: boolean;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: string, listener: (...a: unknown[]) => void): unknown;
  once(event: string, listener: (...a: unknown[]) => void): unknown;
  off(event: string, listener: (...a: unknown[]) => void): unknown;
}

/**
 * The caller's options the SDK's own spawn uses: `stderr`, and the SDK-internal `onProcessSpawned`. Not its
 * `hostSpawn`: that hook would start the child after the check, with whatever env it likes, so the first check
 * refuses the option (decision 59 f) and this module never reads or calls it, whoever plants one later.
 */
interface HostParts {
  stderr: unknown;
  onProcessSpawned: unknown;
}

/** Node copies this name from its own env into the env object a spawn call is given, when that has no such key. */
const NODE_COVERAGE = "NODE_V8_COVERAGE";

/**
 * The env object for Node's `spawn`: the checked names, in a new record with no prototype. Node's spawn writes
 * to the object it is given (it copies `NODE_V8_COVERAGE` in from this process, and throws when the object is
 * frozen), so it gets its own, not the frozen checked one. An own key of that name with no value stops the
 * copy; it is not enumerable, and Node hands the child only enumerable keys that have a value.
 */
function envForNode(checked: Readonly<Record<string, string>>): Record<string, string | undefined> {
  const env = Object.create(null) as Record<string, string | undefined>;
  for (const name of Object.keys(checked)) {
    Object.defineProperty(env, name, { value: checked[name], enumerable: true, writable: true, configurable: true });
  }
  if (!Object.hasOwn(env, NODE_COVERAGE)) {
    Object.defineProperty(env, NODE_COVERAGE, { value: undefined, enumerable: false, writable: false });
  }
  return env;
}

const AWAIT_INITIALIZE = "--await-initialize";

/**
 * SDK 0.3.331 passes `--await-initialize` on `resume`/`continue` only when it starts its bundled CLI itself:
 * no `pathToClaudeCodeExecutable` and no `spawnClaudeCodeProcess`. The driver's own function counts as the
 * latter, so the flag is put back under the SDK's own condition, right after the SDK's leading flags (where no
 * other flag can take it as its value). `args` comes back as given when it is not such a list.
 */
function withAwaitInitialize(args: unknown): unknown {
  if (!Array.isArray(args) || args.includes(AWAIT_INITIALIZE)) return args;
  const list = args as unknown[];
  const at = sdkFlagsAt(list);
  if (at === -1) return args;
  const after = at + SDK_LEADING_FLAGS.length;
  return [...list.slice(0, after), AWAIT_INITIALIZE, ...list.slice(after)];
}

/**
 * Builds the driver's spawn function over one read of a request's options (`readOptionsOnce`): the caller's
 * `spawnClaudeCodeProcess` (a function, else none), and the options the SDK's own spawn would use.
 */
export function guardSpawn(top: Readonly<Record<string, unknown>>): SpawnGuard {
  const given = top.spawnClaudeCodeProcess;
  const caller = typeof given === "function" ? (given as (request: unknown) => unknown) : undefined;
  const host: HostParts = { stderr: top.stderr, onProcessSpawned: top.onProcessSpawned };
  const program = top.pathToClaudeCodeExecutable;
  const awaitInitialize = caller === undefined && Boolean(top.resume || top.continue) && !program;
  let refused: PlanAuthError | undefined;
  // A method, not an arrow function: SDK 0.3.331 calls it on its transport options, and the check reads the
  // `extraArgs` the SDK really used from that `this` (see SpawnContext).
  function start(this: unknown, request: unknown): unknown {
    let asked = request;
    if (awaitInitialize && typeof request === "object" && request !== null) {
      const r = request as Record<string, unknown>;
      asked = { command: r.command, args: withAwaitInitialize(r.args), cwd: r.cwd, env: r.env, signal: r.signal };
    }
    let checked: CheckedSpawn;
    try {
      checked = assertSpawnPlanAuth(asked, { sdkOptions: this, program });
    } catch (e) {
      if (e instanceof PlanAuthError) refused = e;
      throw e;
    }
    const { command, cwd, env, signal } = checked;
    if (caller === undefined) return spawnAsSdk(checked, host);
    return caller({ command, args: [...checked.args], cwd, env, signal });
  }
  return { spawn: start, refusal: () => refused };
}

/** The event the returned process reports as "exit": the child's exit, once its stderr has been read to the end. */
const EXIT_AFTER_STDERR = Symbol("exit after stderr drained");
/** SDK 0.3.331: how long after the child's exit the wait for its stderr to close ends. */
const STDERR_GRACE_MS = 200;

/**
 * What SDK 0.3.331 `ProcessTransport.spawnLocalProcess` does, with the checked request: the same spawn call,
 * `onProcessSpawned`, stderr decoded as UTF-8 and handed to the caller's `stderr` callback (always read, so the
 * child never blocks on a full pipe), "exit" reported after stderr has closed or the grace has passed, and the
 * same returned shape. The spawn options have no prototype, so nothing on `Object.prototype` (`shell`, `argv0`,
 * ...) reaches Node through them, and the env is Node's own copy of the checked names (envForNode).
 * Not copied: the SDK's `hostSpawn` hook (decision 59 f: always `child_process.spawn`), the SDK's own debug log,
 * and the stderr tail it adds to its exit error (both internal to it).
 */
function spawnAsSdk(o: CheckedSpawn, host: HostParts): SpawnedLike {
  const options = Object.assign(Object.create(null) as Record<string, unknown>, {
    cwd: o.cwd,
    stdio: ["pipe", "pipe", "pipe"],
    signal: o.signal,
    env: envForNode(o.env),
    windowsHide: true,
  });
  const began = performance.now();
  const child: ChildProcess = spawn(o.command, [...o.args], options as SpawnOptions);
  const spawnSyncMs = performance.now() - began;
  if (child.pid !== undefined && host.onProcessSpawned) {
    try {
      (host.onProcessSpawned as (pid: number, info: { spawnSyncMs: number }) => void)(child.pid, { spawnSyncMs });
    } catch {
      // as the SDK: a callback that throws does not stop the session
    }
  }
  const stderr = child.stderr as NonNullable<ChildProcess["stderr"]>;
  const forward = typeof host.stderr === "function" ? (host.stderr as (text: string) => void) : undefined;
  const decoder = new StringDecoder("utf8");
  let stderrClosed = false;
  let exited = false;
  let delivered = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  stderr.on("data", (chunk: Buffer) => {
    if (delivered) return;
    const text = decoder.write(chunk);
    forward?.(text);
  });
  stderr.on("error", () => {
    // a failed stderr read is not a failed session
  });
  const deliver = (): void => {
    if (delivered) return;
    delivered = true;
    if (grace !== undefined) clearTimeout(grace);
    child.emit(EXIT_AFTER_STDERR, child.exitCode, child.signalCode);
    if (typeof Reflect.get(stderr, "unref") === "function") (stderr as unknown as { unref(): void }).unref();
    else stderr.destroy();
  };
  stderr.once("close", () => {
    decoder.end();
    stderrClosed = true;
    if (exited) deliver();
  });
  child.once("exit", () => {
    exited = true;
    if (stderrClosed) deliver();
    else grace = setTimeout(deliver, STDERR_GRACE_MS);
  });
  const named = (event: string): string | symbol => (event === "exit" ? EXIT_AFTER_STDERR : event);
  const events: EventEmitter = child;
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    get killed() {
      return child.killed;
    },
    get exitCode() {
      return child.exitCode;
    },
    get signalCode() {
      return child.signalCode;
    },
    kill: child.kill.bind(child),
    on: (event, listener) => events.on(named(event), listener),
    once: (event, listener) => events.once(named(event), listener),
    off: (event, listener) => events.off(named(event), listener),
  };
}
