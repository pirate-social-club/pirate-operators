import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

for (const direction of ["forward", "rollback"]) {
  test(`private Live checks the separate author before stop, a site that is down and fresh boots on ${direction}`, {
    skip: process.getuid!() !== 0 && "requires the root runner to switch to the author UID",
  }, async t => {
    const { stdout } = await promisify(execFile)("/usr/bin/python3", [
      "-I", "-B", join(import.meta.dirname, "fixtures/web2-upgrade-author-executable.py"), direction,
    ], { timeout: 30_000 });
    t.diagnostic(stdout.trim());
    assert.deepEqual(JSON.parse(stdout), {
      generation: direction === "forward" ? 2 : 1,
      staleRefused: ["application", "reader"],
      refusedBeforeStop: ["0644", "0744", "parent", "module", "config"],
      down: ["stopped", "crashing"],
      dead: ["pirate-live", "pirate-live-author"],
    });
  });
}
