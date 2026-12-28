// The scripts that the setup command runs on the server, in a real shell on real
// files. Only `sudo` is replaced: here it runs the command as the same user.
//
// How the wait for approval 1 could fail when it starts before the setup page:
// 1. It stops, because the folder or the page's record is not there yet.
// 2. It takes a page without the owner's signature for an approved one.
// 3. It goes on with another site, or with two records.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { BreakPlan } from "../harness/launch-break-inputs.ts";
import { serverScript } from "../harness/launch-break-server.ts";

test("the wait for approval 1 can start before the setup page and ends only with the owner's signature", async t => {
  const home = await mkdtemp(join(tmpdir(), "launch-server-")), at = (name: string) => join(home, name);
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(at("bin"));
  await writeFile(at("bin/sudo"), '#!/bin/bash\n[ "$1" = -n ] && shift\nexec "$@"\n', { mode: 0o755 });
  await writeFile(at("server.env"), `SITE=site\nSTATE=${at("state")}\nKEYS=${at("keys")}\nSETUP=${at("setup")}\n`);
  const ask = (site = "site", action: "approved" | "first-approval" = "approved") => {
    const { status, stdout } = spawnSync("/bin/bash", ["-c", serverScript({ site, state: at("state") } as BreakPlan, action)],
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
  // The first opening needs the signed deadline, even when the ID survives renewal.
  const first = () => ask("site", "first-approval");
  assert.equal(first(), "refused", "signature without preparation");
  const request = { name: "Site", controller: "c", publisher: "p", origin: "https://site.example",
    hostnameMode: "hns-primary", hostname: "site.example", hostInstallationId: "site" };
  const saved = { profile: "p", config: { app: { label: request.name, origin: request.origin },
    publisher: "p", controller: "c" }, uri: "ipfs://x", registrar: "r", registrarRevision: "1", commitment: "plan" };
  const typedData = { message: { enrollmentId: "id", expiresAt: "100000" } };
  const challenge = { schema: "pirate.hosted-enrollment/1", enrollmentId: "id", expiresAt: 100000, typedData };
  const enrollment = { schema: challenge.schema, id: "id", expiresAt: 100000, plan: saved,
    inviteId: null, allowanceId: null, policyHash: "policy", noticeSha256: "notice" };
  const marker = "state/wizard/web2-wizard-initialized.json";
  const initialized = { schema: "pirate.web2-wizard-initialized/1", policyHash: "policy" };
  const original = { schema: "pirate.web2-wizard-original/1", phase: "prepared", pending: null, enrollment: null,
    installDraft: null, installPlan: null, installationCommitment: null, observation: null,
    controllerSignature: "0xab", policyHash: "policy", request, plan: saved, prepared: { ...challenge, enrollment } };
  const expectedFirst = { name: "Site", preparation: { profile: saved.profile, config: saved.config, uri: saved.uri },
    hostPolicy: { policy: 1 }, hostTrust: { keyId: "host" }, credential: { ref: "service" },
    signed: { primary: true, policyHash: "policy", noticeSha256: "notice", registrar: "r", registrarRevision: "1", commitment: "plan", challenge } };
  await save(wizard, original);
  assert.equal(first(), "refused", "missing initialization marker after save");
  await save(marker, { ...initialized, policyHash: "other" });
  assert.equal(first(), "refused", "mismatched initialization marker");
  await save(marker, initialized);
  await save(wizard, { ...original, prepared: null });
  assert.equal(first(), "refused", "otherwise valid approval without preparation");
  await save(wizard, original);
  assert.deepEqual(first(), expectedFirst);
  // Interrupted installation saves must refuse even when the prior original looks clean,
  // and must preserve every file on disk.
  const tmp1 = "state/wizard/.web2-save1.tmp";
  await save(tmp1, { ...original, installDraft: { draft: 1 }, pending: "installation-prepare" });
  assert.equal(first(), "refused", "interrupted draft save before rename with clean original");
  assert.equal(await readFile(at(wizard), "utf8"), JSON.stringify(original));
  assert.equal(await readFile(at(tmp1), "utf8"), JSON.stringify({ ...original, installDraft: { draft: 1 }, pending: "installation-prepare" }));
  await unlink(at(tmp1));
  await save(wizard, { ...original, installDraft: { draft: 1 }, pending: "installation-prepare" });
  assert.equal(first(), "refused", "interrupted draft save after rename");
  const tmp2 = "state/wizard/.web2-save2.tmp";
  await save(tmp2, { ...original, installDraft: { draft: 1 }, installPlan: { planId: "p1" }, pending: "installation-prepare" });
  assert.equal(first(), "refused", "interrupted plan save before rename");
  await unlink(at(tmp2));
  await save(wizard, { ...original, installDraft: { draft: 1 }, installPlan: { planId: "p1" }, pending: "installation-prepare" });
  assert.equal(first(), "refused", "plan present while installation-prepare is still pending");
  const settledInstall = { ...original, installDraft: { draft: 1 }, installPlan: { planId: "p1" }, pending: null };
  await save(wizard, settledInstall);
  const tmp3 = "state/wizard/.web2-save3.tmp";
  await save(tmp3, settledInstall);
  assert.equal(first(), "refused", "leftover temporary save file beside settled installation");
  await unlink(at(tmp3));
  assert.deepEqual(first(), expectedFirst, "clean completed installation-prepare preserves projection");
  await save(wizard, { ...original, installDraft: { draft: 1 }, installPlan: null });
  assert.equal(first(), "refused", "draft without installation plan");
  await save(wizard, { ...original, installDraft: null, installPlan: { planId: "p1" } });
  assert.equal(first(), "refused", "installation plan without draft");
  await save(wizard, { ...settledInstall, installationCommitment: { sig: "0xab" } });
  assert.equal(first(), "refused", "installation commitment already recorded");
  await save(wizard, { ...settledInstall, observation: { state: "running" } });
  assert.equal(first(), "refused", "installation observation already recorded");
  await save(wizard, { ...original, prepared: { ...original.prepared, expiresAt: 100001 } });
  assert.equal(first(), "refused", "changed outer deadline");
  await save(wizard, { ...original, controllerSignature: null });
  assert.deepEqual(first(), { waiting: true });
  await writeFile(at(wizard), "{}{}");
  assert.equal(ask(), "refused", "two records");
});
