import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { parsePlan, planDocument } from "../packages/community/hosted-enrollment.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { selectionFor, type ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { ownerBudgetKey, ownerGrantDigest } from "../packages/release/owner-grant.ts";
import { configuredPublishingAdmission } from "../services/managed-publishing-admission.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";

async function history(t: TestContext) {
  const db = openSqliteD1(":memory:");
  t.after(() => db.close());
  const migrations = new URL("../central/stack/migrations/publishing/", import.meta.url);
  for (const name of (await readdir(migrations)).filter(name => name.endsWith(".sql")).sort())
    await db.exec(await readFile(new URL(name, migrations), "utf8"));

  const f = await renewalFixture();
  const config = f.config("current", f.clock.now - 30, f.clock.now + 600);
  const current = config.registrations[0].body;
  await db.prepare("INSERT INTO managed_publishing_installation VALUES(?,?,?)")
    .bind(config.origin, config.journal.epoch, config.journal.restoreAnchorSha256).run();
  const service = configuredPublishingAdmission({
    DB: db as unknown as D1Database,
    MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(config),
    SERVICE_CONFIGURATION_TRUST_JSON: canonical(f.service.trust),
  });
  async function attach(r: ManagedPublishingRegistration, state = "superseded") {
    const selection = selectionFor(r);
    await db.prepare("INSERT INTO managed_publishing_registrations VALUES(?,?,?,?)")
      .bind(r.admissionReference, r.scope.enrollmentId, canonical(f.service.sign(r)), state).run();
    await db.prepare("INSERT INTO managed_publishing_admissions VALUES(?,?,?,?,?,'attached',?)")
      .bind(r.scope.enrollmentId, r.admissionReference, selection.selectionDigest, canonical(selection),
        canonical(r), r.grant.validFrom).run();
  }
  async function reserve(job: string, { scope, period, asset }: ReturnType<typeof ownerBudgetKey>) {
    await db.prepare("INSERT OR IGNORE INTO spending_budgets(scope,period,asset,ceiling) VALUES(?,?,?,'2')")
      .bind(scope, period, asset).run();
    await db.prepare("INSERT INTO spending_reservations VALUES(?,?,?,?,?,'1','1','settled')")
      .bind("owner-song:" + job, scope, period, asset, hashText(job)).run();
  }
  function prior(i: number) {
    const start = current.grant.validFrom - i * 60;
    return f.config("prior-" + i, start, start + 60).registrations[0].body;
  }
  const read = (job?: string) => service.forCommunity(f.scope.communityId, "read", job);
  return { db, current, prior, attach, reserve, read, service };
}

test("102 attached windows select the reserved original at either end and the active window for fresh work", async t => {
  const { db, current, prior, attach, reserve, read } = await history(t);
  for (let i = 101; i > 0; i--) await attach(prior(i));
  await attach(current, "active");
  await reserve("oldest", ownerBudgetKey(prior(101).grant, "songs"));
  await reserve("latest", ownerBudgetKey(current.grant, "songs"));
  await reserve("fresh", ownerBudgetKey(prior(1).grant, "pin_adds"));
  for (const reverse of ["OFF", "ON"]) {
    await db.exec("PRAGMA reverse_unordered_selects=" + reverse);
    assert.deepEqual(await read("latest"), current);
    assert.deepEqual(await read("oldest"), prior(101));
    assert.deepEqual(await read("fresh"), current);
    assert.deepEqual(await read(), current);
  }
});

