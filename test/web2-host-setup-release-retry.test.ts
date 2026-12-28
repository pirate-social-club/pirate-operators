import { execFile } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const fixture = join(import.meta.dirname, "fixtures/web2-host-setup-release-retry.py");

for (const source of ["directory", "url"]) {
  test(`setup resumes an incomplete ${source} shipment before validation finishes`, async () => {
    await run("/usr/bin/python3", ["-I", "-B", fixture, source, "fresh", "fetch", "intact"]);
  });
  test(`setup reuses a validated ${source} shipment before the first ownership change`, async () => {
    await run("/usr/bin/python3", ["-I", "-B", fixture, source, "fresh", "validated", "intact"]);
  });
  test(`setup refuses a missing ${source} file after validation before ownership changes`, async () => {
    await run("/usr/bin/python3", ["-I", "-B", fixture, source, "fresh", "validated", "lost"]);
  });
  test(`setup refuses loss of the only transferred ${source} file`, async () => {
    await run("/usr/bin/python3", ["-I", "-B", fixture, source, "return", "file", "lost"]);
  });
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
