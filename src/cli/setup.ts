// T35 first-run checks: Node older than MIN_NODE, a billing variable, no `claude` program, no plan login. Each problem is
// two plain lines (the problem, then one line of advice) with no internal terms and never a value: not a key, not
// an account detail. The login is read from `claude auth status --json`, and only its `loggedIn` and `authMethod`
// fields and the exit code are looked at. Where and when main runs them: sdlc/v0/tasks/T35/plan.md.
import { type SpawnOptions, spawn, spawnSync } from "node:child_process";
import type { ClassIR, ProgramIR } from "../compiler/index.js";
import { cmdLine, killTree, resolveExecutable, systemExe } from "../runtime/exec.js";
import { BILLING_VARS, effectiveChildEnv, PROVIDER_SWITCH_VARS, planAuthVarsSet } from "../session/plan-guard.js";

/** Two lines: the problem, then one line of advice. */
export type Problem = readonly [string, string];

/**
 * The oldest Node ultron runs on (T39, owner 2026-11-28): langium 4.4.2 needs `^22.22.2 || ^24.15.0 || >=26` and
 * its parser calls Object.groupBy, so Node 20 fails every parse. Keep in step with package.json `engines.node`.
 */
export const MIN_NODE: readonly [number, number, number] = [22, 22, 2];
const MIN_NODE_TEXT = MIN_NODE.join(".");
/** `claude auth status` gets this long before ultron gives up (the whole check stays well under 30 s). */
export const LOGIN_TIMEOUT_MS = 20_000;
/** Bytes of the status output kept; the status is a few hundred bytes. */
const MAX_STATUS_BYTES = 64 * 1024;
/** How long a hung `claude` gets to die after the timeout before ultron answers anyway. */
const KILL_WAIT_MS = 3_000;

// ---------------------------------------------------------------- Node

/** True when `[major, minor, patch]` is MIN_NODE or later. */
function atLeastMin(v: readonly number[]): boolean {
  for (let i = 0; i < MIN_NODE.length; i++) {
    const a = v[i] ?? 0;
    const b = MIN_NODE[i] as number;
    if (a !== b) return a > b;
  }
  return true;
}

/**
 * The plain two-line message when `version` (like `v18.19.0`) is older than MIN_NODE (compared by major, minor
 * and patch; a missing minor or patch reads as 0, a suffix like `-pre` is ignored), else undefined.
 */
export function checkNodeVersion(version: string): string | undefined {
  const bare = String(version).trim().replace(/^v/i, "");
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(bare);
  if (m && atLeastMin([Number(m[1]), Number(m[2]), Number(m[3] ?? 0)])) return undefined;
  const shown = /^[0-9A-Za-z.+-]{1,40}$/.test(bare) ? `Node ${bare}` : "a Node whose version ultron cannot read";
  return [
    `ultron needs Node ${MIN_NODE_TEXT} or newer, but this is ${shown}.`,
    "Install a newer Node (the LTS from https://nodejs.org, or nvm install 22), then run ultron again.",
  ].join("\n");
}

// ---------------------------------------------------------------- billing variables

/**
 * How a provider switch reads. Claude Code reads a switch as on only when its value, lower-cased and trimmed, is
 * 1, true, yes or on (the bundled CLI's one truthy reader; see plan.md, round 2). "unclear" is every value that
 * is neither that nor clearly off: ultron refuses it instead of guessing.
 */
export type SwitchState = "on" | "off" | "unclear";

const SWITCH_ON: readonly string[] = ["1", "true", "yes", "on"];
const SWITCH_OFF: readonly string[] = ["0", "false", "no", "off", ""];

/** Reads one value of a provider switch: the CLI's own normalisation (lower-case, then trim), then the lists. */
export function readSwitch(value: string): SwitchState {
  const v = String(value).toLowerCase().trim();
  if (SWITCH_ON.includes(v)) return "on";
  return SWITCH_OFF.includes(v) ? "off" : "unclear";
}

/** What the billing check found. Names only, never values. */
export interface BillingVars {
  /** In BILLING_VARS order: the credential variables that are set and the provider switches that are on. */
  set: string[];
  /** The provider switches whose value is neither on nor off. */
  unclear: string[];
}

