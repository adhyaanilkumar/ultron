// Wave 6 integration 3: the shared `parseRef` (and so T10's `checkDocRef` and the interpreter's doc-field
// read) refuses Windows aliases: trailing dots/spaces, `:` streams, device names, and anything T05's
// state-path allowlist refuses (segments of A-Z a-z 0-9 _ - with inner dots only; no device names).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseRef } from "../../../src/compiler/schema.js";
import { checkDocRef, Validator } from "../../../src/session/contracts.js";
import type { FakeStep } from "../../../src/session/index.js";
import { buildProgram, fake, loadInterpreter, makeWorld, options, rejection, type World } from "../T11/helpers.js";
import { P } from "../T11/programs.js";
import { BAD_IDS, BAD_SEGMENTS } from "./helpers.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

const NOTE = "---\nstatus: formal\n---\nbody\n";
const OUTPUT = { type: "string", "x-vision-ref": "Note" };

function setup(): { root: string; schemas: { docs: Record<string, unknown>; types: Record<string, unknown> } } {
  world = makeWorld();
  const dir = join(world.root, ".agents", "Doer", "d1", "public");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "note.md"), NOTE, "utf8");
  const built = buildProgram(P.docAccess);
  return { root: world.root, schemas: built.schemas };
}

describe("wave 6: parseRef refuses Windows aliases", () => {
  it.each(BAD_SEGMENTS)("refuses the path segment %j", (seg) => {
    expect(parseRef(`vis://Doer/d1/public/${seg}`)).toBeUndefined();
    expect(parseRef(`vis://Doer/d1/public/dir/${seg}/x.md`)).toBeUndefined();
  });

  it.each(BAD_IDS)("refuses the object id %j", (id) => {
    expect(parseRef(`vis://Doer/${id}/public/note.md`)).toBeUndefined();
  });

  it.each(["con", "Nul", "com1"])("refuses a device name as the class %j", (cls) => {
    expect(parseRef(`vis://${cls}/d1/public/note.md`)).toBeUndefined();
  });

  it("still accepts plain and qualified refs", () => {
    expect(parseRef("vis://Doer/d1/public/note.md")?.segments).toEqual(["note.md"]);
    expect(parseRef("vis://a.b.Doer/d-1_x/private/dir/v1.2.json")?.className).toBe("Doer");
  });
});

describe("wave 6: T10 checkDocRef refuses alias refs even when the file exists", () => {
  it("the plain ref passes", () => {
    const { root, schemas } = setup();
    expect(checkDocRef(OUTPUT, "vis://Doer/d1/public/note.md", root, schemas as never, new Validator())).toEqual([]);
  });

  it.each(["note.md.", "note.md..", "note.md:zone", "note.md::$DATA"])(
    "refuses vis://Doer/d1/public/%s (Windows opens note.md or a stream of it)",
    (seg) => {
      const { root, schemas } = setup();
      const errors = checkDocRef(OUTPUT, `vis://Doer/d1/public/${seg}`, root, schemas as never, new Validator());
      expect(errors.length).toBeGreaterThan(0);
    },
  );

  it.each(["nul", "con", "com1", "nul.md"])("refuses the device-name segment %s", (seg) => {
    const { root, schemas } = setup();
    const errors = checkDocRef(OUTPUT, `vis://Doer/d1/public/${seg}`, root, schemas as never, new Validator());
    expect(errors.length).toBeGreaterThan(0);
  });

  it("refuses the alias id d1. (Windows opens d1)", () => {
    const { root, schemas } = setup();
    const errors = checkDocRef(OUTPUT, "vis://Doer/d1./public/note.md", root, schemas as never, new Validator());
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe("wave 6: the interpreter never reads a doc field through an alias ref", () => {
  it("a method returning vis://Doer/d1/public/note.md. ends in a failure, never 'formal'", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.docAccess);
    const steps: FakeStep[] = [
      { tool: "Write", input: { file_path: "public/note.md", content: NOTE } },
      { structured: "vis://Doer/d1/public/note.md." },
    ];
    const f = fake(world, built, { "Doer.write": [steps, steps, steps] });
    await rejection(api.runProgram(options(world, built, f.manager)));
  });
});
