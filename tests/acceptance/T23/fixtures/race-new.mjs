// T23 fixture: `node race-new.mjs <objectsJsUrl> <root> <classIrFile> <id> <startAtMs>` calls the built
// newObject once at startAtMs (so several processes race) and prints OK or ERR:<code>.
import { readFileSync } from "node:fs";

const [url, root, irFile, id, startAt] = process.argv.slice(2);
const { newObject } = await import(url);
const classIr = JSON.parse(readFileSync(irFile, "utf8"));
const runner = { call: async () => ({ sessionId: "s", subtype: "success", errors: [], costUsd: 0, turns: 1 }) };
while (Date.now() < Number(startAt)) {
  // spin until the shared start time
}
try {
  await newObject({ root, classIr, args: { tone: "plain" }, id, runner });
  process.stdout.write("OK");
} catch (e) {
  process.stdout.write(`ERR:${e?.code ?? e?.message}`);
}
