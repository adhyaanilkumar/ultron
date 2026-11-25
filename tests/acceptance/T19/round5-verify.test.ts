// T19 acceptance, round 5 (tester): probes against the round-5 fix (a key holding '=' counts under the name
// before its first '=', searching from index 1; win32 folds case after the cut).
// Ground truth is a real child process: each probe spawns `node -e` with the env, as the SDK's ProcessTransport
// hands `{...options.env}` to `child_process.spawn`. The rule: whenever the child sees a non-blank
// ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY, the guard must refuse. Refusing more than the child sees is allowed
// (fail closed); some probes also pin that the guard does not refuse shapes the child never sees.
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentDriver,
  assertPlanAuth,
  type DriverEvent,
  FakeDriver,
  PlanAuthError,
  SdkDriver,
  type SessionRequest,
  withPlanGuard,
} from "../../../src/session/index.js";
import { isolateSettings } from "../settings-isolation.js";

const TOKEN = "ANTHROPIC_AUTH_TOKEN";
const KEY = "ANTHROPIC_API_KEY";
const SECRET = "tok-T19-r5-secret";
const VARS = [TOKEN, KEY] as const;
const win = process.platform === "win32";
const NUL = String.fromCodePoint(0);
/** Windows-only probe: env names are case-insensitive only there (a plain `it`, so T26's token guard holds). */
function itWin(name: string, fn: () => void, timeout?: number): void {
  it(
    `${name}${win ? "" : " (Windows only: no-op here)"}`,
    () => {
      if (win) fn();
    },
    timeout,
  );
}
const saved = new Map<string, { had: boolean; value: string | undefined }>();

// Never read the owner's real ~/.claude or the repo's .claude/ (the guard reads settings since T21).
isolateSettings();

beforeEach(() => {
  for (const v of VARS) {
    saved.set(v, { had: Object.hasOwn(process.env, v), value: process.env[v] });
    delete process.env[v];
  }
});

afterEach(() => {
  for (const v of VARS) {
    const s = saved.get(v);
    if (s?.had && s.value !== undefined) process.env[v] = s.value;
    else delete process.env[v];
  }
  vi.restoreAllMocks();
});

function refused(env: unknown, allowApiKey?: boolean): boolean {
  try {
    assertPlanAuth({ env, ...(allowApiKey !== undefined ? { allowApiKey } : {}) });
    return false;
  } catch (e) {
    expect(e).toBeInstanceOf(PlanAuthError);
    expect((e as Error).message).not.toContain(SECRET);
    return true;
  }
}

type Seen = { token?: string; key?: string; throws?: string };

/** What a real child sees for TOKEN and KEY when spawned with `env`; `throws` when spawn refuses the env. */
function childSees(env: Record<string, unknown>): Seen {
  const base: Record<string, unknown> = { SystemRoot: process.env.SystemRoot ?? "", PATH: process.env.PATH ?? "" };
  for (const k in env) base[k] = env[k];
  let r: ReturnType<typeof spawnSync>;
  try {
    r = spawnSync(
      process.execPath,
      [
        "-e",
        "process.stdout.write(JSON.stringify({token: process.env.ANTHROPIC_AUTH_TOKEN, key: process.env.ANTHROPIC_API_KEY}))",
      ],
      { env: base as NodeJS.ProcessEnv, encoding: "utf8", windowsHide: true },
    );
  } catch (e) {
    return { throws: (e as { code?: string }).code ?? "error" };
  }
  if (r.status !== 0) throw new Error(`child failed: ${String(r.stderr)}`);
  return JSON.parse(String(r.stdout)) as Seen;
}

const seen = (s: Seen) => (s.token ?? "").trim() !== "" || (s.key ?? "").trim() !== "";

function req(options: Record<string, unknown> = {}): SessionRequest {
  return { key: "Hello.greet", prompt: "p", options };
}

async function settle(driver: AgentDriver, r: SessionRequest): Promise<{ events: DriverEvent[]; error?: unknown }> {
  const events: DriverEvent[] = [];
  try {
    for await (const e of driver.run(r)) events.push(e);
    return { events };
  } catch (error) {
    return { events, error };
  }
}

function stubQuery() {
  return vi.fn((_a: { prompt: unknown; options?: unknown }) =>
    (async function* () {
      yield { type: "result", subtype: "success", session_id: "s", num_turns: 1, total_cost_usd: 0, is_error: false };
    })(),
  );
}

const fake = () => new FakeDriver({ fixtures: { "Hello.greet": [[{ structured: { text: "hi" } }]] } });