/**
 * The billing variables that stand in the way of a plan-billed run, in the env a session would see: `process.env`
 * overlaid by `sessionEnv` (plan-guard's effectiveChildEnv; win32 folds names to upper case).
 * - A credential (PLAN_AUTH_VARS) is set when non-blank, whatever it says: the session guard's own predicate.
 * - A provider switch (PROVIDER_SWITCH_VARS) is a boolean (readSwitch). With several candidate values it is on
 *   when any is on, else unclear when any is unclear, else off.
 * - On the fake driver no Claude Code program starts, so a switch cannot bill and is not looked at: the check is
 *   exactly the session guard's (what the fake driver refused before this check existed).
 */
export function billingVars(sessionEnv: unknown, platform: NodeJS.Platform, driver: "sdk" | "fake"): BillingVars {
  const credentials = planAuthVarsSet(sessionEnv, platform);
  if (driver === "fake") return { set: credentials, unclear: [] };
  const env = effectiveChildEnv(sessionEnv, platform);
  const fold = platform === "win32" ? (n: string) => n.toUpperCase() : (n: string) => n;
  const state = new Map<string, SwitchState>();
  for (const name of PROVIDER_SWITCH_VARS) {
    const states = (env.get(fold(name)) ?? []).map(readSwitch);
    state.set(name, states.includes("on") ? "on" : states.includes("unclear") ? "unclear" : "off");
  }
  return {
    set: BILLING_VARS.filter((n) => credentials.includes(n) || state.get(n) === "on"),
    unclear: PROVIDER_SWITCH_VARS.filter((n) => state.get(n) === "unclear"),
  };
}

const SWITCH_VALUES = "(on is 1, true, yes or on; off is 0, false, no or off)";

/**
 * The message for the `set` names and the `unclear` switches (keeps T16's sentence), or undefined when there are
 * none. An unclear switch alone "could" bill; anything set "would".
 */
export function billingProblem(set: readonly string[], unclear: readonly string[] = []): Problem | undefined {
  const names = [...set, ...unclear];
  if (names.length === 0) return undefined;
  const clauses: string[] = [];
  if (set.length > 0) clauses.push(`${set.join(" and ")} ${set.length === 1 ? "is" : "are"} set`);
  if (unclear.length > 0) {
    const has = unclear.length === 1 ? "has a value" : "have values";
    clauses.push(`${unclear.join(" and ")} ${has} ultron does not understand ${SWITCH_VALUES}`);
  }
  const it = names.length === 1 ? "it" : "them";
  const sh = names.map((n) => `unset ${n}`).join("; ");
  const ps = names.map((n) => `Remove-Item Env:${n}`).join("; ");
  return [
    `${clauses.join(", and ")}, so this run ${set.length > 0 ? "would" : "could"} bill per call instead of using your Claude plan.`,
    `Unset ${it} to use your Claude plan, or pass --allow-api-key. To unset ${it}: ${sh} (bash, zsh) or ${ps} (PowerShell).`,
  ];
}

// ---------------------------------------------------------------- the login

/** What `claude auth status --json` said, as far as ultron needs to know. */
export type LoginState = "plan" | "api_key" | "cloud" | "other" | "logged-out" | "unreadable";

/** The result of running the login probe. */
export type LoginProbe =
  | { kind: "missing" }
  | { kind: "timeout" }
  | { kind: "failed" }
  | { kind: "exited"; code: number | null; stdout: string };

export interface ProbeOptions {
  /** The env the CLI was given (PATH is looked up here, and the probe runs with it). */
  env: Record<string, string | undefined>;
  /** The project root, where the run would start its sessions. */
  cwd: string;
  timeoutMs: number;
}

/** The login probe (`CliDeps.probeLogin`); the default is probeClaudeLogin. */
export type LoginProbeFn = (o: ProbeOptions) => Promise<LoginProbe>;

const BOM = String.fromCodePoint(0xfeff);

function own(o: object, key: string): unknown {
  return Object.hasOwn(o, key) ? (o as Record<string, unknown>)[key] : undefined;
}

/**
 * Reads the status JSON: a plain object with a boolean `loggedIn` and a string `authMethod` at the top level, else
 * "unreadable". A repeated key counts with its last value (as JSON.parse reads it). Not logged in, the method
 * `none`, or a non-zero exit is "logged-out"; `claude.ai` is the plan login.
 */
