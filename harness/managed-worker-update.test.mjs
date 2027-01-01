// Offline tests of managed-worker-update.mjs with an invented Cloudflare.
import assert from "node:assert/strict"
import { chmodSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as m from "./managed-worker-update.mjs"
import { A, CANARY, MAIL, NEW, OLD, P, R, ROLE, TOKEN, WID, clone, pack, pins, put, reply, root, uuid, withMailbox, world } from "./managed-worker-update.fixture.mjs"
globalThis.fetch = () => { throw Error("network_used") }

let passed = 0, failed = 0
const t = async (name, f) => { try { await f(); passed++; console.log("pass " + name) } catch (e) { failed++; console.log("FAIL " + name + ": " + (e.stack ?? e)) } }
const refuses = async (f, code, check = () => {}) => { let e; try { await f() } catch (x) { e = x } assert(e, "not refused"); assert.equal(e.message, code, JSON.stringify(e.more)); check(e.more) }

const planned = async o => { const w = world(o); await w.plan(); w.calls = []; return w }
const untouched = w => { assert.deepEqual(w.writes, []); assert.deepEqual(w.files(), []) }
const oldServes = w => { assert.equal(w.serving(P), uuid(1)); assert.equal(w.serving(R), uuid(2)) }

await t("plan writes nothing at the provider, repeats with one digest and reports both bundle digests", async () => {
  const w = world(), a = await w.plan(), b = await w.plan(); assert.equal(a.digest, b.digest); untouched(w); assert.deepEqual(a.steps, ["recognition", "publish"])
  assert.equal(a.running.publish, m.sha(OLD.code("publish"))); assert.equal(a.next.recognition, m.sha(NEW.code("recognition"))); assert.equal(a.routesObserved, true) })
await t("plan says when no zone was named", async () => assert.equal((await world({ target: { zoneIds: [] } }).plan()).routesObserved, false))

await t("clean update: both staged before any deploy, recognition first, only the script differs", async () => {
  const w = await planned(), before = { [P]: clone(w.versionOf(P)), [R]: clone(w.versionOf(R)) }, r = await w.run("update")
  assert.deepEqual(w.writes, ["upload recognition", "upload publish", "deploy recognition", "deploy publish"]); assert.deepEqual(w.files(), ["applied-1.json", "intent-1.json", "staged-1-publish.json", "staged-1-recognition.json", "uploaded-1.json"]); assert.equal(r.acknowledged, true)
  for (const n of [P, R]) { const v = w.versionOf(n), o = before[n]; assert.deepEqual(v.bindings, o.bindings); for (const k of ["limits", "observability", "logpush", "compatibility_date", "compatibility_flags", "main_module"]) assert.deepEqual(v[k], o[k])
    assert.equal(v.observability.redactQueryString, true); assert(!("assets" in v) && !("tail_consumers" in v))
    assert.equal(Buffer.from(v.modules[0].content_base64, "base64").toString(), NEW.code(ROLE[n])) }
  assert.equal((await w.run("verify")).serving, "new") })
await t("intent is private and names the rollback versions", async () => { const w = await planned(); await w.run("update"); const f = join(w.state, "intent-1.json")
  assert.equal(statSync(f).mode & 0o777, 0o600); assert.deepEqual(JSON.parse(readFileSync(f)).rollbackTo, { publish: uuid(1), recognition: uuid(2) }) })
await t("only the Worker whose bundle changed is updated", async () => { const next = pack("half", { code: { recognition: "// recognition old" } }), w = await planned({ next }); await w.run("update"); assert.deepEqual(w.writes, ["upload publish", "deploy publish"]); assert.equal(w.serving(R), uuid(2)) })
const stray = w => { const v = clone(w.versionOf(P)); v.id = uuid(77); v.number = w.number++; v.bindings.pop(); w.workers[P].versions[v.id] = v }
await t("a newer version that never served stops plan and update, unless we uploaded and rolled it back", async () => { let w = world(); stray(w); await refuses(() => w.plan(), "a_newer_version_exists"); untouched(w)
  w = await planned(); stray(w); await refuses(() => w.run("update"), "a_newer_version_exists"); untouched(w) })
await t("a version uploaded by someone else during the update never serves", async () => { const w = await planned(); w.hooks.upload = (v, n) => { if (n === P) { stray(w); v.number = w.number++ } }
  await refuses(() => w.run("update"), "update_failed", e => { assert.equal(e.cause.code, "another_version_was_uploaded"); assert.equal(e.rolledBack, true) }); oldServes(w) })
await t("bindings are inherited from the exact serving version", async () => { const b = m.versionBody(world().versionOf(P), uuid(1), "x", "0".repeat(64)); assert(b.bindings.every(x => JSON.stringify(Object.keys(x)) === '["name","type","version_id"]' && x.type === "inherit" && x.version_id === uuid(1))); assert.equal(b.observability.redactQueryString, true) })

await t("rollback serves the exact previous versions, then verify confirms the old state", async () => { const w = await planned(); await w.run("update"); w.writes = []; const r = await w.run("rollback")
  assert.deepEqual(r.restored, ["publish", "recognition"]); assert.deepEqual(w.writes, ["deploy publish", "deploy recognition"]); oldServes(w); assert.equal((await w.run("verify")).serving, "old"); await refuses(() => w.run("rollback"), "already_rolled_back") })
await t("a second attempt works after a rollback, and the first digest is spent", async () => { const w = await planned(), first = w.digest; await w.run("update"); await w.run("rollback"); await refuses(() => w.run("update"), "already_attempted")
  await w.plan(); assert.notEqual(w.digest, first); await w.run("update"); await refuses(() => w.run("rollback", first), "a_later_attempt_exists"); assert.equal((await w.run("rollback")).ok, true); oldServes(w) })
await t("rollback refuses when a third version serves", async () => { const w = await planned(); await w.run("update"); const x = clone(w.versionOf(P)); x.id = uuid(88); w.workers[P].versions[x.id] = x; w.push(P, x.id); w.writes = []
  await refuses(() => w.run("rollback"), "rollback_incomplete", e => assert.deepEqual(e.failed, [{ role: "publish", code: "another_version_is_serving" }])); assert.equal(w.serving(P), uuid(88)); assert(!w.files().includes("rolled-back-1.json")) })
await t("rollback without an attempt, wrong digest and edited plan are refused", async () => { const w = await planned(); await refuses(() => w.run("rollback"), "nothing_attempted_with_this_plan"); await refuses(() => w.run("update", "0".repeat(64)), "plan_is_not_the_approved_one")
  const f = join(w.state, `plan-${w.digest}.json`), p = JSON.parse(readFileSync(f)); p.next.publish = "0".repeat(64); writeFileSync(f, JSON.stringify(p)); await refuses(() => w.run("update"), "plan_is_not_the_approved_one"); untouched(w) })

for (const [name, change, code] of [
  ["bundle differs from its package digest", { tamper: "worker/worker.mjs" }, "package_bundle_digest_mismatch"], ["bundle built for another configuration", { embedded: "0x" + "9".repeat(64) }, "release_changes_configuration"],
  ["new migration", { sql: "x" }, "release_changes_migrations"], ["changed resource program", { source: "0x2" }, "release_changes_the_resource_program"], ["changed trust", { trust: { root: "other" } }, "release_changes_trust"],
  ["another community", { prefix: "pirate-other" }, "package_is_for_another_install"], ["signing assets", { extra: { operatorSigning: {} } }, "package_with_assets_not_supported"]])
  await t("plan refuses target package: " + name, async () => { const w = world({ next: pack("bad", change) }); await refuses(() => w.plan(), code); assert.deepEqual(w.calls, []); untouched(w) })
await t("plan refuses when nothing changes", async () => refuses(() => world({ next: OLD }).plan(), "nothing_to_update"))
await t("plan refuses when the running bundle is not the given one", async () => { const w = world(); w.versionOf(P).modules[0].content_base64 = "eA=="; await refuses(() => w.plan(), "running_bundle_digest_mismatch"); untouched(w) })
await t("update refuses a target bundle changed after approval", async () => { const next = pack("late"), w = await planned({ next }); put(next.dir, "worker/recognition.mjs", "x"); await refuses(() => w.run("update"), "package_bundle_digest_mismatch"); untouched(w) })
await t("plan refuses another token, another Worker id and an unknown version setting", async () => { let w = world(); w.token.id = "f".repeat(32); await refuses(() => w.plan(), "token_is_not_the_expected_one")
  w = world(); w.workers[P].record.name = "other"; await refuses(() => w.plan(), "worker_id_is_for_another_worker"); w = world(); w.versionOf(P).assets = { x: 1 }; await refuses(() => w.plan(), "version_has_unknown_setting", e => assert.deepEqual(e.fields, ["assets"])) })

const drifts = {
  "binding added": [w => w.versionOf(P).bindings.push({ name: "EXTRA", type: "plain_text", text: "x" }), "before.publish.version.bindings"], "binding value": [w => w.versionOf(P).bindings.find(b => b.name === "SERVICE_ORIGIN").text = "https://other.example", "before.publish.version.bindings"],
  "secret removed": [w => w.versionOf(R).bindings.pop(), "before.recognition"], "cron": [w => w.workers[P].crons[0].cron = "0 * * * *", "before.publish.fixed.crons"], "route": [w => w.routes[0].pattern = "z.example/*", "before.publish.fixed.routes"],
  "route added": [w => w.routes.push({ id: "r3", pattern: "n", script: R }), "before.recognition.fixed.routes"], "custom domain": [w => w.workers[R].domains.push({ service: R, hostname: "h" }), "before.recognition.fixed.domains"],
  "previews": [w => w.workers[P].subdomain.previews_enabled = true, "before.publish.fixed.subdomain"], "queue paused": [w => w.queues[0].settings.delivery_paused = true, "before.publish.fixed.queue"], "consumer settings": [w => w.queues[1].full[0].settings.batch_size = 5, "before.recognition.fixed.consumers"],
  "another queue used": [w => w.queues.push({ queue_id: "7".repeat(32), queue_name: "x", producers: [{ script: P }] }), "before.publish.fixed.queuesUsed"], "logging": [w => w.workers[P].record.observability.enabled = false, "before.publish.fixed.record"], "limits": [w => w.versionOf(P).limits.cpu_ms = 1, "before.publish.version.settings"],
  "query redaction": [w => w.versionOf(R).observability.redactQueryString = false, "before.recognition.version.settings"], "public media": [w => w.managed.enabled = true, "before.publish.fixed.media"], "media domain": [w => w.custom.domains.push({ domain: "m" }), "before.publish.fixed.media"],
}
const initial = { "queue paused": "queue_settings_unexpected", "consumer settings": "queue_settings_unexpected", "public media": "media_bucket_is_public", "media domain": "media_bucket_is_public" }
for (const [name, [change, where]] of Object.entries(drifts)) {
  await t("update refuses before any write: " + name, async () => { const w = await planned(); change(w); const code = initial[name] ?? "state_differs_from_the_plan"; await refuses(() => w.run("update"), code, e => assert(initial[name] || e.differs.some(d => d.startsWith(where)), e.differs?.join())); untouched(w) })
  if (!["limits", "binding added", "binding value", "secret removed", "query redaction"].includes(name)) await t("change during the update is caught and the old scripts come back: " + name, async () => { const w = await planned(); w.hooks.deployed = n => { if (n === R && !w.hit) { w.hit = true; change(w) } }
    await refuses(() => w.run("update"), "update_failed", e => { assert.equal(e.cause.code, "resources_or_settings_changed"); assert.equal(e.rollbackCode, "rolled_back_but_something_else_differs"); assert(e.differs.length) }); oldServes(w); assert(w.files().includes("rollback-drift-1.json") && !w.files().includes("rolled-back-1.json")) })
}
await t("update refuses another database, a changed ledger and a deployment since the plan", async () => { let w = await planned(); w.versionOf(P).bindings[0].id = uuid(12); await refuses(() => w.run("update"), "database_unexpected"); untouched(w)
  w = await planned(); w.dbs[uuid(11)].ledger.push({ id: 2, name: "n", hash: "h" }); await refuses(() => w.run("update"), "database_ledger_differs_from_package"); untouched(w)
  w = await planned(); w.push(P, uuid(1)); await refuses(() => w.run("update"), "state_differs_from_the_plan"); untouched(w) })

for (const [name, change, code] of [["a lost secret", v => v.bindings.pop(), "new_version_changes_more_than_the_script"], ["a changed limit", v => v.limits.cpu_ms = 1, "new_version_changes_more_than_the_script"], ["other code", v => v.modules[0].content_base64 = "eA==", "new_bundle_digest_mismatch"]])
  await t("staged version with " + name + " never serves", async () => { const w = await planned(); w.hooks.upload = (v, n) => { if (n === P) change(v) }; await refuses(() => w.run("update"), "update_failed", e => { assert.equal(e.cause.code, code); assert.equal(e.rolledBack, true) }); assert(!w.writes.some(x => x.startsWith("deploy"))); oldServes(w); assert(w.files().includes("rolled-back-1.json")) })
await t("second deploy refused: the first Worker goes back by itself", async () => { const w = await planned(); w.hooks.deploy = n => n === P ? "refuse" : undefined; await refuses(() => w.run("update"), "update_failed", e => { assert.equal(e.rolledBack, true); assert.deepEqual(e.restored, ["recognition"]); assert.equal(e.cause.code, "provider_refused"); assert.equal(e.cause.status, 403) }); oldServes(w); await w.plan() })
await t("lost deploy reply is settled by reading, not by sending again", async () => { const w = await planned(); w.hooks.lost = true; const r = await w.run("update"); assert.equal(r.acknowledged, false); assert.equal(w.writes.length, 4) })
await t("crash after the deploy: no new plan, verify completes the record, rollback works", async () => { const w = await planned(); await w.run("update"); rmSync(join(w.state, "applied-1.json")); await refuses(() => w.plan(), "an_attempt_is_open_roll_it_back_first"); assert.equal((await w.run("verify")).serving, "new"); assert(w.files().includes("applied-1.json")); await w.run("rollback"); oldServes(w) })

await t("guard: no unarmed write, foreign Worker, SQL, secret edit, split traffic or plain binding", async () => {
  const x = m.readTarget(world().file), a = "/accounts/" + A, d = m.deploymentBody(uuid(1), "x", "0".repeat(64)), dp = `${a}/workers/scripts/${P}/deployments`, dom = `${a}/workers/domains`, vp = `${a}/workers/workers/${WID.publish}/versions`, vb = { modules: [{}], bindings: [{ name: "K", type: "inherit", version_id: uuid(1) }] }
  m.guard(x, "POST", dp, d, true); m.guard(x, "POST", vp, vb, true)
  for (const [method, path, body, armed] of [["POST", dp, d, false], ["POST", vp, vb, false], ["POST", `${a}/workers/scripts/other/deployments`, d, true], ["POST", dp, { ...d, versions: [{ version_id: uuid(1), percentage: 50 }] }, true], ["POST", vp, { ...vb, bindings: [{ name: "K", type: "secret_text", text: "x" }] }, true],
    ["POST", `${a}/d1/database/${uuid(11)}/query`, { sql: "DELETE FROM x" }, true], ["PUT", `${a}/workers/scripts/${P}/secrets`, {}, true], ["DELETE", `${a}/workers/scripts/${P}`, undefined, true], ["GET", `${a}/workers/scripts/other/secrets`], ["GET", "/user"], ["GET", `${a}/r2/buckets/other`], ["GET", `${dom}?service=other`], ["GET", dom], ["GET", `${dom}/records?service=${P}`], ["POST", vp, { ...vb, bindings: [{ name: "K", type: "inherit" }] }, true], ["POST", vp, { ...vb, bindings: [{ name: "K", type: "inherit", version_id: "latest" }] }, true], ["PUT", `${a}/workers/scripts/${P}/schedules`, [], true]])
    assert.throws(() => m.guard(x, method, path, body, armed), undefined, method + " " + path) })
await t("neither the token nor provider text reaches files or errors", async () => { const w = await planned(); w.hooks.deploy = () => "refuse"; let e; try { await w.run("update") } catch (x) { e = x } const all = JSON.stringify([e.message, e.more]) + readdirSync(w.state).map(f => readFileSync(join(w.state, f), "utf8")).join(""); assert(!all.includes(CANARY) && !all.includes(TOKEN)) })
await t("arguments", async () => { for (const a of [[], ["plan"], ["plan", "--state", "/s", "--approve", "0".repeat(64)], ["update", "--state", "/s", "--target", "/t"], ["update", "--state", "/s", "--approve", "1"], ["deploy", "--state", "/s", "--approve", "0".repeat(64)]]) assert.throws(() => m.parseArgs(a)); assert.equal(m.parseArgs(["rollback", "--state", "/s", "--approve", "0".repeat(64)]).mode, "rollback") })

// ---- audit findings 1 and 3 to 6
await t("custom domains are read from the documented path, filtered by Worker", async () => { const w = await planned(); await w.run("update"); assert(w.calls.includes(`GET /accounts/${A}/workers/domains?service=${P}`)); assert(!w.calls.some(c => c.includes("/workers/domains/"))) })
await t("rollback drift keeps the attempt open until a rollback finds the old state", async () => { const w = await planned(); await w.run("update"); w.workers[P].crons[0].cron = "0 * * * *"
  await refuses(() => w.run("rollback"), "rolled_back_but_something_else_differs"); oldServes(w); assert(w.files().includes("rollback-drift-1.json") && !w.files().includes("rolled-back-1.json"))
  await refuses(() => w.plan(), "an_attempt_is_open_roll_it_back_first"); await refuses(() => w.run("verify"), "rollback_left_drift_run_rollback_again"); await refuses(() => w.run("rollback"), "rolled_back_but_something_else_differs")
  w.workers[P].crons[0].cron = "* * * * *"; await w.run("rollback"); assert(w.files().includes("rolled-back-1.json")); await w.plan() })
await t("only the exact version named by our rollback record may be newer", async () => { const w = await planned(), r = await w.run("update"); await w.run("rollback"); const f = join(w.state, "rolled-back-1.json"), x = JSON.parse(readFileSync(f)); assert.deepEqual(x.uploaded, r.versions); await w.plan()
  writeFileSync(f, JSON.stringify({ ...x, uploaded: { ...x.uploaded, publish: uuid(98) } })); await refuses(() => w.plan(), "a_newer_version_exists"); writeFileSync(f, JSON.stringify({ ...x, uploaded: undefined })); await refuses(() => w.plan(), "a_newer_version_exists")
  writeFileSync(f, JSON.stringify(x)); stray(w); await refuses(() => w.plan(), "a_newer_version_exists") })
await t("a failed upload that lost a secret is recorded, and the next update does not inherit from it", async () => { const w = await planned(); w.hooks.upload = (v, n) => { if (n === P) v.bindings.pop() }; await refuses(() => w.run("update"), "update_failed"); w.hooks = {}; await w.plan(); await w.run("update"); assert(w.versionOf(P).bindings.some(b => b.name === "MODERATION_SIGNER_PRIVATE_KEY")) })
await t("a rolled-back record that lists drift, as 1007 wrote it, blocks a new plan", async () => { const w = await planned(); await w.run("update"); await w.run("rollback"); const f = join(w.state, "rolled-back-1.json"), x = JSON.parse(readFileSync(f)); x.drift = ["publish.fixed.crons"]; writeFileSync(f, JSON.stringify(x)); await refuses(() => w.plan(), "an_attempt_is_open_roll_it_back_first") })
for (const status of [400, 403, 429, 500, 503]) await t("HTTP " + status + " on a deploy is reported at once, without waiting for reads to settle", async () => { const w = await planned(), get = w.fetch; let after = 0, refused = false, sleeps = 0
  w.fetch = async (u, o) => { if (o.method === "POST" && u.endsWith("/deployments") && !refused) { refused = true; return reply(status, "<html>") } if (refused) after++; return get(u, o) }
  await refuses(() => m.run({ mode: "update", state: w.state, target: w.file, approve: w.digest }, x => m.cloudflare(x, TOKEN, w.fetch), async () => { sleeps++ }), "update_failed", e => { assert.equal(e.cause.code, "provider_refused"); assert.equal(e.cause.status, status); assert.equal(e.rolledBack, true) })
  assert.equal(sleeps, 0); assert(after < 60, String(after)); oldServes(w) })
await t("a refused deploy during rollback names the status", async () => { const w = await planned(); await w.run("update"); w.hooks.deploy = () => "refuse"; await refuses(() => w.run("rollback"), "rollback_incomplete", e => assert.deepEqual(e.failed.map(f => [f.code, f.status]), [["provider_refused", 403], ["provider_refused", 403]])) })
for (const [name, change, code] of [
  ["another admission database", w => w.versionOf(R).bindings.find(b => b.name === "ADMISSION_DB").id = uuid(99), "admission_database_is_not_the_publish_database"],
  ["another media bucket", w => w.versionOf(P).bindings.find(b => b.name === "MEDIA").bucket_name = "other", "media_binding_unexpected"], ["public media bucket", w => w.managed.enabled = true, "media_bucket_is_public"], ["media bucket with a domain", w => w.custom.domains.push({ domain: "m" }), "media_bucket_is_public"],
  ["no service origin", w => w.versionOf(P).bindings.find(b => b.name === "SERVICE_ORIGIN").text = "http://x", "service_origin_unexpected"], ["paused queue", w => w.queues[1].settings.delivery_paused = true, "queue_settings_unexpected"],
  ["batches", w => w.queues[0].full[0].settings.batch_size = 2, "queue_settings_unexpected"], ["parallel consumers", w => w.queues[0].full[0].settings.max_concurrency = 2, "queue_settings_unexpected"],
  ["a token not valid yet", w => w.token.not_before = new Date(Date.now() + 60000).toISOString(), "token_is_not_valid_yet"], ["a token without expiry", w => w.token.expires_on = undefined, "token_lifetime_too_short"], ["a token about to expire", w => w.token.expires_on = new Date(Date.now() + 30000).toISOString(), "token_lifetime_too_short"]])
  await t("plan refuses " + name, async () => { const w = world(); change(w); await refuses(() => w.plan(), code); untouched(w) })
// Cloudflare leaves delivery_paused out of a queue that was never paused.
for (const [name, change] of [["left out", s => delete s.delivery_paused], ["false", s => s.delivery_paused = false]])
  await t("plan and update accept delivery_paused " + name, async () => { const w = world(); for (const q of w.queues) change(q.settings); await w.plan(); await w.run("update"); assert.equal(w.writes.length, 4) })
for (const value of [true, null, "false", 0]) for (const n of [0, 1])
  await t(`plan refuses delivery_paused ${JSON.stringify(value)} on queue ${n}`, async () => { const w = world(); w.queues[n].settings.delivery_paused = value; await refuses(() => w.plan(), "queue_settings_unexpected"); untouched(w) })
await t("update needs ten minutes of token life, rollback one", async () => { const w = await planned(), left = s => w.token.expires_on = new Date(Date.now() + s * 1000).toISOString(); left(500); await refuses(() => w.run("update"), "token_lifetime_too_short"); untouched(w); left(900); await w.run("update"); left(120); await w.run("rollback"); oldServes(w) })
await t("target, package and state files must be private and no links", async () => {
  let w = world(); chmodSync(w.file, 0o644); await refuses(() => w.plan(), "target_file_not_private"); w = world(); const link = w.file + ".link"; symlinkSync(w.file, link); await refuses(() => m.run({ mode: "plan", state: w.state, target: link }, () => 0), "target_file_not_private")
  let next = pack("open"); chmodSync(join(next.dir, "worker/worker.mjs"), 0o640); await refuses(() => world({ next }).plan(), "package_file_not_private"); next = pack("wide"); chmodSync(next.dir, 0o755); await refuses(() => world({ next }).plan(), "package_folder_not_private")
  next = pack("linked"); const f = join(next.dir, "worker/worker.mjs"), other = pack("linked"); rmSync(f); symlinkSync(join(other.dir, "worker/worker.mjs"), f); await refuses(() => world({ next }).plan(), "package_file_not_private")
  w = await planned(); chmodSync(join(w.state, `plan-${w.digest}.json`), 0o644); await refuses(() => w.run("update"), "state_file_not_private"); untouched(w) })
await t("a response above 16 MiB is not used", async () => { const w = world(), get = w.fetch; w.fetch = async (u, o) => u.endsWith("/tokens/verify") ? { status: 200, arrayBuffer: async () => new ArrayBuffer(16 * 1024 * 1024 + 1) } : get(u, o); await refuses(() => w.plan(), "response_too_large") })
await t("an unreadable answer keeps its own code", async () => { const w = world(), get = w.fetch; w.fetch = async (u, o) => u.endsWith("/tokens/verify") ? reply(200, "<html>") : get(u, o); await refuses(() => w.plan(), "provider_unreachable_or_unreadable") })
await t("a deploy answered with too much is reported by name, and the old scripts serve", async () => { const w = await planned(), get = w.fetch; let hit = false
  w.fetch = async (u, o) => { const r = await get(u, o); if (o.method === "POST" && u.endsWith("/deployments") && !hit) { hit = true; return { status: 200, arrayBuffer: async () => new ArrayBuffer(16 * 1024 * 1024 + 1) } } return r }
  await refuses(() => w.run("update"), "update_failed", e => { assert.equal(e.cause.code, "response_too_large"); assert.equal(e.rolledBack, true) }); oldServes(w) })
await t("every migration must have the digest that its own package pins, whatever its mode", async () => {
  const files = ["migrations/0001_managed.sql", "migrations/0002_admission.sql", "migrations/0003_rotation.sql", "recognition-migrations/0001_recognition.sql"]
  for (const file of files) for (const mode of [0o600, 0o664]) { const next = pack("edited"); put(next.dir, file, "edited"); chmodSync(join(next.dir, file), mode); const w = world({ next })
    await refuses(() => w.plan(), "package_migration_digest_mismatch", e => assert.equal(e.file, file)); assert.deepEqual(w.calls, []); untouched(w) }
  // The same edit in all three packages: comparing them with each other would not notice it.
  const old = pack("same-edit"), next = pack("same-edit-next"); for (const p of [old, next]) put(p.dir, files[1], "edited"); await refuses(() => world({ old, next }).plan(), "package_migration_digest_mismatch")
  for (const source of Object.keys(pins())) { const x = pins(); delete x[source]; await refuses(() => world({ next: pack("unpinned", { extra: { sourceHashes: { "apps/managed-moderation/alchemy.run.ts": "0x1", ...x } } }) }).plan(), "package_migration_digest_mismatch") }
  const more = pack("more"); put(more.dir, "migrations/0004_more.sql", "x"); await refuses(() => world({ next: more }).plan(), "package_migrations_unexpected")
  const less = pack("less"); rmSync(join(less.dir, files[2])); await refuses(() => world({ next: less }).plan(), "package_migrations_unexpected") })
await t("migrations may be readable by others, and 0664 is the only mode writable by a group", async () => {
  const sql = p => join(p.dir, "migrations/0002_admission.sql"), given = (name, change) => { const next = pack(name); change(next); return world({ next }) }
  for (const mode of [0o600, 0o400, 0o644, 0o444, 0o664, 0o640]) await given("m" + mode, p => chmodSync(sql(p), mode)).plan()
  for (const mode of [0o646, 0o666, 0o660, 0o620, 0o674, 0o2664, 0o744, 0o654, 0o645, 0o4644, 0o2644, 0o1644]) await refuses(() => given("m" + mode, p => chmodSync(sql(p), mode)).plan(), "package_file_not_private")
  for (const f of ["worker/worker.mjs", "worker/recognition.mjs", "managed-web2-package.json"]) for (const mode of [0o644, 0o444]) await refuses(() => given("f" + mode, p => chmodSync(join(p.dir, f), mode)).plan(), "package_file_not_private")
  await refuses(() => given("other", p => { put(p.dir, "migrations/notes.txt", "x"); chmodSync(join(p.dir, "migrations/notes.txt"), 0o644) }).plan(), "package_file_not_private")
  for (const d of ["migrations", "recognition-migrations"]) await refuses(() => given("d", p => chmodSync(join(p.dir, d), 0o755)).plan(), "package_folder_not_private")
  await refuses(() => given("l", p => { rmSync(sql(p)); symlinkSync(sql(OLD), sql(p)) }).plan(), "package_file_not_private") })
await t("the receipt says which zones were checked, and without zones none is read", async () => {
  for (const [zoneIds, says] of [[["c".repeat(32)], ["c".repeat(32)]], [[], "no zone checked"]]) { const w = await planned({ target: { zoneIds } }); await w.run("update")
    assert.deepEqual(JSON.parse(readFileSync(join(w.state, "applied-1.json"))).zonesChecked, says); assert.equal(w.calls.some(c => c.includes("/zones/")), zoneIds.length > 0) } })
await t("wrapper has every protection", async () => { const x = readFileSync(new URL("./managed-worker-update.sh", import.meta.url), "utf8"); for (const part of ["set +x", "umask 077", "ulimit -c 0", "coredump_filter", "MemorySwapMax=0", "env -i", "2>/dev/null", "$- == *p*"]) assert(x.includes(part), part); assert(x.split("\n").filter(l => /\bprintf\b/.test(l) && !l.startsWith("#")).every(l => l.includes("builtin printf") || l.includes("/usr/bin/printf"))); assert(!/env -i[^\n]*TOKEN/.test(x)) })

// ---- a recognition Worker with a Mailbox, with every field of a real answer. An update must keep its namespace, because the waiting work is in there.
const DECLARED = { Mailbox: { type: "durable-object", storage: "sqlite" } }, bound = v => v.bindings.find(b => b.name === "RECOGNITION_MAILBOX"), bodies = w => { const all = [], get = w.fetch; w.fetch = (u, o) => { if (o.method === "POST" && u.endsWith("/versions")) all.push([u.includes(WID.recognition) ? "recognition" : "publish", JSON.parse(o.body)]); return get(u, o) }; return all }
await t("Mailbox: update, verify, rollback and a second update keep it, and only its own Worker declares it", async () => { const w = await planned(MAIL), sent = bodies(w), was = clone(bound(w.versionOf(R))); await w.run("update"); assert.equal((await w.run("verify")).serving, "new")
  assert.deepEqual(sent.map(([role, b]) => [role, b.exports]), [["recognition", DECLARED], ["publish", undefined]]); assert.deepEqual(sent[0][1].bindings.find(b => b.name === was.name), { name: was.name, type: "inherit", version_id: uuid(2) })
  assert.deepEqual(w.versionOf(R).exports, DECLARED); assert.deepEqual(bound(w.versionOf(R)), was); await w.run("rollback"); oldServes(w); assert.equal((await w.run("verify")).serving, "old"); await w.plan(); await w.run("update"); assert.deepEqual(bound(w.versionOf(R)), was) })
for (const [name, change] of [["the state and the Worker's own name", v => { v.exports.Mailbox.state = "created"; v.exports.Mailbox.container = null; bound(v).script_name = R; bound(v).environment = null }], ["no report about the upload", v => { delete v.exports_reconciliation }]])
  await t("Mailbox: the same one is recognised when the new version comes with " + name, async () => { const w = await planned(MAIL); w.hooks.upload = (v, n) => { if (n === R) change(v) }; await w.run("update"); assert.equal((await w.run("verify")).serving, "new"); await w.run("rollback"); oldServes(w) })
await t("Mailbox: the report of the installation that created it is no obstacle", async () => { const w = world(MAIL); w.versionOf(R).exports_reconciliation = { created: ["Mailbox"], updated: [], info: [], warnings: [] }; await w.plan(); await w.run("update") })
const others = { "another storage": v => v.exports.Mailbox.storage = "legacy-kv", "a second class": v => v.exports.Other = clone(v.exports.Mailbox), "another class": v => { v.exports.Other = v.exports.Mailbox; delete v.exports.Mailbox }, "a transfer": v => Object.assign(v.exports.Mailbox, { state: "expecting-transfer", transfer_from: "x" }), "a container": v => v.exports.Mailbox.container = "x",
  "no declaration": v => delete v.exports, "no binding": v => v.bindings = v.bindings.filter(b => b.name !== "RECOGNITION_MAILBOX"), "a second binding": v => v.bindings.push({ ...bound(v), name: "OTHER" }), "a binding of another Worker": v => bound(v).script_name = "other", "a binding without namespace": v => delete bound(v).namespace_id, "a blank namespace": v => bound(v).namespace_id = " " }
for (const [name, change] of Object.entries(others)) {
  await t("Mailbox: refused before any write: " + name, async () => { let w = world(MAIL); change(w.versionOf(R)); await refuses(() => w.plan(), "mailbox_unexpected"); untouched(w); w = await planned(MAIL); change(w.versionOf(R)); await refuses(() => w.run("update"), "mailbox_unexpected"); untouched(w) })
  await t("Mailbox: an upload that comes back with it never serves: " + name, async () => { const w = await planned(MAIL); w.hooks.upload = (v, n) => { if (n === R) change(v) }; await refuses(() => w.run("update"), "update_failed", e => { assert.equal(e.cause.code, "mailbox_unexpected"); assert.equal(e.rolledBack, true) }); assert(!w.writes.some(x => x.startsWith("deploy"))); oldServes(w) })
}
for (const [name, change, code] of [["created", v => v.exports_reconciliation.created = ["Mailbox"], "upload_changes_the_mailbox"], ["updated", v => v.exports_reconciliation.updated = ["Mailbox"], "upload_changes_the_mailbox"], ["deleted", v => v.exports_reconciliation.deleted = ["Mailbox"], "upload_changes_the_mailbox"],
  ["warned about", v => v.exports_reconciliation.warnings = [{ scenario: "x" }], "upload_changes_the_mailbox"], ["put in another namespace", v => bound(v).namespace_id = "8".repeat(32), "new_version_changes_more_than_the_script"]])
  await t("Mailbox: an upload never serves when the Mailbox was " + name, async () => { const w = await planned(MAIL); w.hooks.upload = (v, n) => { if (n === R) change(v) }; await refuses(() => w.run("update"), "update_failed", e => { assert.equal(e.cause.code, code); assert.equal(e.rolledBack, true) }); assert(!w.writes.some(x => x.startsWith("deploy"))); oldServes(w); w.hooks = {}; await w.plan(); await w.run("update") })
// A real read of the version that had created its Mailbox carried no report at all.
for (const [name, change] of [["created", { created: ["Mailbox"] }], ["updated", { updated: ["Mailbox"] }], ["deleted", { deleted: ["Mailbox"] }], ["warned about", { warnings: [{ scenario: "x" }] }], ["said to be something new", { recreated: ["Mailbox"] }], ["given an unknown empty list", { recreated: [] }]])
  for (const [where, w] of [["only the answer to the upload", 1], ["only the later read", 2]]) await t(`Mailbox: ${where} says that it was ${name}: the upload is recorded, never serves and does not block the next one`, async () => { const x = await planned(MAIL)
    x.hooks.upload = (v, n) => { if (n === R && w === 1) Object.assign(v.exports_reconciliation, change) }; x.hooks.uploaded = (n, v) => { if (n === R) { if (w === 1) delete v.exports_reconciliation; else Object.assign(v.exports_reconciliation, change) } }
    await refuses(() => x.run("update"), "update_failed", e => { assert(["upload_changes_the_mailbox", ...(w === 2 ? ["mailbox_unexpected"] : [])].includes(e.cause.code), e.cause.code); assert.equal(e.rolledBack, true) }); assert.deepEqual(x.writes, ["upload recognition"]); oldServes(x)
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(x.state, "rolled-back-1.json"))).uploaded), ["recognition"]); x.hooks = {}; await x.plan(); await x.run("update"); assert.equal((await x.run("verify")).serving, "new") })
await t("Mailbox: planning cannot adopt a substitute between the first inspection and the plan", async () => {
  const w = world(MAIL), version = clone(w.versionOf(R))
  version.id = uuid(78)
  version.number++
  w.workers[R].versions[version.id] = version
  w.push(R, version.id)
  await refuses(() => w.plan(), "original_version_unknown")
  w.push(R, uuid(2))
  delete w.workers[R].versions[version.id]
  bound(w.versionOf(R)).namespace_id = "8".repeat(32)
  await refuses(() => w.plan(), "mailbox_unexpected")
  untouched(w)
})
for (const afterDeploy of [false, true]) await t("Mailbox: a single creation report " + (afterDeploy ? "after deployment rolls back" : "before deployment stops the upload"), async () => {
  const w = await planned(MAIL)
  let version, reads = 0
  w.hooks.uploaded = (name, v) => { if (name === R) version = v }
  w.hooks.before = (method, path) => {
    if (version && path.includes("/versions/" + version.id) && (!afterDeploy || w.serving(R) === version.id)) {
      if (++reads === 1) version.exports_reconciliation.created = ["Mailbox"]
      else delete version.exports_reconciliation
    }
  }
  await refuses(() => w.run("update"), "update_failed", e => {
    assert.equal(e.cause.code, "upload_changes_the_mailbox")
    assert.equal(e.rolledBack, true)
  })
  assert.equal(reads, 1)
  assert(!w.files().includes("applied-1.json"))
  assert.deepEqual(w.writes, afterDeploy ? ["upload recognition", "upload publish", "deploy recognition", "deploy recognition"] : ["upload recognition"])
  oldServes(w)
})
await t("Mailbox: recovery cannot certify a version that reports an update", async () => {
  const w = await planned(MAIL)
  await w.run("update")
  rmSync(join(w.state, "applied-1.json"))
  w.versionOf(R).exports_reconciliation.updated = ["Mailbox"]
  await refuses(() => w.run("verify"), "upload_changes_the_mailbox")
  delete w.versionOf(R).exports_reconciliation
  await refuses(() => w.run("verify"), "rollback_unfinished_run_rollback_again")
  assert(!w.files().includes("applied-1.json"))
  await w.run("rollback")
  oldServes(w)
})
await t("Mailbox: the report of a first installation may name what it made, and nothing under a name that is new here", () => { const first = { created: ["Mailbox"], updated: [], warnings: [], info: [] }
  for (const [more, clean] of [[{}, true], [{ recreated: [] }, true], [{ recreated: null }, true], [{ recreated: ["Mailbox"] }, false], [{ failed: true }, false]]) assert.equal(m.cleanReconciliation({ ...first, ...more }, ["Mailbox"]), clean, JSON.stringify(more)) })