/** Shapes whose child sees a non-blank billing variable: each must be refused. */
const childSeesIt: [string, Record<string, unknown>, Seen][] = [
  ["two '=' in a row", { [`${TOKEN}==`]: SECRET }, { token: `==${SECRET}` }],
  ["several '=' in the key", { [`${TOKEN}=a=b`]: SECRET }, { token: `a=b=${SECRET}` }],
  ["'=' in both key and value", { [`${TOKEN}=a`]: `b=${SECRET}` }, { token: `a=b=${SECRET}` }],
  ["'NAME=' with a blank value (child gets '=')", { [`${TOKEN}=`]: "" }, { token: "=" }],
  ["'NAME= ' with a whitespace value", { [`${TOKEN}= `]: " " }, { token: " = " }],
  ["'NAME=' with null (child gets '=null')", { [`${TOKEN}=`]: null }, { token: "=null" }],
  ["'NAME=' with a number", { [`${KEY}=`]: 0 }, { key: "=0" }],
  ["'NAME=<secret>' with a blank value", { [`${KEY}=${SECRET}`]: "" }, { key: `${SECRET}=` }],
];

describe("T19 round 5: keys holding '=' that the child reads as a billing variable are refused", () => {
  for (const [label, env, want] of childSeesIt) {
    it(label, () => {
      const got = childSees(env);
      if (want.token !== undefined) expect(got.token).toBe(want.token);
      if (want.key !== undefined) expect(got.key).toBe(want.key);
      expect(refused(env)).toBe(true);
    });
  }

  it("an inherited 'NAME=' key (Node's for...in copies it) is refused", () => {
    const env = Object.create({ [`${TOKEN}=`]: SECRET }) as Record<string, unknown>;
    expect(childSees(env).token).toBe(`=${SECRET}`);
    expect(refused(env)).toBe(true);
  });

  itWin("Windows: case variants with '=' are refused (lower, mixed, inherited)", () => {
    for (const env of [
      { "anthropic_auth_token=": SECRET },
      { "Anthropic_Api_Key=x": "" },
      { "anthropic_auth_token==": "" },
      Object.create({ "aNtHrOpIc_AuTh_ToKeN=a": "b" }) as Record<string, unknown>,
    ]) {
      expect(seen(childSees(env))).toBe(true);
      expect(refused(env)).toBe(true);
    }
  });
});

describe("T19 round 5: a later key overriding an earlier one after the cut", () => {
  const orders: [string, Record<string, unknown>][] = [
    ["blank exact, then 'NAME='", { [TOKEN]: "", [`${TOKEN}=`]: SECRET }],
    ["'NAME=', then blank exact", { [`${TOKEN}=`]: SECRET, [TOKEN]: "" }],
    ["'NAME=' undefined, then exact secret", { [`${TOKEN}=`]: undefined, [TOKEN]: SECRET }],
    ["exact secret, then 'NAME=' undefined", { [TOKEN]: SECRET, [`${TOKEN}=`]: undefined }],
    ["two cut keys, one blank-ish", { [`${KEY}=`]: "", [`${KEY}=x`]: "" }],
  ];
  for (const [label, env] of orders) {
    it(`${label}: the child's view and the guard agree (refused whenever the child sees it)`, () => {
      const r = refused(env);
      if (seen(childSees(env))) expect(r).toBe(true);
      // Every order holds a non-blank candidate, so the guard refuses all of them (fail closed).
      expect(r).toBe(true);
    });
  }

  itWin("Windows: blank lowercase exact plus uppercase 'NAME=' (child may keep the blank): refused", () => {
    const env = { anthropic_auth_token: "", [`${TOKEN}=`]: SECRET };
    expect(refused(env)).toBe(true);
  });

  it("'NAME=' undefined alone drops the pair: the child sees nothing and the guard proceeds", () => {
    const env = { [`${TOKEN}=`]: undefined };
    expect(seen(childSees(env))).toBe(false);
    expect(refused(env)).toBe(false);
  });
});

describe("T19 round 5: '=' in process.env and across sources", () => {
  it("process.env blank, options.env 'NAME=' set: refused", () => {
    process.env[TOKEN] = "";
    expect(refused({ [`${TOKEN}=`]: SECRET })).toBe(true);
  });

  it("process.env set, options.env 'NAME=' undefined or exact blank: still refused", () => {
    process.env[TOKEN] = SECRET;
    expect(refused({ [`${TOKEN}=`]: undefined })).toBe(true);
    expect(refused({ [TOKEN]: "" })).toBe(true);
  });

  itWin("Windows: writing a '=' key to process.env is a no-op, so neither the child nor the guard sees it", () => {
    for (const k of [`${TOKEN}=`, `${TOKEN}=x`, "anthropic_auth_token="]) {
      process.env[k] = SECRET;
      try {
        const r = spawnSync(
          process.execPath,
          ["-e", "process.stdout.write(String(process.env.ANTHROPIC_AUTH_TOKEN))"],
          {
            encoding: "utf8",
            windowsHide: true,
          },
        );
        expect(r.stdout).toBe("undefined");
        expect(refused(undefined)).toBe(false);
        expect(refused({})).toBe(false);
      } finally {
        delete process.env[k];
      }
    }
  });
});