export function readLoginStatus(stdout: string, code: number | null): LoginState {
  let v: unknown;
  try {
    v = JSON.parse(
      String(stdout)
        .replace(new RegExp(`^${BOM}`), "")
        .trim(),
    );
  } catch {
    return "unreadable";
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return "unreadable";
  const loggedIn = own(v, "loggedIn");
  const method = own(v, "authMethod");
  if (typeof loggedIn !== "boolean" || typeof method !== "string") return "unreadable";
  if (!loggedIn || method === "none" || code !== 0) return "logged-out";
  if (method === "claude.ai") return "plan";
  if (method === "api_key") return "api_key";
  if (method === "third_party") return "cloud";
  return "other";
}

const NOT_PLAN: Record<"api_key" | "cloud" | "other", string> = {
  api_key: "an API key",
  cloud: "a cloud provider account",
  other: "a login ultron does not know",
};

const ASK_STATUS = "Run claude auth status yourself to see what is wrong, then run ultron again.";

/** The message for a probe result, or undefined when the run may go on. Never quotes the status output. */
export function loginProblem(probe: LoginProbe, allowApiKey: boolean): Problem | undefined {
  switch (probe.kind) {
    case "missing":
      return [
        "Claude Code (the claude program) was not found on PATH.",
        "Install it with: npm install -g @anthropic-ai/claude-code, log in by running claude, then run ultron again.",
      ];
    case "timeout":
      return [
        `Claude Code did not answer claude auth status within ${LOGIN_TIMEOUT_MS / 1000} seconds, so ultron could not read the login status.`,
        ASK_STATUS,
      ];
    case "failed":
      return ["ultron could not read the login status from claude auth status.", ASK_STATUS];
    case "exited": {
      const state = readLoginStatus(probe.stdout, probe.code);
      if (state === "plan") return undefined;
      if (state === "unreadable")
        return ["ultron could not read the login status from claude auth status.", ASK_STATUS];
      if (state === "logged-out") {
        return [
          "Claude Code is not logged in.",
          "Start claude and type /login to log in with your Claude plan, then run ultron again.",
        ];
      }
      if (allowApiKey) return undefined;
      return [
        `Claude Code is logged in with ${NOT_PLAN[state]}, not with a Claude plan.`,
        "Start claude and type /login to log in with your Claude plan, or pass --allow-api-key to bill per call.",
      ];
    }
  }
}

/**
 * The default probe: finds `claude` on the PATH of `env` (PATHEXT on Windows), then runs
 * `claude auth status --json` in `cwd` with `env`, stdin and stderr ignored, and kills its process tree after
 * `timeoutMs`. A .cmd/.bat runs through cmd.exe (exec.ts's quoting; a path it cannot quote safely is "failed").
 */
export function probeClaudeLogin(o: ProbeOptions): Promise<LoginProbe> {
  const env = { ...o.env } as NodeJS.ProcessEnv;
  const exe = resolveExecutable("claude", o.cwd, env);
  if (exe === undefined) return Promise.resolve({ kind: "missing" });
  const args = ["auth", "status", "--json"];
  return new Promise((done) => {
    let settled = false;
    const finish = (r: LoginProbe) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unguard();
      done(r);
    };
    // The probe dies with ultron. On POSIX it leads its own process group, so a terminal's Ctrl+C (or a kill of
    // ultron) does not reach it: until it answers, a signal or an exit of this process kills that group first.
    // A signal is then passed on (re-raised) unless someone else also listens for it. All of it is synchronous.
    //
    // POSIX: the group, not the leader, is what gets killed, whatever the leader's exit state. A claude that has
    // already exited can leave a child that still holds the probe's stdout (so the probe has not answered); that
    // child is still in the group, and the group id (the leader's pid) stays taken while any member lives. An
    // empty group answers ESRCH. Only called while the probe is unsettled, or at the moment it settles.
    const killGroup = () => {
      const pid = child?.pid;
      if (typeof pid !== "number" || process.platform === "win32") return;
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // no member left
      }
    };
    const killNow = () => {
      if (process.platform !== "win32") return killGroup();
      const pid = child?.pid;
      if (typeof pid !== "number" || child.exitCode !== null || child.signalCode !== null) return;
      try {
        // taskkill /T also ends what a .cmd shim started; child.kill() would end only its cmd.exe.
        spawnSync(systemExe("taskkill.exe"), ["/T", "/F", "/PID", String(pid)], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        // already gone
      }
    };
    const SIGNALS = process.platform === "win32" ? [] : (["SIGINT", "SIGTERM", "SIGHUP"] as const);
    const onSignal = (sig: NodeJS.Signals) => {
      killNow();
      unguard();
      if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
    };
    const unguard = () => {
      process.removeListener("exit", killNow);
      for (const sig of SIGNALS) process.removeListener(sig, onSignal);
    };
    let child: ReturnType<typeof spawn>;
    try {
      const common: SpawnOptions = { cwd: o.cwd, env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true };
      child =
        process.platform === "win32" && /\.(cmd|bat)$/i.test(exe)
          ? spawn(comspec(env), [cmdLine(exe, args)], { ...common, windowsVerbatimArguments: true })
          : // On POSIX the probe leads its own process group (as exec.ts does), so killTree's group kill also
            // reaches anything a hung claude started; Windows kills the tree with taskkill /T instead.
            spawn(exe, args, { ...common, shell: false, detached: process.platform !== "win32" });
    } catch {
      return done({ kind: "failed" });
    }
    process.once("exit", killNow);
    for (const sig of SIGNALS) process.on(sig, onSignal);
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout?.on("data", (b: Buffer) => {
      if (size >= MAX_STATUS_BYTES) return;
      chunks.push(b);
      size += b.length;
    });
    // On a hang the whole tree is killed (a .cmd shim's cmd.exe and the program it started) before the answer, so
    // nothing ultron started outlives the check; the kill itself gets at most KILL_WAIT_MS.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.stdout?.destroy();
      const kill =
        typeof child.pid === "number" ? killTree(child.pid, []) : Promise.resolve(void child.kill("SIGKILL"));
      const cap = new Promise<void>((r) => setTimeout(r, KILL_WAIT_MS).unref());
      void Promise.race([kill, cap]).then(() => finish({ kind: "timeout" }));
    }, o.timeoutMs);
    child.on("error", () => {
      unguard();
      if (!timedOut) finish({ kind: "failed" });
    });
    child.on("close", (code) => {
      unguard();
      if (timedOut) return;
      // Same rule as the timeout and the signal paths: nothing the probe started outlives its answer. A child
      // that closed its stdout but stayed in the group ends here (POSIX; Windows finds a tree only by a living
      // root pid, and that root has just exited).
      killGroup();
      finish({ kind: "exited", code, stdout: Buffer.concat(chunks).subarray(0, MAX_STATUS_BYTES).toString("utf8") });
    });
  });
}

