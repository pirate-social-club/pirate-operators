// Runs the real inspect() of managed-install-cloud.ts against the invented Cloudflare, with real receipts from managed-worker-update.mjs.
// Replaced by stand-ins: the encrypted Alchemy state, the community read, and the checks of signed admissions.
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { join } from "node:path"
import * as m from "./managed-worker-update.mjs"
import { A, MAIL, NAMESPACE, NEW, OLD, ORIGIN, P, R, TID, TOKEN, WID, clone, pack, root, uuid, world } from "./managed-worker-update.fixture.mjs"

const STAND_INS = {
  "../packages/release/managed-publishing-admission.ts": `export const managedDigest = x => x, managedPrivatePracticeTarget = () => null`,
  "../services/shared-recognition-configuration.ts": `export const readPinnedManagedCommunity = async () => ({ configurationRevision: 1, policies: { recognition: {} } })`,
  "./managed-install-stack.ts": `export const required = k => { if (!process.env[k]) throw Error("missing " + k); return process.env[k] }; export const stack = async (...all) => globalThis.deploying ? globalThis.deploying(all[3]) : structuredClone(globalThis.installedStack), preflightStack = async () => {}`,
  "./managed-web2-operations.ts": `export const recognitionMigrations = () => [{ name: "0001_recognition.sql" }]`,
}
// Only for the file under test. What it loads keeps the real modules, so a new import there needs no stand-in.
registerHooks({ resolve: (name, context, next) => STAND_INS[name] && context.parentURL?.endsWith("/harness/managed-install-cloud.ts")
  ? { url: "data:text/javascript," + encodeURIComponent(STAND_INS[name]), format: "module", shortCircuit: true } : next(name, context) })
const { cloud } = await import("./managed-install-cloud.ts"), { hashJson } = await import("../packages/community/common.ts")

let passed = 0, failed = 0
const t = async (name, f) => { try { await f(); passed++; console.log("pass " + name) } catch (e) { failed++; console.log("FAIL " + name + ": " + (e.stack ?? e)) } }
const loaded = { packageDir: OLD.dir, profileHash: OLD.hash, profile: { ...OLD.p, migrations: ["0001_managed.sql"], admissionMigrationName: "0002_admission.sql", admissionWindowRotationMigrationName: "0003_rotation.sql" },
  publishing: { origin: ORIGIN, registrations: [{ body: { scope: { communityId: "c" } } }] },
  recognition: { profile: {}, binding: { catalogOrigin: "https://api-v2.acrcloud.com", bucketId: "1", projectId: "2", accessKeySha256: "x" } } }
const config = { accountId: A, cloudTokenId: TID, bootstrapTokenId: "d".repeat(32), custody: { bindingDigest: "b" } }
globalThis.installedStack = { database: uuid(11), recognitionDatabase: uuid(12), queue: "5".repeat(32), recognitionQueue: "6".repeat(32),
  workers: [{ name: P, workerId: WID.publish, versionId: uuid(1) }, { name: R, workerId: WID.recognition, versionId: uuid(2) }] }
const catalog = path => path.endsWith("/buckets-status") ? { File: [{ nodes: { status: 1 }, buckets: [{ id: 1 }] }] }
  : path.includes("/base-projects/") ? { data: { id: 2, uid: 9, state: 1, region: "eu", buckets: [{ id: 1 }] } } : { data: { id: 1, uid: 9, state: 1, region: "eu", type: "File", access_permission: "private" } }

