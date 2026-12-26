// A signed, ready-to-apply site upgrade can outlive a later first Publish.
// The upgrade must preserve the attempt without sending or approving a write.
// The CLI and service control are real. The installation and IPNS are disposable.
import assert from "node:assert/strict";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { canonicalDigest, signRecord } from "../deploy/linux/installed-records.ts";
import { createInstalledBootEntry } from "./fixtures/web2-upgrade-boot-entry.ts";
import { firstPublish, installedPages, setupPage } from "./fixtures/web2-upgrade-ens.ts";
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

async function publishedInstallation(t: import("node:test").TestContext) {
  const f = await createDisposableInstallationFixture(t, { retainedEns: "published" });
  const boot = await createInstalledBootEntry(f);
  Object.assign(boot.gen1BackendConfigObj, {
    speech: { keyRef: "speech-vault-v1", keyGeneration: 1 }, ensMirrorAdmissionFile: f.ensMirrorAdmissionFile,
  });
  await boot.writeGen1BootEntry();
  const community = f.gen1OriginalPlanBody.draft.enrollment.communityId;
  const pages = await installedPages(boot.backendConfigPath, community);
  return { f, boot, community, pages };
}

test("installed ENS page A renews after a site-only promotion to B", async t => {
  const { f, boot, pages } = await publishedInstallation(t);
  const config = await f.writeCliConfig({ serviceConfigurationFile: boot.serviceConfigPath });
  const result = await runOperatorCli(config, "upgrade");
  assert.equal(result.exitCode, 0, result.stderr);
  const installed = JSON.parse(await readFile(boot.backendConfigPath, "utf8"));
  assert.deepEqual(installed.bindingPolicy, f.successorPolicy);
  assert.equal(installed.ensMirrorAdmissionFile, pages.prior.ensMirrorAdmissionFile);
  assert.equal(await pages.journal(), pages.before);
  assert.deepEqual(pages.provider.calls, []);
  assert.equal(await pages.act("renew"), "renewed");
  assert.equal(pages.provider.target(), "/ipfs/" + pages.a);
  assert.deepEqual(pages.provider.calls.filter(call => call === "name/publish" || call === "key/gen"), ["name/publish"]);
});

test("installed ENS page promotion checks both archives and a fresh journal before stopping", async t => {
  const { f, boot, pages, community } = await publishedInstallation(t);
  const b = await setupPage(f.root, f.priorPolicy.body, f.trust, f.signingKey, community, f.gen2Bootstrap.body, true);
  const next = structuredClone(f.successorPolicy.body);
  next.graph.applicationBindings.find(row => row.name === "COMMUNITY_MIRRORS_JSON")!.text = JSON.stringify([pages.a, b.rootCid]);
  const successorPolicy = signRecord({ ...next, ensMirrorAdmissionSha256: b.sha256, ensPrevious: {
    folder: basename(dirname(pages.prior.ensMirrorAdmissionFile)), records: "signed", policyDigest: canonicalDigest(f.priorPolicy),
  } }, f.trust, f.signingKey);
  const config = await f.writeCliConfig({ serviceConfigurationFile: boot.serviceConfigPath, successorPolicy, ensMirrorAdmissionFile: b.file });
  const upgrade = () => runOperatorCli(config, "upgrade");
  const before = await f.docker.readState();
  await writeFile(b.carFile, "changed");
  assert.match((await upgrade()).stderr, /web2_upgrade_ens_page_unproved/);
  await writeFile(b.carFile, "next archive");
  const pending = JSON.stringify({ ...JSON.parse(pages.before), targetConflict: true });
  await writeFile(pages.path, pending);
  assert.match((await upgrade()).stderr, /web2_upgrade_ens_page_unproved/);
  assert.equal(await pages.journal(), pending);
  assert.equal((await f.docker.readState()).counts.stop, before.counts.stop);
  await writeFile(pages.path, pages.before);
  const result = await upgrade();
  assert.equal(result.exitCode, 0, result.stderr);
  const installed = JSON.parse(await readFile(boot.backendConfigPath, "utf8"));
  assert.deepEqual(installed.bindingPolicy, successorPolicy);
  assert.equal(installed.ensMirrorAdmissionFile, b.file);
  assert.equal(await pages.journal(), pages.before);
  assert.deepEqual(pages.provider.calls, []);
  pages.provider.nextArchive(b.rootCid);
  assert.equal(await pages.act("renew"), "renewed");
  assert.equal(pages.provider.target(), "/ipfs/" + pages.a);
  await assert.rejects(pages.act("decline", b.rootCid), /confirmation_required/);
  assert.equal(await pages.act("publish", b.rootCid), "published");
  assert.equal(await pages.act("renew"), "renewed");
  assert.equal(pages.provider.target(), "/ipfs/" + b.rootCid);
  assert.deepEqual(pages.provider.calls.filter(call => call === "name/publish" || call === "key/gen"), Array(3).fill("name/publish"));
});
