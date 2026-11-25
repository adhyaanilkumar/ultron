// T17: generates examples/sdlc/fixtures/{pass,fail,two-waves} (decision 49); T27 adds fail-then-fix: each task writes only its own files, chosen by FakeDriver `when` on the task id. Usage: node scripts/gen-sdlc-fixtures.mjs <repo root>
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2];
const TOY = "../../../examples/sdlc/toy-repo";
const q = (s) => JSON.stringify(s);

const TESTS = {
  slugify: `const test = require("node:test");
const assert = require("node:assert");
const { slugify } = require("../../src/slugify.js");

test("slugify lower-cases the words and joins them with dashes", () => {
  assert.equal(slugify("Hello World"), "hello-world");
});

test("slugify drops punctuation and extra spaces", () => {
  assert.equal(slugify("  Add a slugify() helper!  "), "add-a-slugify-helper");
});
`,
  unslugify: `const test = require("node:test");
const assert = require("node:assert");
const { unslugify } = require("../../src/unslugify.js");

test("unslugify turns dashes back into spaces", () => {
  assert.equal(unslugify("hello-world"), "hello world");
});
`,
  index: `const test = require("node:test");
const assert = require("node:assert");
const lib = require("../../src/index.js");

test("src/index.js exports slugify, unslugify and capitalize", () => {
  assert.equal(lib.slugify("A B"), "a-b");
  assert.equal(lib.unslugify("a-b"), "a b");
  assert.equal(lib.capitalize("x"), "X");
});
`,
};

const CODE = {
  slugify: `/** "Hello World!" -> "hello-world": lower case, words joined with dashes, everything else dropped. */
function slugify(s) {
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0)
    .join("-");
}

module.exports = { slugify };
`,
  unslugify: `/** "hello-world" -> "hello world". */
function unslugify(s) {
  return s.split("-").join(" ");
}

module.exports = { unslugify };
`,
  unslugifyBroken: `/** "hello-world" -> "hello world" (not yet: returns its input). */
function unslugify(s) {
  return s;
}

module.exports = { unslugify };
`,
  index: `const { capitalize } = require("./strings.js");
const { slugify } = require("./slugify.js");
const { unslugify } = require("./unslugify.js");

module.exports = { capitalize, slugify, unslugify };
`,
};

const TASKS = {
  T1: {
    id: "T1",
    title: "slugify() in src/slugify.js",
    criteria: ["lower-cases the words and joins them with dashes", "drops punctuation and extra spaces"],
    tests: ["tests/acceptance/slugify.test.js"],
    file: "slugify",
  },
  T2: {
    id: "T2",
    title: "unslugify() in src/unslugify.js",
    criteria: ["turns dashes back into spaces"],
    tests: ["tests/acceptance/unslugify.test.js"],
    file: "unslugify",
  },
  T3: {
    id: "T3",
    title: "src/index.js exports every helper",
    criteria: ["exports slugify, unslugify and capitalize"],
    tests: ["tests/acceptance/index.test.js"],
    dependsOn: ["T1", "T2"],
    file: "index",
  },
};

function taskYaml(t) {
  const lines = [
    `      - id: ${t.id}`,
    `        title: ${q(t.title)}`,
    "        criteria:",
    ...t.criteria.map((c) => `          - ${q(c)}`),
    "        tests:",
    ...t.tests.map((x) => `          - ${q(x)}`),
  ];
  if (t.dependsOn) lines.push("        dependsOn:", ...t.dependsOn.map((d) => `          - ${d}`));
  return lines.join("\n");
}

function taskList(waves) {
  const body = waves.map((w) => ["  - tasks:", ...w.map((id) => taskYaml(TASKS[id]))].join("\n")).join("\n");
  return `---
title: ${q("Tasks: add a slugify() helper")}
waves:
${body}
---
# Tasks

${waves.map((w, i) => `Wave ${i + 1}: ${w.join(", ")}.`).join("\n")} Each task names its own test files under tests/; the program runs node --test on them.
`;
}