/** One inspection. `reviewed` is the receipt digest in the launcher's target, normally the same as the given one. */
async function inspect(w, use, { reviewed = use?.receipt, folder = use?.state, package: p = loaded } = {}) {
  const target = { accountId: A, prefix: P, profileHash: p.profileHash, packageDir: p.packageDir, bindingDigest: "b", operation: "inspect", ...(reviewed ? { workerUpdateState: folder, workerUpdateReceipt: reviewed } : {}) }
  const env = { CLOUDFLARE_ACCOUNT_ID: A, CLOUDFLARE_API_TOKEN: TOKEN, ACRCLOUD_CATALOG_TOKEN: "catalog", PIRATE_M4_SCOPE: "existing-only", PIRATE_M4_TOKEN_ID: TID, PIRATE_M4_OPERATION: "inspect",
    PIRATE_M4_TARGET_DIGEST: hashJson(target), PIRATE_M4_DEADLINE_MS: String(Date.now() + 600000), ...(use ? { PIRATE_MANAGED_WORKER_UPDATE_STATE: use.state, PIRATE_MANAGED_WORKER_UPDATE_RECEIPT: use.receipt } : {}) }
  for (const k of ["PIRATE_MANAGED_WORKER_UPDATE_STATE", "PIRATE_MANAGED_WORKER_UPDATE_RECEIPT"]) delete process.env[k]
  Object.assign(process.env, env); const writes = w.writes.length
  globalThis.fetch = async (u, o) => u.startsWith("https://api-v2.acrcloud.com/") ? { status: 200, redirected: false, arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(catalog(u))).buffer } : w.fetch(u, o)
  try { return (await cloud(config, "inspect").inspect(p)).readback } finally { assert.equal(w.writes.length, writes, "inspection must not write"); globalThis.fetch = () => { throw Error("network_used") } }
}
const refuses = async (f, cause, code = "install_version_changed") => { let e; try { await f() } catch (x) { e = x } assert(e, "not refused"); assert.equal(e.message, code, e.stack); if (cause) assert.equal(e.cause?.message, cause, e.cause?.stack) }
async function updated(o) { const w = world(o); await w.plan(); const r = await w.run("update"); return { w, use: { state: w.state, receipt: r.receipt }, versions: r.versions } }
/** Changes the receipt file; `sign` also selects the changed file by its new digest, as a mistaken reviewer would. */
function edit(x, change, sign) { const f = join(x.w.state, "applied-1.json"), r = JSON.parse(readFileSync(f)); change(r); writeFileSync(f, JSON.stringify(r)); return sign ? { ...x.use, receipt: m.sha(readFileSync(f)) } : x.use }

