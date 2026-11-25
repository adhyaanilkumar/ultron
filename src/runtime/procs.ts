// runtime/procs (spec decision 41, T25): one OS process listing (pid, parent pid, start time) shared by the lock
// owner check (objects.ts) and the tree-kill snapshot (exec.ts). Windows: a Toolhelp32 snapshot (C# through
// PowerShell Add-Type); POSIX: `ps`. No shell, git or network here.
import { spawn } from "node:child_process";
import { join } from "node:path";

export interface ProcInfo {
  pid: number;
  ppid: number;
  /** OS start time, ms since the epoch; 0 when the OS does not say. */
  startMs: number;
}

const QUERY_TIMEOUT_MS = 20_000;

function systemRoot(): string {
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === "SYSTEMROOT");
  return (key !== undefined ? process.env[key] : undefined) ?? "C:\\Windows";
}

function capture(file: string, args: string[]): Promise<string> {
  return new Promise((done) => {
    let out = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(out);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, shell: false });
    } catch {
      done("");
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish();
    }, QUERY_TIMEOUT_MS);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (s: string) => {
      out += s;
    });
    child.on("error", finish);
    child.on("close", finish);
  });
}

/**
 * C# run through PowerShell `Add-Type`: one Toolhelp32 snapshot (a point-in-time list of pid and parent pid)
 * plus `GetProcessTimes` for each start time. Much faster than a cold CIM query (about 0.4 s against 2 s), so
 * an aborted command's tree is killed quickly. `List(0)` lists all; `List(n)` only pid n, when it is alive.
 * Each line: `<pid> <ppid> <start ms since epoch, 0 if unknown>`.
 */
const TOOLHELP_CS = `using System;
using System.Runtime.InteropServices;
using System.Text;
public static class UltronProcs {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct PE {
    public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID;
    public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase;
    public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
  }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint f, uint p);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr h, ref PE e);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr h, ref PE e);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long c, out long e, out long k, out long u);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  static long Start(uint pid, bool needAlive) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return needAlive ? -1 : 0;
    try {
      uint code;
      if (needAlive && (!GetExitCodeProcess(h, out code) || code != 259)) return -1;
      long c, e, k, u;
      if (!GetProcessTimes(h, out c, out e, out k, out u) || c <= 0) return 0;
      return (c - 116444736000000000L) / 10000L;
    } finally { CloseHandle(h); }
  }
  public static string List(uint only) {
    StringBuilder sb = new StringBuilder();
    if (only != 0) {
      long s = Start(only, true);
      if (s > 0) sb.Append(only).Append(' ').Append(0).Append(' ').Append(s).AppendLine();
      return sb.ToString();
    }
    IntPtr h = CreateToolhelp32Snapshot(2, 0);
    if (h == IntPtr.Zero || h == new IntPtr(-1)) return "";
    try {
      PE e = new PE();
      e.dwSize = (uint)Marshal.SizeOf(typeof(PE));
      if (Process32FirstW(h, ref e)) {
        do {
          sb.Append(e.th32ProcessID).Append(' ').Append(e.th32ParentProcessID).Append(' ')
            .Append(Start(e.th32ProcessID, false)).AppendLine();
        } while (Process32NextW(h, ref e));
      }
    } finally { CloseHandle(h); }
    return sb.ToString();
  }
}`;

const NL = String.fromCodePoint(0x0a);

/** powershell.exe args that load the C# helper, then run `tail` (PowerShell lines). */
function windowsArgs(tail: string[]): { ps: string; args: string[] } {
  const ps = join(systemRoot(), "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = ["Add-Type -TypeDefinition @'", TOOLHELP_CS, "'@", ...tail].join(NL);
  // -EncodedCommand (UTF-16LE base64): the C# source needs no command-line quoting at all.
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return { ps, args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded] };
}

function windowsQuery(only?: number): Promise<string> {
  const { ps, args } = windowsArgs([`[UltronProcs]::List(${only ?? 0})`]);
  return capture(ps, args);
}

const READY = "ultron-procs-ready";
const END = "ultron-procs-end";

/** The shared helper closes after this long with no command using it. */
export const HELPER_IDLE_MS = 2_000;

type Unrefable = { unref?: () => void };

/**
 * A process-list helper (Windows), so a snapshot taken when an abort fires costs milliseconds instead of a
 * PowerShell start and an `Add-Type` compile. It loads the C# helper, prints a ready line, then prints one
 * listing per stdin line until stdin closes. It is unref'd (never keeps this process alive) and dies with it:
 * when this process exits or crashes, its stdin closes and its read loop ends. POSIX needs none (`ps` is fast).
 * Use the one shared instance through `acquireSnapshotHelper` / `releaseSnapshotHelper` (round 2: about 80 MB
 * each, so never one per command).
 */
export class SnapshotHelper {
  private child: ReturnType<typeof spawn> | undefined;
  private out = "";
  private isReady = false;
  private pending: { promise: Promise<ProcInfo[]>; resolve: (l: ProcInfo[]) => void } | undefined;

