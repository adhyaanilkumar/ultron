// T08 acceptance tests: doc validator PreToolUse hook (spec 4 "State" row, 6.2 "Datatypes" row).
// Assumed API and SDK shapes: see helpers.ts. Written by the independent tester before any code exists.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  edit,
  expectAllowed,
  expectDenied,
  factory,
  type Matcher,
  makeWorld,
  run,
  schemas,
  VALID_SPEC,
  validator,
  type World,
  write,
} from "./helpers.js";

let w: World;
let v: Matcher[];
beforeEach(() => {
  w = makeWorld();
  v = validator(w);
});

const BOM = String.fromCharCode(0xfeff);
const spec = (fm: string, body = "# Body\n") => `---\n${fm}---\n${body}`;

describe("T08 API shape", () => {
  it("createDocValidator returns PreToolUse matchers that fail closed (onFailure: block)", () => {
    for (const m of v) expect(m.onFailure).toBe("block");
  });
});

describe("T08 Write of a doc state file (6.2 Datatypes row)", () => {
  it("valid frontmatter -> allowed", async () => {
    expectAllowed(await run(v, "Write", write(w.spec, VALID_SPEC), w.dir));
  });

  it("missing required field -> denied with the Ajv error text", async () => {
    const d = await run(v, "Write", write(w.spec, spec("title: T\nowners: [a]\n")), w.dir);
    expectDenied(d, "must have required property 'status'");
  });

  it("extra field -> denied, naming the property", async () => {
    const d = await run(v, "Write", write(w.spec, spec("title: T\nstatus: draft\nowners: [a]\ncolour: red\n")), w.dir);
    expectDenied(d, "must NOT have additional properties", "colour");
  });

  it("wrong-typed field -> denied with message and instance path", async () => {
    const d = await run(v, "Write", write(w.spec, spec("title: 42\nstatus: draft\nowners: [a]\n")), w.dir);
    expectDenied(d, "must be string", "/title");
  });

  it("enum value outside the enum -> denied", async () => {
    const d = await run(v, "Write", write(w.spec, spec("title: T\nstatus: bogus\nowners: [a]\n")), w.dir);
    expectDenied(d, "must be equal to one of the allowed values");
  });

  it("wrong-typed list item -> denied", async () => {
    const d = await run(v, "Write", write(w.spec, spec("title: T\nstatus: draft\nowners: [1]\n")), w.dir);
    expectDenied(d, "/owners/0");
  });

  it("optional field may be omitted or present with the right type", async () => {
    expectAllowed(
      await run(v, "Write", write(w.spec, spec("title: T\nstatus: approved\nversion: 2\nowners: []\n")), w.dir),
    );
    expectDenied(
      await run(v, "Write", write(w.spec, spec("title: T\nstatus: approved\nversion: two\nowners: []\n")), w.dir),
      "/version",
    );
  });

  it("does not change the file on disk (decision only)", async () => {
    await run(v, "Write", write(w.spec, spec("title: T\n")), w.dir);
    expect(readFileSync(w.spec, "utf8")).toBe(VALID_SPEC);
  });

  it("body lines that look like frontmatter do not count (only the first block is frontmatter)", async () => {
    const body = "# Body\n\n---\nstatus: bogus\nextra: 1\n---\n\nmore\n";
    expectAllowed(await run(v, "Write", write(w.spec, spec("title: T\nstatus: draft\nowners: [a]\n", body)), w.dir));
  });
});

describe("T08 frontmatter that cannot be validated -> denied", () => {
  const cases: [string, string][] = [
    ["no frontmatter at all", "# Just markdown\n\nstatus: draft\n"],
    ["empty file", ""],
    ["frontmatter never closed", "---\ntitle: T\nstatus: draft\nowners: [a]\n# Body\n"],
    ["empty frontmatter", "---\n---\n# Body\n"],
    ["frontmatter is a list", "---\n- title\n- status\n---\n"],
    ["frontmatter is a scalar", "---\njust text\n---\n"],
    ["YAML syntax error", "---\ntitle: [unclosed\nstatus: draft\n---\n"],
    ["frontmatter not at the start", "\n# Heading\n---\ntitle: T\nstatus: draft\nowners: [a]\n---\n"],
  ];
  for (const [name, content] of cases) {
    it(name, async () => {
      expectDenied(await run(v, "Write", write(w.spec, content), w.dir));
    });
  }

  it("content that is not a string -> denied", async () => {
    expectDenied(await run(v, "Write", { file_path: w.spec, content: { title: "T" } }, w.dir));
  });
});