await t("creation is marked directly before it, and not when the plan fails or the time is over", async () => {
  const stateDir = mkdtempSync(join(root, "marker-")), mark = () => existsSync(join(stateDir, "creation-began.json")), id = config.bootstrapTokenId, full = { ...config, stateDir }
  for (const k of Object.keys(process.env)) if (k.startsWith("PIRATE_")) delete process.env[k]
  Object.assign(process.env, { CLOUDFLARE_ACCOUNT_ID: A, CLOUDFLARE_API_TOKEN: TOKEN, ACRCLOUD_CATALOG_TOKEN: "catalog", PIRATE_BOOTSTRAP_TOKEN_ID: id, PIRATE_BOOTSTRAP_PLAN_DIGEST: "plan", PIRATE_BOOTSTRAP_COMMITMENT: hashJson(full), PIRATE_BOOTSTRAP_DEADLINE_MS: String(Date.now() + 600000) })
  const empty = u => { const r = catalog(u); if (u.includes("/buckets/")) Object.assign(r.data, { num: 0, size: 0 }); return r }
  globalThis.fetch = async u => ({ status: 200, redirected: false, arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(u.endsWith("/tokens/verify") ? { success: true, errors: [], result: { id, status: "active", expires_on: new Date(Date.now() + 7200000).toISOString() } } : empty(u))).buffer })
  const real = Date.now
  try {
    const c = cloud(full, "deploy"); await c.preflight(loaded, "plan")
    globalThis.deploying = () => { throw Error("plan failed") }; await assert.rejects(c.deploy(loaded, {}), /plan failed/); assert.equal(mark(), false)
    globalThis.deploying = b => b.active(); Date.now = () => real() + 900000; await assert.rejects(c.deploy(loaded, {})); assert.equal(mark(), false); Date.now = real
    let before; globalThis.deploying = b => { before = mark(); b.active(); assert.equal(mark(), true) }; await c.deploy(loaded, {}); assert.equal(before, false)
    await assert.rejects(c.deploy(loaded, {}), { code: "EEXIST" })
  } finally { Date.now = real; delete globalThis.deploying; globalThis.fetch = () => { throw Error("network_used") }; for (const k of Object.keys(process.env)) if (k.startsWith("PIRATE_")) delete process.env[k] }
})
await t("an installed community that was never updated passes as before", async () => { const r = await inspect(world()); assert.equal(r.publishingWorker.versionId, uuid(1)); assert.equal(r.publishingWorker.bundleSha256, OLD.p.bundles[0].sha256) })
await t("(a) an updated version without a receipt is refused", async () => { const { w } = await updated(); await refuses(() => inspect(w)) })
await t("(a) a version nobody recorded is refused, with and without the receipt", async () => { const { w, use } = await updated(), v = clone(w.versionOf(P)); v.id = uuid(77); v.number = w.number++; w.workers[P].versions[v.id] = v; w.push(P, v.id); await refuses(() => inspect(w)); await refuses(() => inspect(w, use), "new_version_unexpected") })
await t("(b) a changed receipt is refused by its digest", async () => { const x = await updated(); await refuses(() => inspect(x.w, edit(x, r => { r.acknowledged = "x" })), "receipt_digest_mismatch") })
const zero = "0".repeat(64)
for (const [name, change, cause] of [
  ["wrong old digest", r => r.workers.publish.installed.sha256 = zero, "receipt_names_other_workers"], ["wrong old version", r => r.workers.publish.installed.version = uuid(9), "receipt_names_other_workers"],
  ["wrong new digest", r => r.workers.publish.live.sha256 = zero, "receipt_names_other_workers"], ["wrong live version", r => r.workers.publish.live.version = uuid(9), "receipt_names_other_workers"], ["zones that were not checked", r => r.zonesChecked = "no zone checked", "receipt_invalid"], ["wrong version list", r => r.versions.publish = uuid(9), "receipt_invalid"],
  ["another community", r => r.prefix = "pirate-other", "receipt_is_for_another_install"], ["another account", r => r.accountId = zero.slice(32), "receipt_is_for_another_install"], ["another package", r => r.profileHash = "0x" + zero, "receipt_is_for_another_install"],
  ["old schema", r => r.schema = "pirate.managed-worker-update-receipt/1", "receipt_invalid"], ["another plan", r => r.digest = zero, "state_file_not_private"], ["no workers", r => delete r.workers, "receipt_invalid"]])
  await t("(b) refused even when the changed receipt is the selected one: " + name, async () => { const x = await updated(); await refuses(() => inspect(x.w, edit(x, change, true)), cause) })
await t("(b) a forged but consistent set of files is refused by the live bundle", async () => { const x = await updated(), dir = x.w.state, read = n => JSON.parse(readFileSync(join(dir, n))), write = (n, v) => writeFileSync(join(dir, n), JSON.stringify(v), { mode: 0o600 })
  const p = read(`plan-${x.w.digest}.json`); p.next.publish = zero; const digest = m.digestOf(p); write(`plan-${digest}.json`, p); for (const n of ["intent-1.json", "uploaded-1.json"]) write(n, { ...read(n), digest })
  await refuses(() => inspect(x.w, edit(x, r => { r.digest = digest; r.workers.publish.live.sha256 = zero }, true)), "new_bundle_digest_mismatch") })
await t("(b) the receipt must be in the target the launcher reviewed", async () => { const { w, use } = await updated(); await refuses(() => inspect(w, use, { reviewed: null }), undefined, "install_cloud_scope_changed"); await refuses(() => inspect(w, use, { reviewed: zero }), undefined, "install_cloud_scope_changed"); await refuses(() => inspect(w, use, { folder: "/other" }), undefined, "install_cloud_scope_changed") })
await t("(b) receipt or folder readable by others is refused", async () => { let x = await updated(); chmodSync(join(x.w.state, "applied-1.json"), 0o644); await refuses(() => inspect(x.w, x.use), "state_file_not_private"); x = await updated(); chmodSync(x.w.state, 0o755); await refuses(() => inspect(x.w, x.use), "state_folder_not_private") })
await t("(b) a receipt from another folder, for another release, is refused", async () => { const x = await updated(), y = await updated({ next: pack("elsewhere") }); await refuses(() => inspect(x.w, y.use), "new_bundle_digest_mismatch"); await refuses(() => inspect(x.w, { state: x.w.state, receipt: y.use.receipt }), "receipt_digest_mismatch") })

