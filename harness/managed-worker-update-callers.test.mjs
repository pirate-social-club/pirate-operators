// Both real callers of the inspection, end to end, against the invented Cloudflare and with real receipts:
// runInstallation() of managed-install.ts, and recoveryCommand() of recognition-recovery-cli.ts through its own default way of opening the install.
// Real as well: managed-install-cloud.ts, managed-web2-operations.ts with its lock and receipts, managed-worker-update.mjs and the shared helpers.
// Replaced, only for these four files: signature checks, owner grant, public community read, encrypted Alchemy state, package builder and the song report.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { join } from "node:path"
import { A, ORIGIN, P, R, TID, TOKEN, WID, clone, pack, put, root, uuid, world } from "./managed-worker-update.fixture.mjs"

const OURS = ["managed-install.ts", "managed-install-cloud.ts", "managed-web2-operations.ts", "recognition-recovery-cli.ts"]
const STAND_INS = {
  "../packages/release/managed-publishing-admission.ts": `export const managedDigest = x => { if (!/^0x[0-9a-f]{64}$/.test(x ?? "")) throw Error("digest"); return x }
    export const managedPublishingConfiguration = x => x, managedPrivatePracticeTarget = () => null, selectionFor = () => ({}); export class ManagedPublishingJournal {}`,
  "../packages/release/owner-grant.ts": `export const ownerBudgetCeiling = () => "0", ownerBudgetKey = () => ({}), ownerLimitsDigest = () => "", requireOwnerGrantTime = () => {}`,
  "../packages/community/hosted-enrollment.ts": `export const parsePlan = x => x, parsePolicyDocument = x => x`,
  "../services/shared-recognition-configuration.ts": `export const trustedRecognitionConfiguration = x => x, readPinnedManagedCommunity = async r => ({ configurationRevision: 1, policies: r.registrationOriginal.plan.config.policies })`,
  "./managed-install-stack.ts": `export const required = k => { if (!process.env[k]) throw Error("missing " + k); return process.env[k] }; export const stack = async () => structuredClone(globalThis.installedStack), preflightStack = async () => {}`,
  "./managed-package.ts": `export { checkRecognitionPolicy, reviewedWorkerKind } from ${JSON.stringify(new URL("managed-package.ts", import.meta.url).href)}; export const managedFreshStackIdentity = x => x`,
  "../packages/recognition/operator-recovery.ts": `export const inspectRecognition = async () => ({ status: "gate_open" }), resolveRecognition = async () => { throw Error("not used") }`,
}
registerHooks({ resolve: (name, context, next) => STAND_INS[name] && OURS.some(f => context.parentURL?.endsWith("/harness/" + f))
  ? { url: "data:text/javascript," + encodeURIComponent(STAND_INS[name]), format: "module", shortCircuit: true } : next(name, context) })
const { canonical, hashJson, hashText } = await import("../packages/community/common.ts")
const { runInstallation } = await import("./managed-install.ts"), { recoveryCommand } = await import("./recognition-recovery-cli.ts"), { cloud } = await import("./managed-install-cloud.ts")
globalThis.fetch = () => { throw Error("network_used") }

let passed = 0, failed = 0
const t = async (name, f) => { try { await f(); passed++; console.log("pass " + name) } catch (e) { failed++; console.log("FAIL " + name + ": " + (e.stack ?? e)) } }
const refuses = async (f, code) => { let e; try { await f() } catch (x) { e = x } assert(e, "not refused"); assert.equal(e.code ?? e.message, code, e.stack) }

// ---- one installed community
const binding = { namespace: "songs", catalogOrigin: "https://api-v2.acrcloud.com", bucketId: "1", projectId: "2", accessKeySha256: "x" }
const profile = { namespace: "songs", sha256: hashText("recognition profile"), providerBindingSha256: hashJson(binding) }, journal = { epoch: "e1", restoreAnchorSha256: hashText("anchor") }
const plan = { config: { communityId: "community", policies: { recognition: profile } } }
const signed = { body: { scope: { hostInstallationId: "installation", communityId: "community", enrollmentId: "enrollment" }, registrationOriginal: { plan }, configurationSha256: hashJson(plan.config),
  deployment: { directoryProfile: { directory: "directory" } }, grant: { sha256: "grant" }, admissionReference: "admission" } }