test("102 distinct communities each retain a single fallback and cannot borrow another site's reservation", async t => {
  const { current, attach, reserve, read, service } = await history(t);
  const original = parsePlan(current.registrationOriginal.plan);
  const sites = [current];
  for (let i = 1; i <= 101; i++) {
    const r = structuredClone(current);
    const communityKey = hashText("site-" + i), communityId = directoryInstanceId(6343, communityKey);
    r.admissionReference = "site-" + i;
    const config = { ...original.config, communityKey, communityId };
    const pin = await preparePin(new TextEncoder().encode(canonical(config)), "application/json");
    const plan = prepareWeb2Registration({ ...original.profile, communityKey, communityId }, config, pin.uri,
      original.registrar, original.registrarRevision);
    r.configurationSha256 = hashJson(config);
    r.registrationOriginal.plan = planDocument(plan);
    r.deployment.directoryProfile = { ...r.deployment.directoryProfile, communityKey, communityId };
    r.scope = { ...r.scope, communityId, enrollmentId: hashText("hosted-enrollment:" + plan.commitment),
      deploymentDigest: hashJson(r.deployment) };
    r.grant = { ...r.grant, communityId };
    r.grant.sha256 = ownerGrantDigest(r.grant);
    await attach(r);
    sites.push(r);
  }
  await attach(current);
  for (const site of sites) assert.deepEqual(await service.forCommunity(site.scope.communityId, "read"), site);
  await reserve("local", ownerBudgetKey(current.grant, "songs"));
  await reserve("foreign", ownerBudgetKey(sites[1].grant, "songs"));
  assert.deepEqual(await read("local"), current);
  await assert.rejects(read("foreign"), /managed_attachment_unavailable/);
  await assert.rejects(service.forCommunity(current.scope.communityId, "effect"), /managed_attachment_unavailable/);
});

test("a reservation cannot fall back on a different scope, period or ambiguous original", async t => {
  const { current, prior, attach, reserve, read } = await history(t);
  const old = prior(1), key = ownerBudgetKey(old.grant, "songs");
  await attach(old);
  await attach(current, "active");
  await reserve("wrong-owner", { ...key, scope: key.scope.replace(old.grant.ownerWallet, "0x" + "1".repeat(40)) });
  await reserve("missing", ownerBudgetKey(prior(2).grant, "songs"));
  await assert.rejects(read("wrong-owner"), /managed_attachment_unavailable/);
  await assert.rejects(read("missing"), /managed_attachment_unavailable/);
  await reserve("duplicate", key);
  await reserve("duplicate", ownerBudgetKey(current.grant, "songs"));
  await assert.rejects(read("duplicate"), /managed_original_conflict/);
  await reserve("old", key);
  await attach({ ...old, admissionReference: "same-window" });
  await assert.rejects(read("old"), /managed_attachment_unavailable/);
});

test("two active originals for one community cannot select a fresh grant", async t => {
  const { current, prior, attach, read } = await history(t);
  await attach(current, "active");
  const other = prior(1);
  other.scope = { ...other.scope, enrollmentId: hashText("other") };
  await attach(other, "active");
  await assert.rejects(read(), /managed_attachment_unavailable/);
});

test("retained reads require a unique fallback, authenticated original and matching journal", async t => {
  const { db, current, prior, attach, reserve, read } = await history(t);
  const old = prior(1);
  await attach(old);
  await attach(current);
  await assert.rejects(read(), /managed_attachment_unavailable/);
  await reserve("old", ownerBudgetKey(old.grant, "songs"));
  await db.exec("UPDATE managed_publishing_registrations SET original_id='other' WHERE admission_reference='prior-1'");
  await assert.rejects(read("old"), /managed_original_conflict/);
  await db.prepare("UPDATE managed_publishing_registrations SET original_id=? WHERE admission_reference='prior-1'")
    .bind(old.scope.enrollmentId).run();
  await db.exec("UPDATE managed_publishing_admissions SET selection_json='{}' WHERE admission_reference='prior-1'");
  await assert.rejects(read("old"), /managed_original_unavailable/);
  await db.exec(`UPDATE managed_publishing_registrations SET record_json=json_set(record_json,
    '$.body.moderation.requestCap', 2) WHERE admission_reference='prior-1'`);
  await assert.rejects(read("old"), /record_signature_invalid/);
});