await t("(c) the verified receipt lets the inspection pass and reports what serves", async () => { const { w, use, versions } = await updated(), r = await inspect(w, use); assert.equal(r.publishingWorker.versionId, versions.publish); assert.equal(r.recognitionWorker.versionId, versions.recognition); assert.equal(r.publishingWorker.bundleSha256, NEW.p.bundles[0].sha256); assert.equal(r.recognitionWorker.bundleSha256, NEW.p.bundles[1].sha256) })
await t("(c) an update of one Worker passes and the other keeps its installed version", async () => { const { w, use, versions } = await updated({ next: pack("half", { code: { recognition: "// recognition old" } }) }), r = await inspect(w, use); assert.equal(r.publishingWorker.versionId, versions.publish); assert.equal(r.recognitionWorker.versionId, uuid(2)) })
await t("(c) a second update still names the installed version; the first receipt is stale", async () => { const x = await updated(), next = pack("third"), f = JSON.parse(readFileSync(x.w.file)); writeFileSync(x.w.file, JSON.stringify({ ...f, running: NEW.dir, target: next.dir })); await x.w.plan(); const r = await x.w.run("update")
  assert.equal(JSON.parse(readFileSync(join(x.w.state, "applied-2.json"))).workers.publish.installed.version, uuid(1)); assert.equal((await inspect(x.w, { state: x.w.state, receipt: r.receipt })).publishingWorker.versionId, r.versions.publish); await refuses(() => inspect(x.w, x.use), "a_later_attempt_exists") })
await t("(c) the updated package instead of the installed one is refused", async () => { const { w, use } = await updated(); await refuses(() => inspect(w, use, { package: { ...loaded, packageDir: NEW.dir, profileHash: NEW.hash, profile: { ...loaded.profile, bundles: NEW.p.bundles } } }), "receipt_is_for_another_install") })

for (const [name, change] of Object.entries({
  "binding added": w => w.versionOf(P).bindings.push({ name: "EXTRA", type: "plain_text", text: "x" }), "profile hash": w => w.versionOf(P).bindings.find(b => b.name === "SERVICE_PROFILE_HASH").text = NEW.hash, "secret removed": w => w.versionOf(R).bindings.pop(),
  "limits": w => w.versionOf(P).limits.cpu_ms = 1, "query redaction": w => w.versionOf(P).observability.redactQueryString = false, "route": w => w.routes[0].pattern = "z.example/*", "route added": w => w.routes.push({ id: "r3", pattern: "n", script: R }),
  "custom domain": w => w.workers[R].domains.push({ service: R, hostname: "h" }), "workers.dev": w => w.workers[P].subdomain.enabled = false, "previews": w => w.workers[P].subdomain.previews_enabled = true, "cron": w => w.workers[P].crons[0].cron = "0 * * * *",
  "queue": w => w.queues[0].settings.delivery_paused = true, "consumer": w => w.queues[1].full[0].settings.batch_size = 5, "another queue": w => w.queues.push({ queue_id: "7".repeat(32), queue_name: "x", producers: [{ script: P }] }),
  "database ledger": w => w.dbs[uuid(11)].ledger.push({ id: 4, name: "n", hash: "h" }), "public media": w => w.managed.enabled = true, "Worker logging": w => w.workers[P].record.observability.enabled = false }))
  await t("nothing else may differ, even with the receipt: " + name, async () => { const { w, use } = await updated(); change(w); await refuses(() => inspect(w, use)) })
await t("without zones the receipt is accepted, says so, and no zone is read", async () => { const { w, use, versions } = await updated({ target: { zoneIds: [] } }); assert.equal(JSON.parse(readFileSync(join(w.state, "applied-1.json"))).zonesChecked, "no zone checked"); assert.equal((await inspect(w, use)).publishingWorker.versionId, versions.publish); assert(!w.calls.some(c => c.includes("/zones/"))) })
await t("without zones everything else is still compared", async () => { const { w, use } = await updated({ target: { zoneIds: [] } }); w.workers[R].domains.push({ service: R, hostname: "h" }); await refuses(() => inspect(w, use), "resources_or_settings_changed") })
// Reads run at the same time. A deployment made during the slowest of them must still be seen.
for (const slow of ["?include=modules", "/query", "/subdomain"]) for (const name of [P, R])
  await t(`a deployment during the reads is refused: ${name === P ? "publish" : "recognition"} ${slow}`, async () => {
    const w = world(), get = w.fetch, own = [name + "/", WID[name === P ? "publish" : "recognition"], uuid(name === P ? 11 : 12)]
    let deployed = false
    w.fetch = async (u, o) => { const r = await get(u, o); if (deployed || !u.endsWith(slow) || !own.some(x => u.includes(x))) return r
      deployed = true; await new Promise(f => setTimeout(f, 50)); w.push(name, uuid(99)); return r }
    await refuses(() => inspect(w)); assert(deployed) })