await t("Mailbox: neither answer has a report, and the update goes on", async () => { const w = await planned(MAIL); w.hooks.upload = v => { delete v.exports_reconciliation }; await w.run("update"); assert.equal((await w.run("verify")).serving, "new") })
await t("Mailbox: another namespace only after the deployment brings the old version back", async () => { const w = await planned(MAIL); w.hooks.deployed = n => { if (n === R && w.serving(R) !== uuid(2)) bound(w.versionOf(R)).namespace_id = "8".repeat(32) }
  await refuses(() => w.run("update"), "update_failed", e => { assert.equal(e.cause.code, "new_version_changes_more_than_the_script"); assert.equal(e.rolledBack, true) }); oldServes(w); assert(!w.writes.includes("deploy publish")) })
await t("Mailbox: an upload that Cloudflare refuses changes nothing that serves", async () => { const w = await planned(MAIL); w.hooks.before = (method, path) => method === "POST" && path.endsWith("/versions") ? "refuse" : undefined; await refuses(() => w.run("update"), "update_failed", e => { assert.equal(e.cause.code, "provider_refused"); assert.equal(e.rolledBack, true) }); assert.deepEqual(w.writes, []); oldServes(w) })
await t("Mailbox: a release cannot add or remove it, and the installed package must agree with what is live", async () => { for (const o of [{ old: OLD, next: MAIL.next }, { old: MAIL.old, next: NEW }, { old: MAIL.old, next: pack("other-policy", { extra: { recognitionPolicy: { kind: "hns-primary", issuerHash: "x" } } }) }]) await refuses(() => world(o).plan(), "release_changes_the_mailbox")
  for (const [live, disk] of [[MAIL.old, OLD], [OLD, MAIL.old]]) { const w = world({ old: live, next: pack("next", disk.p.recognitionPolicy ? withMailbox : {}), target: { installed: disk.dir, running: disk.dir } }); w.versionOf(P).bindings.find(b => b.name === "SERVICE_PROFILE_HASH").text = disk.hash; await refuses(() => w.plan(), "install_is_not_the_installed_package", e => assert.equal(e.role, "recognition")); untouched(w) } })