describe("T08 YAML hazards", () => {
  it("duplicate keys -> denied", async () => {
    const d = await run(
      v,
      "Write",
      write(w.spec, spec("title: T\nstatus: bogus\nstatus: draft\nowners: [a]\n")),
      w.dir,
    );
    expectDenied(d);
  });

  it("anchors/aliases -> denied", async () => {
    const d = await run(v, "Write", write(w.spec, spec("title: &t T\nstatus: draft\nowners: [*t]\n")), w.dir);
    expectDenied(d);
  });

  it("alias bomb (billion laughs) -> denied quickly", async () => {
    let fm = 'a0: &a0 ["lol","lol","lol","lol","lol","lol","lol","lol","lol"]\n';
    for (let i = 1; i <= 9; i++) {
      const p = `*a${i - 1}`;
      fm += `a${i}: &a${i} [${Array(9).fill(p).join(",")}]\n`;
    }
    const t0 = Date.now();
    const d = await run(v, "Write", write(w.spec, spec(`title: T\nstatus: draft\nowners: [a]\n${fm}`)), w.dir);
    expectDenied(d);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("merge keys (<<) -> denied", async () => {
    const d = await run(
      v,
      "Write",
      write(w.spec, spec("base: &b {title: T}\n<<: *b\nstatus: draft\nowners: [a]\n")),
      w.dir,
    );
    expectDenied(d);
  });

  it("__proto__ key is denied and does not pollute Object.prototype", async () => {
    const d = await run(
      v,
      "Write",
      write(w.spec, spec("title: T\nstatus: draft\nowners: [a]\n__proto__:\n  polluted: yes\n")),
      w.dir,
    );
    expectDenied(d);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("T08 line endings and BOM", () => {
  it("CRLF valid -> allowed; CRLF invalid -> denied", async () => {
    const crlf = (s: string) => s.replace(/\n/g, "\r\n");
    expectAllowed(await run(v, "Write", write(w.spec, crlf(VALID_SPEC)), w.dir));
    expectDenied(
      await run(v, "Write", write(w.spec, crlf(spec("title: T\nstatus: bogus\nowners: [a]\n"))), w.dir),
      "must be equal to one of the allowed values",
    );
  });

  it("CRLF does not leak into values (status 'draft\\r' would fail the enum)", async () => {
    expectAllowed(
      await run(v, "Write", write(w.spec, "---\r\ntitle: T\r\nstatus: draft\r\nowners: [a]\r\n---\r\n"), w.dir),
    );
  });

  it("BOM before the frontmatter: invalid still denied, valid allowed", async () => {
    expectDenied(
      await run(v, "Write", write(w.spec, `${BOM}${spec("title: T\nstatus: bogus\nowners: [a]\n")}`), w.dir),
    );
    expectAllowed(await run(v, "Write", write(w.spec, `${BOM}${VALID_SPEC}`), w.dir));
  });
});

describe("T08 Edit is applied in memory to the current file", () => {
  it("Edit that breaks the frontmatter -> denied (6.2)", async () => {
    const d = await run(v, "Edit", edit(w.spec, "status: draft", "status: bogus"), w.dir);
    expectDenied(d, "must be equal to one of the allowed values");
    expect(readFileSync(w.spec, "utf8")).toBe(VALID_SPEC);
  });

  it("Edit that removes a required field -> denied", async () => {
    expectDenied(await run(v, "Edit", edit(w.spec, "title: Doc validator\n", ""), w.dir), "'title'");
  });

  it("Edit that deletes the frontmatter fence -> denied", async () => {
    expectDenied(await run(v, "Edit", edit(w.spec, "---\n# Body", "# Body"), w.dir));
  });

  it("Edit that keeps it valid -> allowed (frontmatter and body edits)", async () => {
    expectAllowed(await run(v, "Edit", edit(w.spec, "status: draft", "status: approved"), w.dir));
    expectAllowed(await run(v, "Edit", edit(w.spec, "Text.", "More text."), w.dir));
  });

  it("Edit that fixes an invalid file on disk -> allowed", async () => {
    writeFileSync(w.spec, spec("title: T\nstatus: bogus\nowners: [a]\n"));
    expectAllowed(await run(v, "Edit", edit(w.spec, "status: bogus", "status: draft"), w.dir));
  });

  it("Edit that leaves an invalid file invalid -> denied", async () => {
    writeFileSync(w.spec, spec("title: T\nstatus: bogus\nowners: [a]\n"));
    expectDenied(await run(v, "Edit", edit(w.spec, "# Body", "# Title"), w.dir));
  });

  it("old_string not found -> denied (cannot validate)", async () => {
    expectDenied(await run(v, "Edit", edit(w.spec, "status: nope", "status: draft"), w.dir));
  });

  it("old_string not unique without replace_all -> denied", async () => {
    writeFileSync(w.spec, spec("title: draft\nstatus: draft\nowners: [a]\n"));
    expectDenied(await run(v, "Edit", edit(w.spec, "draft", "approved"), w.dir));
    expectDenied(await run(v, "Edit", edit(w.spec, "draft", "approved", false), w.dir));
  });

  it("replace_all applies every match before validating", async () => {
    writeFileSync(w.spec, spec("title: draft\nstatus: draft\nowners: [a]\n", "draft body\n"));
    expectAllowed(await run(v, "Edit", edit(w.spec, "draft", "approved", true), w.dir));
    expectDenied(await run(v, "Edit", edit(w.spec, "draft", "bogus", true), w.dir), "/status");
  });

  it("replace_all where only a later match breaks the frontmatter -> denied", async () => {
    // First match is harmless (inside the title), the second is the status value.
    writeFileSync(w.spec, "---\ntitle: draft-ish\nowners: [a]\nstatus: draft\n---\n");
    expectDenied(await run(v, "Edit", edit(w.spec, "draft", "zzz", true), w.dir), "/status");
  });

  it("new_string is inserted literally ($& and $' are not replacement patterns)", async () => {
    const own = { ...w.stateFiles };
    own[w.spec] = {
      kind: "doc",
      schema: {
        type: "object",
        properties: { tag: { const: "a$&b$'c" } },
        required: ["tag"],
        additionalProperties: false,
      },
    };
    writeFileSync(w.spec, '---\ntag: "x"\n---\n');
    const v2 = validator(w, own);
    expectAllowed(await run(v2, "Edit", edit(w.spec, '"x"', `"a$&b$'c"`), w.dir));
  });

  it("CRLF file: Edit within a line is validated", async () => {
    writeFileSync(w.spec, VALID_SPEC.replace(/\n/g, "\r\n"));
    expectAllowed(await run(v, "Edit", edit(w.spec, "status: draft", "status: approved"), w.dir));
    expectDenied(await run(v, "Edit", edit(w.spec, "status: draft", "status: bogus"), w.dir));
  });

  it("Edit of a state file that does not exist -> denied", async () => {
    const missing = join(w.dir, "public", "missing.md");
    const own = { ...w.stateFiles, [missing]: w.stateFiles[w.spec] as (typeof w.stateFiles)[string] };
    expectDenied(await run(validator(w, own), "Edit", edit(missing, "a", "b"), w.dir));
  });

  it("Edit with a malformed input (old_string not a string) -> denied", async () => {
    expectDenied(await run(v, "Edit", { file_path: w.spec, old_string: 1, new_string: "x" }, w.dir));
  });
});

describe("T08 JSON struct state files", () => {
  it("valid JSON -> allowed", async () => {
    expectAllowed(await run(v, "Write", write(w.counter, '{"n": 2, "label": "y"}'), w.dir));
  });

  it("wrong type / missing / extra -> denied with Ajv text", async () => {
    expectDenied(await run(v, "Write", write(w.counter, '{"n": "2", "label": "y"}'), w.dir), "must be number", "/n");
    expectDenied(await run(v, "Write", write(w.counter, '{"n": 2}'), w.dir), "must have required property 'label'");
    expectDenied(
      await run(v, "Write", write(w.counter, '{"n": 2, "label": "y", "z": 0}'), w.dir),
      "additional properties",
      "z",
    );
  });

  it("malformed JSON, JSON5-ish and YAML content -> denied", async () => {
    expectDenied(await run(v, "Write", write(w.counter, "{n: 2, label: 'y'}"), w.dir));
    expectDenied(await run(v, "Write", write(w.counter, "n: 2\nlabel: y\n"), w.dir));
    expectDenied(await run(v, "Write", write(w.counter, ""), w.dir));
  });

  it("__proto__ in JSON is denied and does not pollute", async () => {
    const d = await run(v, "Write", write(w.counter, '{"n": 1, "label": "x", "__proto__": {"polluted": true}}'), w.dir);
    expectDenied(d);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("Edit on JSON is applied in memory: breaking denied, keeping allowed", async () => {
    expectDenied(await run(v, "Edit", edit(w.counter, '"n": 1', '"n": "one"'), w.dir), "/n");
    expectAllowed(await run(v, "Edit", edit(w.counter, '"n": 1', '"n": 5'), w.dir));
    expect(readFileSync(w.counter, "utf8")).toBe('{"n": 1, "label": "x"}\n');
  });
});

describe("T08 which files the hook looks at", () => {
  it("non-state files are untouched: any Write/Edit allowed", async () => {
    expectAllowed(await run(v, "Write", write(w.other, "no frontmatter here"), w.dir));
    writeFileSync(w.other, "a a a");
    expectAllowed(await run(v, "Edit", edit(w.other, "a", "b"), w.dir)); // not unique: not our business
    expectAllowed(await run(v, "Write", write(join(w.dir, "private", "x.json"), "{not json"), w.dir));
  });

  it("reads and searches of state files are allowed", async () => {
    expectAllowed(await run(v, "Read", { file_path: w.spec }, w.dir));
    expectAllowed(await run(v, "Grep", { pattern: "status", path: w.dir }, w.dir));
    expectAllowed(await run(v, "Glob", { pattern: "**/*.md", path: w.dir }, w.dir));
  });

  it("relative and `..` paths to a state file are still validated", async () => {
    const rel = relative(w.dir, w.spec);
    expectDenied(await run(v, "Write", write(rel, "# none"), w.dir));
    expectDenied(await run(v, "Write", write(`./private/../${rel}`, "# none"), w.dir));
    expectDenied(await run(v, "Write", write(join(w.dir, "public", "..", "public", "spec.md"), "# none"), w.dir));
  });

  it.runIf(process.platform === "win32")("Windows: other case and forward slashes still match", async () => {
    expectDenied(await run(v, "Write", write(w.spec.toUpperCase(), "# none"), w.dir));
    expectDenied(await run(v, "Write", write(w.spec.replace(/\\/g, "/"), "# none"), w.dir));
  });

  it("other tools that would write a state file (MultiEdit, NotebookEdit) -> denied", async () => {
    expectDenied(
      await run(v, "MultiEdit", { file_path: w.spec, edits: [{ old_string: "draft", new_string: "bogus" }] }, w.dir),
    );
    expectDenied(await run(v, "NotebookEdit", { notebook_path: w.spec, new_source: "x" }, w.dir));
  });

  it("a doc in a new sub-directory is validated before the directory exists", async () => {
    const deep = join(w.dir, "public", "new", "plan.md");
    const own = { ...w.stateFiles, [deep]: w.stateFiles[w.spec] as (typeof w.stateFiles)[string] };
    const v2 = validator(w, own);
    expectDenied(await run(v2, "Write", write(deep, "# none"), w.dir));
    expectAllowed(await run(v2, "Write", write(deep, VALID_SPEC), w.dir));
  });
});

describe("T08 size", () => {
  it("very large valid doc (8 MB body) -> allowed in reasonable time", async () => {
    const big = VALID_SPEC + "x".repeat(8 * 1024 * 1024);
    const t0 = Date.now();
    expectAllowed(await run(v, "Write", write(w.spec, big), w.dir));
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it("very large frontmatter with an error deep inside -> denied", async () => {
    const owners = Array.from({ length: 50_000 }, (_, i) => `  - o${i}`).join("\n");
    const d = await run(
      v,
      "Write",
      write(w.spec, `---\ntitle: T\nstatus: draft\nowners:\n${owners}\n  - 7\n---\n`),
      w.dir,
    );
    expectDenied(d, "/owners/50000");
  });
});

describe("T08 fail closed", () => {
  it("an internal error (throwing tool_input) denies the call", async () => {
    const evil = {
      get file_path(): string {
        throw new Error("boom");
      },
      content: VALID_SPEC,
    };
    expectDenied(await run(v, "Write", evil, w.dir));
  });

  it("a state path that is a directory: Edit cannot read it -> denied", async () => {
    const dirPath = join(w.dir, "public", "adir.md");
    mkdirSync(dirPath);
    const own = { ...w.stateFiles, [dirPath]: w.stateFiles[w.spec] as (typeof w.stateFiles)[string] };
    expectDenied(await run(validator(w, own), "Edit", edit(dirPath, "a", "b"), w.dir));
  });

  it("missing tool_input or file_path on Write/Edit -> denied", async () => {
    expectDenied(await run(v, "Write", undefined, w.dir));
    expectDenied(await run(v, "Edit", { old_string: "a", new_string: "b" }, w.dir));
  });

  it("a schema Ajv cannot compile: factory throws, or every write to that file is denied", async () => {
    const own = { ...w.stateFiles, [w.spec]: { kind: "doc" as const, schema: { type: "nope" } } };
    let ms: Matcher[] | undefined;
    try {
      ms = factory()({ cwd: w.dir, stateFiles: own }).hooks.PreToolUse;
    } catch {
      return; // refused up front: fine
    }
    expectDenied(await run(ms, "Write", write(w.spec, VALID_SPEC), w.dir));
  });

  it("policy is fixed at creation: mutating the stateFiles map later changes nothing", async () => {
    const own = { ...w.stateFiles };
    const ms = validator(w, own);
    delete own[w.spec];
    expectDenied(await run(ms, "Write", write(w.spec, "# none"), w.dir));
  });

  it("uses the T04 Spec schema unchanged (sanity)", () => {
    expect(schemas().spec.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
  });
});