  constructor() {
    if (process.platform !== "win32") return;
    const { ps, args } = windowsArgs([
      `[Console]::Out.WriteLine('${READY}')`,
      "while ($null -ne ($line = [Console]::In.ReadLine())) {",
      `  [Console]::Out.Write([UltronProcs]::List(0)); [Console]::Out.WriteLine('${END}')`,
      "}",
    ]);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(ps, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, shell: false });
    } catch {
      return;
    }
    this.child = child;
    child.unref();
    (child.stdin as unknown as Unrefable | null)?.unref?.();
    (child.stdout as unknown as Unrefable | null)?.unref?.();
    child.on("error", () => this.close());
    child.stdin?.on("error", () => {});
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (s: string) => {
      this.out += s;
      if (!this.isReady && this.out.includes(READY)) {
        this.isReady = true;
        this.out = this.out.slice(this.out.indexOf(READY) + READY.length);
      }
      const at = this.out.indexOf(END);
      if (this.isReady && this.pending && at >= 0) {
        const p = this.pending;
        this.pending = undefined;
        const text = this.out.slice(0, at);
        this.out = this.out.slice(at + END.length);
        p.resolve(parseWindows(text));
      }
    });
    child.on("close", () => {
      this.child = undefined;
      this.isReady = false;
      const p = this.pending;
      this.pending = undefined;
      p?.resolve([]);
    });
  }

  /** True once the helper is loaded and waiting (a snapshot now takes milliseconds). */
  get ready(): boolean {
    return this.isReady && this.child !== undefined;
  }

  /** True once the helper process is gone or closing. */
  get closed(): boolean {
    return this.child === undefined;
  }

  /**
   * One listing taken now; calls made while one is in flight share it. `[]` when the helper is not ready,
   * fails, or takes longer than `ms` (the helper is then closed).
   */
  take(ms = 5_000): Promise<ProcInfo[]> {
    if (this.pending) return this.pending.promise;
    if (!this.ready || !this.child?.stdin) return Promise.resolve([]);
    let resolve: (l: ProcInfo[]) => void = () => {};
    const promise = new Promise<ProcInfo[]>((r) => {
      resolve = r;
    });
    const timer = setTimeout(() => {
      if (this.pending?.promise !== promise) return;
      this.pending = undefined;
      resolve([]);
      this.close();
    }, ms);
    timer.unref();
    this.pending = {
      promise,
      resolve: (l) => {
        clearTimeout(timer);
        resolve(l);
      },
    };
    this.child.stdin.write(`go${NL}`);
    return promise;
  }

  close(): void {
    const c = this.child;
    this.child = undefined;
    this.isReady = false;
    if (!c) return;
    c.stdin?.end();
    if (c.exitCode === null) setTimeout(() => c.kill(), 2_000).unref();
  }
}

let shared: SnapshotHelper | undefined;
let users = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

/** The process-wide helper, started on first use; pair each call with `releaseSnapshotHelper()`. */
export function acquireSnapshotHelper(): SnapshotHelper {
  users++;
  if (idleTimer !== undefined) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  if (!shared || shared.closed) shared = new SnapshotHelper();
  return shared;
}

/** Gives one use back; with no users left the helper closes after HELPER_IDLE_MS. */
export function releaseSnapshotHelper(): void {
  users = Math.max(0, users - 1);
  if (users > 0 || idleTimer !== undefined) return;
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    if (users > 0) return;
    shared?.close();
    shared = undefined;
  }, HELPER_IDLE_MS);
  idleTimer.unref();
}

function parseWindows(text: string): ProcInfo[] {
  const out: ProcInfo[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [a, b, c] = line.trim().split(/\s+/).map(Number);
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) continue;
    out.push({ pid: a as number, ppid: b as number, startMs: Number.isFinite(c) ? (c as number) : 0 });
  }
  return out;
}

function parsePosix(text: string): ProcInfo[] {
  const out: ProcInfo[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const t = Date.parse(m[3] ?? "");
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), startMs: Number.isFinite(t) ? t : 0 });
  }
  return out;
}

/** Every process the OS lists, or only `pid` when given. An empty list when the query fails. */
export async function listProcesses(pid?: number): Promise<ProcInfo[]> {
  if (pid !== undefined && (!Number.isSafeInteger(pid) || pid <= 0)) return [];
  if (process.platform === "win32") return parseWindows(await windowsQuery(pid));
  const args = pid !== undefined ? ["-o", "pid=,ppid=,lstart=", "-p", String(pid)] : ["-A", "-o", "pid=,ppid=,lstart="];
  return parsePosix(await capture("ps", args));
}

/** The OS start time of a live process (ms since the epoch), or undefined when no such process exists. */
export async function processStartTime(pid: number): Promise<number | undefined> {
  const hit = (await listProcesses(pid)).find((p) => p.pid === pid);
  return hit && hit.startMs > 0 ? hit.startMs : undefined;
}

/**
 * Every live descendant of `pid` (not `pid` itself), walked by parent pid in one listing. A "child" that
 * started before its parent is a reused pid, not a child, so it is skipped (no false edges, no cycles).
 */
export function descendantsIn(list: ProcInfo[], pid: number): number[] {
  const byParent = new Map<number, ProcInfo[]>();
  const byPid = new Map<number, ProcInfo>();
  for (const p of list) {
    byPid.set(p.pid, p);
    if (p.pid === p.ppid) continue;
    const kids = byParent.get(p.ppid) ?? [];
    kids.push(p);
    byParent.set(p.ppid, kids);
  }
  const out: number[] = [];
  const seen = new Set<number>([pid]);
  const stack = [pid];
  while (stack.length > 0) {
    const parent = stack.pop() as number;
    const parentStart = byPid.get(parent)?.startMs ?? 0;
    for (const k of byParent.get(parent) ?? []) {
      if (seen.has(k.pid)) continue;
      if (parentStart > 0 && k.startMs > 0 && k.startMs < parentStart) continue;
      seen.add(k.pid);
      out.push(k.pid);
      stack.push(k.pid);
    }
  }
  return out;
}
