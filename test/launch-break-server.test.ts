// The scripts that the setup command runs on the server, in a real shell on real
// files. Only `sudo` is replaced: here it runs the command as the same user.
//
// How the wait for approval 1 could fail when it starts before the setup page:
// 1. It stops, because the folder or the page's record is not there yet.
// 2. It takes a page without the owner's signature for an approved one.
// 3. It goes on with another site, or with two records.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import type { BreakPlan } from "../harness/launch-break-inputs.ts";
import { serverScript } from "../harness/launch-break-server.ts";

test("the wait for approval 1 can start before the setup page and ends only with the owner's signature", async t => {
  const home = await mkdtemp(join(tmpdir(), "launch-server-")), at = (name: string) => join(home, name);
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(at("bin"));
  await writeFile(at("bin/sudo"), '#!/bin/bash\n[ "$1" = -n ] && shift\nexec "$@"\n', { mode: 0o755 });
  await writeFile(at("server.env"), `SITE=site\nSTATE=${at("state")}\nKEYS=${at("keys")}\nSETUP=${at("setup")}\n`);
  const ask = (site = "site") => {
    const { status, stdout } = spawnSync("/bin/bash", ["-c", serverScript({ site, state: at("state") } as BreakPlan, "approved")],
      { encoding: "utf8", env: { HOME: home, PATH: at("bin") + ":/usr/bin:/bin" } });
    return status === 0 ? JSON.parse(stdout) : "refused";
  };
  const save = (name: string, value: unknown) => writeFile(at(name), JSON.stringify(value));

  assert.deepEqual(ask(), { waiting: true }, "nothing is set up");
  for (const name of ["state", "state/wizard", "keys", "keys/signed", "setup"]) await mkdir(at(name));
  assert.deepEqual(ask(), { waiting: true }, "the folders exist and the page was never open");
  await save("keys/signed/binding-policy.json", { policy: 1 });
  await save("setup/steps.json", { issuer: { trust: { keyId: "host" } }, credential: { ref: "service" } });
  assert.deepEqual(ask(), { waiting: true }, "the server is ready and the page was never open");

  const plan = { profile: "p", config: { app: 1 }, uri: "ipfs://x", private: "stays" }, wizard = "state/wizard/web2-wizard-original.json";
  await save(wizard, { request: { name: "Name" }, plan, controllerSignature: null });
  assert.deepEqual(ask(), { waiting: true }, "the owner has not signed");
  await save(wizard, { request: { name: "Name" }, plan, controllerSignature: "0xsignature" });
  assert.deepEqual(ask(), { name: "Name", preparation: { profile: "p", config: { app: 1 }, uri: "ipfs://x" }, hostPolicy: { policy: 1 },
    hostTrust: { keyId: "host" }, credential: { ref: "service" } });
  assert.equal(ask("other"), "refused");
  await writeFile(at(wizard), "{}{}");
  assert.equal(ask(), "refused", "two records");
});

// The word of the operator's program that the plan matches its settings. How it could fail:
// 1. The setup server cannot read it, because another account or everyone owns the file.
// 2. A second run leaves the time of the first, or half a file.
// 3. It is written for another site.
test("the comparison is left for the setup server, and a second run renews it", async t => {
  const home = await mkdtemp(join(tmpdir(), "launch-server-")), state = join(home, "state");
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(state, "wizard"), { recursive: true });
  await writeFile(join(home, "server.env"), `SITE=site\nSTATE=${state}\nas_service() { (cd / && env -i PATH=/usr/bin:/bin "$@"); }\n`);
  const id = "0x" + "4".repeat(64), file = join(state, "wizard/web2-operator-comparison.json");
  const tell = (site = "site") => spawnSync("/bin/bash", ["-c", serverScript({ site, state } as BreakPlan, "compared", undefined, id)],
    { encoding: "utf8", env: { HOME: home, PATH: "/usr/bin:/bin" } });
  assert.notEqual(tell("other").status, 0);
  assert.deepEqual(await readdir(join(state, "wizard")), []);
  for (let run = 0; run < 2; run++) {
    await writeFile(file, "from before", { mode: 0o600 });
    const from = Math.floor(Date.now() / 1000), { status, stdout } = tell();
    assert.equal(status, 0);
    assert.deepEqual(JSON.parse(stdout), { told: true });
    const { comparedAt, ...rest } = await readPrivateJSON<{ comparedAt: number }>(file);
    assert.deepEqual(rest, { schema: "pirate.web2-operator-comparison/1", enrollmentId: id });
    assert(comparedAt >= from && comparedAt <= Date.now() / 1000);
    assert.deepEqual(await readdir(join(state, "wizard")), ["web2-operator-comparison.json"]);
  }
});