function comspec(env: NodeJS.ProcessEnv): string {
  const find = (name: string) => Object.keys(env).find((k) => k.toUpperCase() === name);
  const cs = find("COMSPEC");
  if (cs !== undefined && env[cs]) return env[cs] as string;
  const root = find("SYSTEMROOT");
  return `${root !== undefined && env[root] ? env[root] : "C:\\Windows"}\\System32\\cmd.exe`;
}

// ---------------------------------------------------------------- can the program start a session?

/** Every `new <Class>` name in `node` (any depth of the program IR). */
function newClasses(node: unknown, out: Set<string>, seen = new Set<unknown>()): Set<string> {
  if (typeof node !== "object" || node === null || seen.has(node)) return out;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const x of node) newClasses(x, out, seen);
    return out;
  }
  const rec = node as Record<string, unknown>;
  if (rec.kind === "new" && typeof rec.class === "string") out.add(rec.class);
  for (const v of Object.values(rec)) newClasses(v, out, seen);
  return out;
}

/** True when an object of `c` can start a session: a constructor with a prompt, or a method that is not native. */
function startsSession(c: ClassIR): boolean {
  if (c.constructors.some((k) => typeof k.prompt === "string")) return true;
  return Object.values(c.methods).some((m) => !m.native && !m.abstract);
}

/**
 * True when running `program` can start a session: some class it creates (each `new C` in its body and its fns;
 * `C` through the program's binds and then `binds`; an interface or abstract name counts every class that
 * implements or extends it) has a prompted constructor or a method that is neither native nor abstract.
 */
export function canStartSession(
  program: ProgramIR,
  classes: Record<string, ClassIR>,
  binds: Record<string, string>,
): boolean {
  const bound = new Map<string, string>();
  for (const b of program.binds ?? []) bound.set(b.interface, b.class);
  for (const [i, c] of Object.entries(binds ?? {})) bound.set(i, c);
  const all = Object.values(classes);
  const byName = (n: string): ClassIR | undefined => (Object.hasOwn(classes, n) ? classes[n] : undefined);
  for (const name of newClasses([program.body, program.fns], new Set())) {
    const target = bound.get(name) ?? name;
    const c = byName(target);
    const candidates =
      c && !c.abstract ? [c] : all.filter((k) => k.implements.includes(target) || k.chain.includes(target));
    if (candidates.some(startsSession)) return true;
  }
  return false;
}