const source = { "apps/managed-moderation/migrations/0001_managed.sql": hashText("one"), "packages/release/schema/managed-publishing-admission.sql": hashText("three"), "packages/release/schema/managed-publishing-admission-window-rotation.sql": hashText("four"), "packages/recognition/schema.sql": hashText("two") }
const extra = { schema: "pirate.managed-web2-services-package/1", identity: { prefix: P, packageProfile: "managed-web2", planId: hashText("plan"), state: { store: "pirate-encrypted-local", stack: P } },
  publishing: { origin: ORIGIN, registrations: [signed], disabledAdmissionReferences: [], journal }, recognition: { communities: [signed], profile, binding, journal },
  migrations: ["0001_managed.sql"], admissionMigrationName: "0002_admission.sql", admissionWindowRotationMigrationName: "0003_rotation.sql", recognitionMigrationName: "0001_recognition.sql",
  sourceHashes: { "apps/managed-moderation/alchemy.run.ts": "0x1", ...source } }
const release = (label, more) => pack(label, { extra, serialize: canonical, ...more }), INSTALLED = release("installed"), NEXT = release("next")
globalThis.installedStack = { database: uuid(11), recognitionDatabase: uuid(12), queue: "5".repeat(32), recognitionQueue: "6".repeat(32),
  workers: [{ name: P, workerId: WID.publish, versionId: uuid(1) }, { name: R, workerId: WID.recognition, versionId: uuid(2) }] }
const catalog = path => path.endsWith("/buckets-status") ? { File: [{ nodes: { status: 1 }, buckets: [{ id: 1 }] }] }
  : path.includes("/base-projects/") ? { data: { id: 2, uid: 9, state: 1, region: "eu", buckets: [{ id: 1 }] } } : { data: { id: 1, uid: 9, state: 1, region: "eu", type: "File", access_permission: "private" } }
const NAMES = ["PIRATE_MANAGED_WORKER_UPDATE_STATE", "PIRATE_MANAGED_WORKER_UPDATE_RECEIPT"]

/** Installs with the real `intent` and `deploy` actions, so the original deploy receipt is the real one. */
async function install(o = {}) {
  const w = world({ old: INSTALLED, next: NEXT, ...o }), stateDir = mkdtempSync(join(root, "i-"))
  const proof = { schema: "pirate.managed-catalog-custody/1", accountId: A, installationId: "installation", profileHash: INSTALLED.hash, binding, writer: R,
    httpWriters: [], scheduledWriters: [], queueWriters: [], externalWriters: [], evidenceDigest: hashText("evidence") }
  const config = { packageDir: INSTALLED.dir, stateDir, profileHash: INSTALLED.hash, accountId: A, cloudTokenId: TID, bootstrapTokenId: "d".repeat(32), installationId: "installation",
    registrationDigest: hashJson(signed), serviceTrust: INSTALLED.p.trust, hostTrust: {}, inputsTrust: {}, publisherPolicy: { deployment: { directory: "directory" } }, planId: "plan", planDigest: "7".repeat(64),
    draftDigest: hashText("draft"), custody: { bindingDigest: hashJson(binding), writers: [R], inventoryDigest: hashJson(proof) } }
  put(stateDir, "catalog-custody.json", canonical(proof)); const file = join(root, "config-" + stateDir.slice(-6) + ".json"); writeFileSync(file, canonical(config), { mode: 0o600 })
  w.rows = sql => sql.includes("shared_recognition_installation") ? [{ namespace: profile.namespace, profile_sha256: profile.sha256, journal_epoch: journal.epoch, restore_anchor_sha256: journal.restoreAnchorSha256 }] : undefined
  const commitment = hashJson(config), receipt = join(stateDir, "deployment-verified.json")
  /** The environment that managed-machine.ts gives to the command it starts. */
  async function launched(operation, use, f) {
    const target = { accountId: A, prefix: P, profileHash: INSTALLED.hash, packageDir: INSTALLED.dir, bindingDigest: config.custody.bindingDigest, operation, ...(use ? { workerUpdateState: use.state, workerUpdateReceipt: use.receipt } : {}) }
    for (const k of NAMES) delete process.env[k]
    Object.assign(process.env, { CLOUDFLARE_ACCOUNT_ID: A, CLOUDFLARE_API_TOKEN: TOKEN, ACRCLOUD_CATALOG_TOKEN: "catalog", PIRATE_M4_SCOPE: "existing-only", PIRATE_M4_TOKEN_ID: TID, PIRATE_M4_OPERATION: operation,
      PIRATE_M4_TARGET_DIGEST: hashJson(target), PIRATE_M4_DEADLINE_MS: String(Date.now() + 600000), ...(use ? { [NAMES[0]]: use.state, [NAMES[1]]: use.receipt } : {}) })
    const writes = w.writes.length
    globalThis.fetch = async (u, o) => u.startsWith("https://api-v2.acrcloud.com/") ? { status: 200, redirected: false, arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(catalog(u))).buffer } : w.fetch(u, o)
    try { return await f() } finally { globalThis.fetch = () => { throw Error("network_used") }; assert.equal(w.writes.length, writes, "a caller must not deploy") }
  }
  /** `change` alters what the inspection returns, to show that the caller itself refuses. */
  const installer = (action, use, change = x => x) => launched(action === "deploy" ? "recover" : action, use, () => runInstallation(action, config, action === "intent" ? undefined : commitment,
    { deploy: async () => {}, inspect: async loaded => change(await cloud(config, action === "deploy" ? "recover" : action).inspect(loaded)) }))
  const recovery = use => launched("recognition-inspect", use, () => recoveryCommand(["--action", "recognition-inspect", "--config", file, "--commitment", commitment]))
  await installer("intent"); await installer("deploy"); const original = readFileSync(receipt, "utf8")
  assert.equal(JSON.parse(original).publishingWorker.versionId, uuid(1)); assert.equal(JSON.parse(original).publishingWorker.bundleSha256, INSTALLED.p.bundles[0].sha256)
  const callers = { "managed-install": use => installer("recover", use), "recognition-recovery": recovery }
  const accepts = async use => { assert.deepEqual(await callers["managed-install"](use), { action: "recover", commitment }); assert.equal((await callers["recognition-recovery"](use)).status, "gate_open"); assert.equal(readFileSync(receipt, "utf8"), original, "the original receipt stays") }
  const refusesBoth = async (use, code) => { for (const [name, call] of Object.entries(callers)) await refuses(() => call(use), code).catch(e => { e.message = name + ": " + e.message; throw e }) }
  const update = async () => { await w.plan(); const r = await w.run("update"); return { state: w.state, receipt: r.receipt } }
  const edit = (name, change) => { const f = join(stateDir, name), x = JSON.parse(readFileSync(f)); change(x); writeFileSync(f, JSON.stringify(x)) }
  return { w, stateDir, receipt, original, installer, recovery, accepts, refusesBoth, update, edit }
}