const INTENT = `---
title: ${q("Add a slugify() helper")}
author: Planner
status: draft
openQuestions: []
---
# Intent

## Problem
The toy repo has no way to turn a title into a URL slug.

## Proposed outcome
A \`slugify()\` helper (and its inverse), tested with \`node --test\`.

## Affected users and systems
Callers of \`toy-repo/src\`.

## Constraints
Plain JavaScript, no dependencies.

## Open questions
None.
`;

const SPEC = `---
title: ${q("Spec: slugify() helper")}
status: draft
decisions:
  - ${q("2026-11-25: one helper per file under src/")}
---
# Spec

\`slugify(s)\` lower-cases \`s\`, splits it on anything that is not a letter or digit and joins the words with
dashes. \`unslugify(s)\` turns dashes back into spaces.
`;

const PLAN = `---
files:
  - src/slugify.js
  - src/unslugify.js
risks:
  - ${q("none: small pure functions")}
---
# Plan

Write the helper the task names, then run its tests.
`;

const write = (rel, content) => ({ tool: "Write", input: { file_path: rel, content } });
// A step for one task only: it runs in the session whose constructor prompt names that task (FakeDriver `when`).
const forTask = (id, step) => ({ ...step, when: `"id":${q(id)}` });
const empty = (n) => Array.from({ length: n }, () => []);

// `brokenCalls`: how many Developer.build calls (from the first) write the broken unslugify; later calls write the
// working one. `broken: true` breaks every call. T27's fail-then-fix breaks calls 1-4: T1's one build and T2's
// three rounds race for them, so T2's first try escalates and its re-run (call 5+) passes.
function set(waves, { broken = false, brokenCalls = broken ? Number.POSITIVE_INFINITY : 0 } = {}) {
  const ids = waves.flat();
  const tasks = Object.values(TASKS).filter((t) => ids.includes(t.id));
  const n = 3 * ids.length;
  const testerCall = [
    ...tasks.map((t) => forTask(t.id, write(`${TOY}/tests/acceptance/${t.file}.test.js`, TESTS[t.file]))),
    { structured: { summary: "Wrote a failing acceptance test for each criterion.", passed: false } },
  ];
  const devCall = (bad) => [
    ...tasks.map((t) =>
      forTask(
        t.id,
        write(`${TOY}/src/${t.file}.js`, bad && t.file === "unslugify" ? CODE.unslugifyBroken : CODE[t.file]),
      ),
    ),
    { structured: { summary: "Implemented the plan; the task's tests pass.", passed: true } },
  ];
  return {
    "Planner.init": empty(1),
    "Planner.plan": [[write("public/intent.md", INTENT), { structured: "{{self}}/public/intent.md" }]],
    "SpecWriter.init": empty(1),
    "SpecWriter.design": [[write("public/spec.md", SPEC), { structured: "{{self}}/public/spec.md" }]],
    "Decomposer.init": empty(1),
    "Decomposer.split": [[write("public/tasks.md", taskList(waves)), { structured: "{{self}}/public/tasks.md" }]],
    "Tester.init": empty(n),
    "Tester.writeTests": Array.from({ length: n }, () => testerCall),
    "Developer.init": empty(n),
    "Developer.planWork": Array.from({ length: n }, () => [
      write("public/plan.md", PLAN),
      { structured: "{{self}}/public/plan.md" },
    ]),
    "Developer.build": Array.from({ length: n }, (_, i) => devCall(i < brokenCalls)),
  };
}

const sets = {
  pass: set([["T1", "T2"]]),
  fail: set([["T1", "T2"]], { broken: true }),
  "two-waves": set([["T1", "T2"], ["T3"]]),
  "fail-then-fix": set([["T1", "T2"]], { brokenCalls: 4 }),
};

for (const [name, fx] of Object.entries(sets)) {
  const dir = join(root, "examples", "sdlc", "fixtures", name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [key, calls] of Object.entries(fx)) {
    writeFileSync(join(dir, `${key}.json`), `${JSON.stringify(calls, null, 2)}\n`, "utf8");
  }
}
console.log("fixtures written");