await t("Mailbox: the publishing Worker must not have one", async () => { const w = world(MAIL); w.versionOf(P).exports = clone(DECLARED); await refuses(() => w.plan(), "mailbox_unexpected", e => assert.equal(e.role, "publish")); untouched(w) })
await t("Mailbox: guard sends only the unchanged declaration, only with its binding and only for the recognition Worker", async () => { const x = m.readTarget(world(MAIL).file), at = role => `/accounts/${A}/workers/workers/${WID[role]}/versions`, own = { name: "RECOGNITION_MAILBOX", type: "inherit", version_id: uuid(2) }, body = { modules: [{}], bindings: [own], exports: DECLARED }
  m.guard(x, "POST", at("recognition"), body, true)
  for (const [role, b] of [["publish", body], ["recognition", { ...body, exports: undefined }], ["recognition", { ...body, exports: {} }], ["recognition", { ...body, exports: { Mailbox: { type: "durable-object", state: "deleted" } } }], ["recognition", { ...body, exports: { ...DECLARED, Other: DECLARED.Mailbox } }], ["recognition", { ...body, bindings: [{ ...own, name: "K" }] }]])
    assert.throws(() => m.guard(x, "POST", at(role), b, true), undefined, role + JSON.stringify(b)) })

rmSync(root, { recursive: true, force: true })
console.log(`${passed} passed, ${failed} failed`); process.exitCode = failed ? 1 : 0
