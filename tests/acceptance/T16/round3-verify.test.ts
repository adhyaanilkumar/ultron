// T16 round 3 verification (independent tester), after the developer's 38bb744. End to end through `ultron run`:
// per-module packages reach object.json and the path guard, so `protected` is Java-like across modules
// (decision 19). The test's driver passes a Read through the real PreToolUse hooks the CLI's SessionManager built.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { DriverEvent, SessionRequest } from "../../../src/session/index.js";
import { type HookCallbackMatcherLike, runPreToolUse } from "../../../src/session/index.js";
import { finish, loadCli, makeProject, type Project, RecordingDriver, resultOf, sink } from "./helpers.js";

const T = 90_000;
let p: Project | undefined;
afterEach(() => {
  p?.cleanup();
  p = undefined;
});

const LIB = `package lib
type Seen {
  allowed: bool
}
agent Keeper {
  model: "haiku"
  tools: ["Read", "Write"]
  prompt: """You keep notes."""
  protected state notes: markdown at "notes.md"
}
agent Peer {
  model: "haiku"
  tools: ["Read"]
  prompt: """You are in the same package."""
  peek() -> Seen """Read the keeper's notes."""
}
`;

const MAIN = `package app
import "lib/lib.vis"
agent Outsider {
  model: "haiku"
  tools: ["Read"]
  prompt: """You are in another package."""
  peek() -> Seen """Read the keeper's notes."""
}
agent AppHeir extends Keeper {
  peek() -> Seen """Read the keeper's notes."""
}
program P() {
  let k = new Keeper() as "k1"
  let o = new Outsider()
  let pe = new Peer()
  let h = new AppHeir()
  return { outsider: o.peek(), peer: pe.peek(), heir: h.peek() }
}
`;

/** A step that tries to Read Keeper k1's protected notes through the session's real hooks. */
function readsKeeperNotes(root: string, seen: Record<string, string>) {
  return async function* (req: SessionRequest): AsyncIterable<DriverEvent> {
    const hooks = (req.options.hooks as { PreToolUse?: HookCallbackMatcherLike[] } | undefined)?.PreToolUse;
    const target = join(root, ".agents", "Keeper", "k1", "protected", "notes.md");
    const d = await runPreToolUse(hooks, {
      tool_name: "Read",
      tool_input: { file_path: target },
      tool_use_id: `t-${req.key}`,
      session_id: `s-${req.key}`,
      cwd: typeof req.options.cwd === "string" ? req.options.cwd : root,
    });
    seen[req.key] = `${d.decision}${d.reason ? `: ${d.reason}` : ""}`;
    yield* finish({ allowed: d.decision !== "deny" }, `s-${req.key}`)(req);
  };
}

describe("r3: protected access per package, end to end through ultron run", () => {
  it(
    "app's Outsider is denied lib's protected state; lib's Peer and a subclass in app may read it",
    async () => {
      p = makeProject();
      const proj = p;
      proj.write("lib/lib.vis", LIB);
      const file = proj.write("main.vis", MAIN);
      const seen: Record<string, string> = {};
      const step = readsKeeperNotes(proj.root, seen);
      const driver = new RecordingDriver({ "Outsider.peek": [step], "Peer.peek": [step], "AppHeir.peek": [step] });
      const api = await loadCli();
      const out = sink();
      const err = sink();
      const code = await api.main(
        ["run", file],
        { stdout: out, stderr: err, stdin: Readable.from([]), cwd: proj.root, env: {} },
        { sdkDriver: () => driver },
      );
      const shown = `exit ${code}\n${out.text()}\n${err.text()}\n${JSON.stringify(seen, null, 2)}`;
      expect(code, shown).toBe(0);
      const keeper = JSON.parse(
        readFileSync(join(proj.root, ".agents", "Keeper", "k1", "object.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(JSON.stringify(keeper), "object.json records the module's own package").toContain('"lib"');
      expect(seen["Outsider.peek"], shown).toMatch(/^deny/);
      expect(seen["Peer.peek"], shown).toBe("allow");
      expect(seen["AppHeir.peek"], shown).toBe("allow");
      expect(resultOf(out.text())).toEqual({
        outsider: { allowed: false },
        peer: { allowed: true },
        heir: { allowed: true },
      });
    },
    T,
  );
});