await t("the package digest of the loader is the one of the update command", async () => assert.equal(hashJson(INSTALLED.p), INSTALLED.hash))

await t("(a) never updated: both callers accept the original install", async () => { const x = await install(); await x.accepts() })
await t("(a) never updated: a selected receipt that does not serve changes nothing", async () => { const x = await install(); await x.accepts({ state: x.w.state, receipt: "0".repeat(64) }) })

await t("(b) updated: both callers accept it with the verified receipt and refuse it without", async () => { const x = await install(), use = await x.update(); await x.refusesBoth(undefined, "install_version_changed"); await x.accepts(use) })
await t("(b) updated without zones, as the zone-less token needs: accepted, and no zone is read", async () => { const x = await install({ target: { zoneIds: [] } }), use = await x.update(); await x.accepts(use); assert(!x.w.calls.some(c => c.includes("/zones/"))) })
await t("(b) only one Worker updated", async () => { const x = await install({ next: release("half", { code: { recognition: "// recognition installed" } }) }), use = await x.update(); assert.equal(x.w.serving(R), uuid(2)); await x.accepts(use) })
await t("(b) another deploy receipt does not start this chain", async () => {
  for (const key of ["publishingWorker", "recognitionWorker"]) { const x = await install(), use = await x.update(); x.edit("deployment-verified.json", r => r[key].versionId = uuid(55)); await x.refusesBoth(use, "install_worker_update_mismatch") }
  const x = await install(), use = await x.update(); x.edit("deployment-verified.json", r => r.publishingWorker.bundleSha256 = NEXT.p.bundles[0].sha256); await x.refusesBoth(use, "managed_web2_deployment_readback_mismatch") })
