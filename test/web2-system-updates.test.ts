// Ubuntu's own updates while setup, an upgrade or the site is at work.
// Ways this can fail:
// 1. An update begins while setup or an upgrade works, and restarts what it has started.
// 2. Setup begins beside an update that runs already.
// 3. A killed setup or a power cut leaves the updates switched off.
// 4. needrestart restarts the site or its Swarm writer during a live, the setup page or an upgrade that goes on.
// 5. The rules for it are no valid Perl, and needrestart then fails for the whole server.
// 6. The key agent and the site start in the wrong order when both are restarted.
// 7. The options that the guide gives for /boot do not let the server start without it.
// 8. The writer competes with the site as an equal, because its slice is not beside the one of the site.
// The upgrade's side of 1 is in fixtures/web2-upgrade-host-model.py.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const linux = join(import.meta.dirname, "../deploy/linux");

test("setup and the upgrade command treat updates by the same rules", async () => {
  // Each program carries its own copy, because each is pinned and unpacked alone.
  const [setup, upgrade] = await Promise.all(["web2-host-setup", "web2-upgrade-host"].map(folder => readFile(join(linux, folder, "updates.py"), "utf8")));
  assert.equal(setup, upgrade);
});

test("updates of a real server wait for setup, and restart only what may be restarted", { timeout: 540_000,
  skip: process.env.PIRATE_TEST_SYSTEM_UPDATES !== "1" && "changes the services of the whole machine" }, async () => {
  const { stderr } = await run("/usr/bin/python3", ["-I", "-B", join(import.meta.dirname, "fixtures/web2-system-updates-host.py"), process.execPath],
    { maxBuffer: 16 * 1024 ** 2 });
  console.log(stderr);
  assert.match(stderr, /^Ran 6 tests[^]*\nOK\n$/m);
});
