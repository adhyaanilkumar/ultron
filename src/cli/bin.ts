#!/usr/bin/env node
// The `ultron` command (package.json bin). Runs main with the real stdio, waits for stdout and stderr to flush,
// then ends the process with the exit code, so a gate pause ends it even while stdin is still open.
import { main } from "./main.js";

function flushed(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((done) => {
    try {
      stream.write("", () => done());
    } catch {
      done();
    }
  });
}

const code = await main(process.argv.slice(2));
await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
process.exit(code);
