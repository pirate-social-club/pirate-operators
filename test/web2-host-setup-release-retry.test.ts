import { execFile } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const fixture = join(import.meta.dirname, "fixtures/web2-host-setup-release-retry.py");

for (const source of ["directory", "url"]) {
  for (const setup of ["fresh", "return"]) {
    for (const stop of ["file", "directory", "move"]) {
      test(`${setup} setup reuses the ${source} shipment after ${stop} interruption`, async () => {
        await run("/usr/bin/python3", ["-I", "-B", fixture, source, setup, stop, "intact"]);
      });
    }
  }
}

for (const stop of ["file", "directory", "move"]) {
  test(`setup preserves damaged or changed shipments after ${stop} interruption`, async () => {
    await run("/usr/bin/python3", ["-I", "-B", fixture, "directory", "fresh", stop, "damaged"]);
    await run("/usr/bin/python3", ["-I", "-B", fixture, "url", "return", stop, "damaged"]);
  });
}