await t("(b) the deploy receipt also binds the databases", async () => { const x = await install(), use = await x.update(); x.edit("deployment-verified.json", r => r.publishingDatabase.id = uuid(56)); await x.refusesBoth(use, "install_deployment_changed") })
await t("(b) without the deploy receipt an update is refused", async () => { const x = await install(), use = await x.update(); rmSync(x.receipt); await x.refusesBoth(use, "managed_deploy_receipt_missing"); rmSync(join(x.stateDir, "deploy-intent.json")); await refuses(() => x.recovery(use), "install_deploy_receipt_required") })
await t("(b) an unfinished deployment is not completed from an updated Worker", async () => { const x = await install(), use = await x.update(), open = i => { i.phase = "dispatched"; delete i.recoveredFromInterruptedDeploy }
  x.edit("deploy-intent.json", open); await x.installer("recover", use); assert.equal(readFileSync(x.receipt, "utf8"), x.original); await x.accepts(use)
  x.edit("deploy-intent.json", open); rmSync(x.receipt); await refuses(() => x.installer("recover", use), "install_deploy_receipt_required") })
await t("(b) the installer trusts only the object the receipt check made", async () => { const x = await install(), use = await x.update()
  await refuses(() => x.installer("recover", use, live => ({ ...live, workerUpdate: structuredClone(live.workerUpdate) })), "install_worker_update_unverified")
  await refuses(() => x.installer("recover", use, ({ workerUpdate, ...live }) => live), "managed_web2_deployment_readback_mismatch") })
await t("(b) what the receipt does not name is still compared by the caller", async () => { const x = await install(), use = await x.update(), changed = f => live => { const readback = structuredClone(live.readback); f(readback); return { ...live, readback } }
  await refuses(() => x.installer("recover", use, changed(r => r.publishingWorker.versionId = uuid(57))), "install_worker_update_mismatch")
  await refuses(() => x.installer("recover", use, changed(r => r.recognitionWorker.bundleSha256 = hashText("x"))), "install_worker_update_mismatch")
  await refuses(() => x.installer("recover", use, changed(r => r.publishingWorker.bindings.push("EXTRA"))), "install_deployment_changed")
  await refuses(() => x.installer("recover", use, changed(r => r.recognitionDatabase.id = uuid(58))), "install_deployment_changed") })

await t("(c) updated and rolled back: both callers accept the original again, with and without the old receipt", async () => { const x = await install(), use = await x.update(); await x.w.run("rollback"); await x.accepts(); await x.accepts(use) })
await t("(c) rolled back and updated again: only the new receipt counts", async () => { const x = await install(), first = await x.update(); await x.w.run("rollback"); const second = await x.update(); await x.refusesBoth(first, "install_version_changed"); await x.refusesBoth(undefined, "install_version_changed"); await x.accepts(second) })

const foreign = w => { const v = clone(w.versionOf(P)); v.id = uuid(77); v.number = w.number++; w.workers[P].versions[v.id] = v; w.push(P, v.id) }
for (const [name, change, before] of [
  ["a version nobody recorded", foreign, "install_version_changed"], ["other code in the same version", w => w.versionOf(P).modules[0].content_base64 = "eA==", "install_bundle_changed"],
  ["a changed binding", w => w.versionOf(P).bindings.find(b => b.name === "SERVICE_PROFILE_HASH").text = NEXT.hash, "install_binding_changed"], ["a changed ledger", w => w.dbs[uuid(11)].ledger.push({ id: 4, name: "n", hash: "h" }), "install_readback_changed"],
  ["a changed schedule", w => w.workers[R].crons[0].cron = "0 * * * *", "install_queue_changed"]]) {
  await t("(d) drift before any update is refused by both callers: " + name, async () => { const x = await install(); change(x.w); await x.refusesBoth(undefined, before) })
  await t("(d) drift after an update is refused by both callers, with the receipt: " + name, async () => { const x = await install(), use = await x.update(); change(x.w); await x.refusesBoth(use, "install_version_changed") })
}
await t("(d) the new release put live by other means is refused, with any receipt", async () => { const x = await install(), y = await install(), theirs = await y.update()
  const v = clone(x.w.versionOf(P)); v.id = uuid(78); v.number = x.w.number++; v.modules[0].content_base64 = Buffer.from(NEXT.code("publish")).toString("base64"); x.w.workers[P].versions[v.id] = v; x.w.push(P, v.id)
  await x.refusesBoth(undefined, "install_version_changed"); await x.refusesBoth({ state: x.w.state, receipt: "0".repeat(64) }, "install_version_changed"); await x.refusesBoth(theirs, "install_version_changed") })

rmSync(root, { recursive: true, force: true })
console.log(`${passed} passed, ${failed} failed`); process.exitCode = failed ? 1 : 0