await t("a refused provider read keeps its own error", async () => { const { w, use } = await updated(), get = w.fetch; w.fetch = async (u, o) => u.includes("/zones/") ? { status: 403, redirected: false, arrayBuffer: async () => new TextEncoder().encode("{}").buffer } : get(u, o); await refuses(() => inspect(w, use), undefined, "install_provider_refused") })

await t("(d) after a rollback the inspection passes without and with the old receipt", async () => { const { w, use } = await updated(); await w.run("rollback"); for (const u of [undefined, use]) { const r = await inspect(w, u); assert.equal(r.publishingWorker.versionId, uuid(1)); assert.equal(r.publishingWorker.bundleSha256, OLD.p.bundles[0].sha256) } })
await t("(d) an update after a rollback needs its own receipt", async () => { const { w, use } = await updated(); await w.run("rollback"); await w.plan(); const r = await w.run("update"); await refuses(() => inspect(w, use), "receipt_was_rolled_back"); assert.equal((await inspect(w, { state: w.state, receipt: r.receipt })).publishingWorker.versionId, r.versions.publish) })
await t("(d) half rolled back is refused", async () => { const { w, use } = await updated(); w.push(P, uuid(1)); await refuses(() => inspect(w, use), "new_version_unexpected"); await refuses(() => inspect(w)) })
await t("half of the receipt settings is refused", async () => { const { w, use } = await updated(); await refuses(() => inspect(w, { state: use.state, receipt: "" }), undefined, "install_worker_update_invalid") })
await t("a recognition Worker with a Mailbox passes before, after and without its update, and another namespace does not", async () => {
  const p = { ...loaded, packageDir: MAIL.old.dir, profileHash: MAIL.old.hash, profile: { ...loaded.profile, ...MAIL.old.p } }, mail = globalThis.installedStack.workers[1]; mail.mailboxNamespaceId = NAMESPACE
  try { const { w, use, versions } = await updated(MAIL); await refuses(() => inspect(w, undefined, { package: p })); const r = await inspect(w, use, { package: p }); assert.equal(r.recognitionWorker.versionId, versions.recognition); assert.deepEqual(r.recognitionWorker.mailbox, { scriptName: R, className: "Mailbox", storage: "sqlite", namespaceId: NAMESPACE })
    const b = w.versionOf(R).bindings.find(x => x.type === "durable_object_namespace"); b.namespace_id = "8".repeat(32); await refuses(() => inspect(w, use, { package: p }), "new_version_changes_more_than_the_script"); b.namespace_id = NAMESPACE
    // The change can first be visible at receipt verification or only on the installer's final read.
    for (const at of [1, 2]) {
      let reads = 0
      w.hooks.before = (_, path) => {
        if (path.includes("/versions/" + versions.recognition) && ++reads === at) w.versionOf(R).exports_reconciliation.created = ["Mailbox"]
      }
      if (at === 1) await refuses(() => inspect(w, use, { package: p }), "upload_changes_the_mailbox")
      else await refuses(() => inspect(w, use, { package: p }), undefined, "install_mailbox_version_changed")
      w.versionOf(R).exports_reconciliation.created = []
    }
    w.hooks = {}
    await w.run("rollback"); assert.equal((await inspect(w, undefined, { package: p })).recognitionWorker.versionId, uuid(2)) } finally { delete mail.mailboxNamespaceId } })
rmSync(root, { recursive: true, force: true })
console.log(`${passed} passed, ${failed} failed`); process.exitCode = failed ? 1 : 0