describe("T19 round 5: names the child never reads as a billing variable", () => {
  const notSeen: [string, Record<string, unknown>][] = [
    ["key '='", { "=": SECRET }],
    ["key '=='", { "==": SECRET }],
    ["key '=NAME='", { [`=${TOKEN}=`]: SECRET }],
    ["key '=NAME'", { [`=${TOKEN}`]: SECRET }],
    ["key 'NAME =' (space before '=')", { [`${TOKEN} =`]: SECRET }],
    ["full-width equals sign", { [`${TOKEN}${String.fromCodePoint(0xff1d)}`]: SECRET }],
    ["newline before the name", { [`X\n${TOKEN}=`]: SECRET }],
  ];
  for (const [label, env] of notSeen) {
    it(`${label}: the child does not see it (refusing is optional)`, () => {
      expect(seen(childSees(env))).toBe(false);
      refused(env); // must not throw anything but PlanAuthError
    });
  }

  it("'=', '==' and '=NAME' are not over-refused", () => {
    expect(refused({ "=": SECRET })).toBe(false);
    expect(refused({ "==": SECRET })).toBe(false);
    expect(refused({ [`=${TOKEN}`]: SECRET })).toBe(false);
  });
});

describe("T19 round 5: NUL in a name or value: Node's spawn throws, so no child starts", () => {
  const shapes: [string, Record<string, unknown>][] = [
    ["NUL at the end of the name", { [`${TOKEN}${NUL}`]: SECRET }],
    ["NUL inside the name", { [`${TOKEN}${NUL}x`]: SECRET }],
    ["NUL before '='", { [`${TOKEN}${NUL}=`]: SECRET }],
    ["NUL in the value", { [TOKEN]: `${NUL}${SECRET}` }],
  ];
  for (const [label, env] of shapes) {
    it(label, () => {
      expect(childSees(env).throws).toBe("ERR_INVALID_ARG_VALUE");
      refused(env); // either answer is safe; it must not crash with another error
    });
  }
});

describe("T19 round 5: Windows case folding has no non-ASCII alias of a billing name", () => {
  itWin(
    "no BMP code point names the same variable as an ASCII letter, digit or '_' (so toUpperCase folding is enough)",
    () => {
      const targets = "ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
      const hits: string[] = [];
      for (let cp = 0x80; cp <= 0xffff; cp++) {
        if (cp >= 0xd800 && cp <= 0xdfff) continue;
        const c = String.fromCodePoint(cp);
        const name = `QZT19R5${c}`;
        process.env[name] = "1";
        try {
          for (const t of targets) {
            if (process.env[`QZT19R5${t}`] === "1" && c.toUpperCase() !== t) hits.push(`${cp.toString(16)}->${t}`);
          }
        } finally {
          delete process.env[name];
        }
      }
      expect(hits).toEqual([]);
    },
    60_000,
  );
});

describe("T19 round 5: drivers and the opt-out with '=' shapes", () => {
  const shapes: Record<string, unknown>[] = [
    { [`${TOKEN}==`]: SECRET },
    { [`${TOKEN}=a`]: `b=${SECRET}` },
    { [TOKEN]: "", [`${TOKEN}=`]: SECRET },
    { [`${KEY}=${SECRET}`]: "" },
    ...(win ? [{ "anthropic_auth_token=": SECRET }] : []),
  ];

  it("SdkDriver sends zero queries and withPlanGuard zero requests for each shape", async () => {
    for (const env of shapes) {
      const q = stubQuery();
      const r = await settle(new SdkDriver({ query: q as never }), req({ env }));
      expect(r.error).toBeInstanceOf(PlanAuthError);
      expect(q).not.toHaveBeenCalled();
      const g = await settle(withPlanGuard(fake()), req({ env }));
      expect(g.error).toBeInstanceOf(PlanAuthError);
      expect(g.events).toHaveLength(0);
    }
  });

  it("allowApiKey: true proceeds for each shape; truthy non-true values do not opt out", async () => {
    for (const env of shapes) {
      expect(refused(env, true)).toBe(false);
      const q = stubQuery();
      expect(
        (await settle(new SdkDriver({ allowApiKey: true, query: q as never }), req({ env }))).error,
      ).toBeUndefined();
      expect(q).toHaveBeenCalledTimes(1);
      for (const v of ["true", 1, {}]) expect(refused(env, v as never)).toBe(true);
    }
  });

  it("allowApiKey: false behaves like no opt-out", () => {
    for (const env of shapes) expect(refused(env, false)).toBe(true);
  });
});
