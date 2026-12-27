// A signed, ready-to-apply site upgrade can outlive a later first Publish.
// The upgrade must preserve the attempt without sending or approving a write.
// The CLI and service control are real. The installation and IPNS are disposable.
import assert from "node:assert/strict";
import { cp, lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { createInstalledBootEntry } from "./fixtures/web2-upgrade-boot-entry.ts";
import { firstPublish } from "./fixtures/web2-upgrade-ens.ts";
import { createDisposableInstallationFixture, QUALIFIED_MIRROR_CID, runOperatorCli } from "./fixtures/web2-upgrade-installation.ts";

for (const applied of [false, true, "conflict", "legacy"] as const) {
  const outcome = applied === true ? "A visible" : applied === false ? "not applied" : applied;
  test(`retained ENS first Publish after site upgrade approval (${outcome})`, async t => {
    const f = await createDisposableInstallationFixture(t, { retainedEns: true });
    const boot = await createInstalledBootEntry(f);
    Object.assign(boot.gen1BackendConfigObj, {
      speech: { keyRef: "speech-vault-v1", keyGeneration: 1 }, ensMirrorAdmissionFile: f.ensMirrorAdmissionFile,
    });
    await boot.writeGen1BootEntry();
    const config = await f.writeCliConfig({ serviceConfigurationFile: boot.serviceConfigPath });
    const upgrade = () => runOperatorCli(config, "upgrade");
    const backend = () => readFile(boot.backendConfigPath, "utf8");
    const original = await backend(), before = await f.docker.readState();
    const page = await firstPublish(boot.backendConfigPath, f.gen1OriginalPlanBody.draft.enrollment.communityId, QUALIFIED_MIRROR_CID, applied);
    if (typeof applied === "boolean") {
      await writeFile(page.path, "{");
      assert.match((await upgrade()).stderr, /web2_upgrade_ens_journal_invalid/);
      assert.equal(await page.journal(), "{");
      await writeFile(page.path, page.saved);
      assert.equal(await backend(), original);
      // Neither a different Wizard directory nor a lease for another directory
      // can establish that the installed site has no outstanding publication.
      const changed = applied ? { wizardDirectory: f.root } : { controlDirectory: f.root };
      await writeFile(boot.backendConfigPath, JSON.stringify({ ...boot.gen1BackendConfigObj, ...changed }));
      assert.match((await upgrade()).stderr, /web2_upgrade_service_boot_entry_mismatch/);
      await boot.writeGen1BootEntry();
      assert.equal((await f.docker.readState()).counts.stop, before.counts.stop);
      await assert.rejects(lstat(join(f.dirs.plan, "web2-upgrade-journal.json")), { code: "ENOENT" });
      assert.equal(await backend(), original);
    }
    const upgraded = await upgrade();
    assert.equal(upgraded.exitCode, 0, upgraded.stderr);
    assert.deepEqual(JSON.parse(await backend()).bindingPolicy, f.successorPolicy);
    assert.equal(await page.journal(), page.saved);
    await page.checkHeld();
    if (applied === "conflict" || applied === "legacy") {
      if (applied === "conflict") assert.equal(await page.publish(), "unavailable");
      else await assert.rejects(page.publish(), /ens_mirror_verify_published_admission/);
      assert.equal(page.writes(), applied === "conflict" ? 0 : 1);
      assert.equal(await page.journal(), page.saved);
    } else {
      await page.resolve();
      if (applied) await page.loseRenewal();
    }
  });
}

test("a legacy first pin still works on its original policy and a lost renewal survives upgrade", async t => {
  const f = await createDisposableInstallationFixture(t, { retainedEns: true });
  const boot = await createInstalledBootEntry(f);
  Object.assign(boot.gen1BackendConfigObj, {
    speech: { keyRef: "speech-vault-v1", keyGeneration: 1 }, ensMirrorAdmissionFile: f.ensMirrorAdmissionFile,
  });
  await boot.writeGen1BootEntry();
  const serviceConfigurationFile = boot.serviceConfigPath;
  const page = await firstPublish(boot.backendConfigPath, f.gen1OriginalPlanBody.draft.enrollment.communityId, QUALIFIED_MIRROR_CID, "legacy");
  const policy = f.successorPolicy.body;
  const changed = signRecord({ ...policy, ensMirrorAdmissionSha256: "aa".repeat(32) }, f.trust, f.signingKey);
  const refused = await runOperatorCli(await f.writeCliConfig({ serviceConfigurationFile, successorPolicy: changed }), "upgrade");
  assert.match(refused.stderr, /web2_upgrade_ens_first_publish_pending/);
  assert.equal(await page.journal(), page.saved);
  await page.resolve();
  await page.loseRenewal();
  const settled = await page.journal();
  const upgraded = await runOperatorCli(await f.writeCliConfig({ serviceConfigurationFile }), "upgrade");
  assert.equal(upgraded.exitCode, 0, upgraded.stderr);
  assert.deepEqual(JSON.parse(await readFile(boot.backendConfigPath, "utf8")).bindingPolicy, f.successorPolicy);
  assert.equal(await page.journal(), settled);
});

test("the installed command checks both page pins under lease before promotion", async t => {
  const f = await createDisposableInstallationFixture(t, { retainedEns: "replace" });
  const boot = await createInstalledBootEntry(f);
  const { a, b, wizard, provider } = f.pages!;
  const { wizardDirectory } = boot.gen1BackendConfigObj;
  Object.assign(boot.gen1BackendConfigObj, {
    speech: { keyRef: "speech-vault-v1", keyGeneration: 1 }, ensMirrorAdmissionFile: a.file,
  });
  await boot.writeGen1BootEntry();
  await cp(join(wizard, "ens-mirror"), join(wizardDirectory, "ens-mirror"), { recursive: true });
  const journal = join(wizardDirectory, "ens-mirror/web2-ens-mirror-original.json");
  const saved = await readFile(journal);
  const before = await f.docker.readState();
  const config = await f.writeCliConfig({ serviceConfigurationFile: boot.serviceConfigPath, ensMirrorAdmissionFile: b.file });
  for (const file of [journal, a.file, b.body.carFile]) {
    const bytes = await readFile(file);
    await writeFile(file, file === journal ? JSON.stringify({ ...JSON.parse(bytes.toString()), targetConflict: true })
      : Buffer.concat([bytes, Buffer.from(" ")]));
    const refused = await runOperatorCli(config, "upgrade");
    assert.notEqual(refused.exitCode, 0);
    assert.match(refused.stderr, /ens_/);
    assert.equal((await f.docker.readState()).counts.stop, before.counts.stop);
    await writeFile(file, bytes);
  }
  const upgraded = await runOperatorCli(config, "upgrade");
  assert.equal(upgraded.exitCode, 0, upgraded.stderr);
  const backend = JSON.parse(await readFile(boot.backendConfigPath, "utf8"));
  assert.deepEqual(backend.bindingPolicy, f.successorPolicy);
  assert.equal(backend.ensMirrorAdmissionFile, b.file);
  assert.deepEqual(await readFile(journal), saved);
  assert.deepEqual(provider.writes, ["/ipfs/" + a.rootCid]);
});
