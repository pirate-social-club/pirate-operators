// The launcher binds a Worker update receipt to the reviewed target, and the installer accepts the same digest.
// Real: managed-machine.ts, managed-install-cloud.ts and the shared helpers. Stand-in: the package loader. No network, login or child process.
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
process.umask(0o077)
const url = x => "data:text/javascript," + encodeURIComponent(x)
const PACKAGE = `export const loadManagedWeb2Package = async (packageDir, profileHash) => ({ packageDir, profileHash, recognition: { binding: { b: 1 } },
  profile: { prefix: "pirate-machine-test", identity: { prefix: "pirate-machine-test", packageProfile: "managed-web2" } } }); export const recognitionMigrations = () => []`
registerHooks({ resolve: (name, context, next) => name === "./managed-web2-operations.ts" ? { url: url(PACKAGE), format: "module", shortCircuit: true } : next(name, context) })
globalThis.fetch = () => { throw Error("network_used") }
const { launchManagedMachine } = await import("./managed-machine.ts"), { cloud } = await import("./managed-install-cloud.ts"), { hashJson, hashText } = await import("../packages/community/common.ts")

let passed = 0, failed = 0
const t = async (name, f) => { try { await f(); passed++; console.log("pass " + name) } catch (e) { failed++; console.log("FAIL " + name + ": " + (e.stack ?? e)) } }
const root = realpathSync(mkdtempSync(join(tmpdir(), "machine-update-"))), state = root, receipt = "e".repeat(64), profileHash = hashText("profile")
const accountId = "a".repeat(32), cloudTokenId = "b".repeat(32), projectId = "12345678-1234-1234-1234-123456789012", bindingDigest = hashJson({ b: 1 })
const input = { accountId, cloudTokenId, bootstrapTokenId: "d".repeat(32), packageDir: root, profileHash, custody: { bindingDigest } }, config = join(root, "config.json"), commitment = hashJson(input)
writeFileSync(config, JSON.stringify(input), { mode: 0o600 })
const base = { accountId, prefix: "pirate-machine-test", profileHash, packageDir: root, bindingDigest }, update = { workerUpdateState: state, workerUpdateReceipt: receipt }
const NAMES = ["PIRATE_MANAGED_WORKER_UPDATE_STATE", "PIRATE_MANAGED_WORKER_UPDATE_RECEIPT"]

/** One launch. `reviewed` is the update part of the target that the approval was made for. */
async function launch(given, reviewed = given, operation = "health") {
  const now = Date.now(), seen = { logins: 0 }
  const grant = { scope: "existing-only", commitment, targetDigest: hashJson({ ...base, operation, ...reviewed }), projectId, cloudTokenId, validUntilMs: now + 3600000 }
  seen.result = await launchManagedMachine({ operation, config, commitment, projectId, ...given }, {
    now: () => now, async login() { seen.logins++; return { check() {}, read: async x => x.secretName.startsWith("MANAGED_ACCESS_APPROVAL_") ? JSON.stringify(grant) : "fixture-" + x.secretName } },
    verify: async () => Response.json({ success: true, errors: [], result: { status: "active", id: cloudTokenId, expires_on: new Date(now + 3600000).toISOString() } }),
    async dispatch(request, env) { seen.env = env; return JSON.stringify({ action: operation, ...(operation === "health" ? { commitment } : { inspectedAt: 1, status: "ok" }) }) } }).catch(e => { e.logins = seen.logins; throw e })
  return seen
}
const refuses = async (f, code, logins) => { let e; try { await f() } catch (x) { e = x } assert(e, "not refused"); assert.equal(e.code, code, e.stack); if (logins !== undefined) assert.equal(e.logins, logins) }
/** The real installer login. It stops at its first request, which comes after the scope check. */
async function installer(env, operation = "health") {
  const saved = { ...process.env }; for (const k of NAMES) delete process.env[k]; Object.assign(process.env, env); let requests = 0
  globalThis.fetch = async () => { requests++; throw Error("stop") }
  try { await cloud(input, operation).inspect({ packageDir: root, profileHash, profile: { prefix: base.prefix } }) } catch (e) { return { code: e.code, requests } }
  finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); globalThis.fetch = () => { throw Error("network_used") } }
}

await t("without an update the digest and the child's variables are the earlier ones", async () => { const { env, result } = await launch({}); assert.equal(result.targetDigest, hashJson({ ...base, operation: "health" })); assert(NAMES.every(k => !(k in env))); assert.equal((await installer(env)).requests, 1) })
await t("undefined values, as main() passes them, count as no update", async () => { const { env } = await launch({ workerUpdateState: undefined, workerUpdateReceipt: undefined }, {}); assert(NAMES.every(k => !(k in env))) })
for (const operation of ["health", "recognition-inspect"]) await t("both values are in the digest, reach the child and pass the installer's scope check: " + operation, async () => {
  const { env, result } = await launch(update, update, operation); assert.equal(result.targetDigest, hashJson({ ...base, operation, ...update })); assert.equal(env.PIRATE_M4_TARGET_DIGEST, result.targetDigest)
  assert.deepEqual(NAMES.map(k => env[k]), [state, receipt]); assert.equal((await installer(env, operation)).requests, 1) })
await t("the installer refuses a receipt, folder or absence that the launcher did not review", async () => { const { env } = await launch(update)
  for (const change of [{ [NAMES[1]]: "f".repeat(64) }, { [NAMES[0]]: "/other" }]) assert.deepEqual(await installer({ ...env, ...change }), { code: "install_cloud_scope_changed", requests: 0 })
  const { [NAMES[0]]: _, [NAMES[1]]: __, ...bare } = env; assert.deepEqual(await installer(bare), { code: "install_cloud_scope_changed", requests: 0 }) })
await t("an approval for another receipt, for none, or with one where none is used, is refused", async () => { await refuses(() => launch(update, { ...update, workerUpdateReceipt: "f".repeat(64) }), "machine_approval_required", 1); await refuses(() => launch(update, {}), "machine_approval_required", 1); await refuses(() => launch({}, update), "machine_approval_required", 1) })
const link = join(root, "link"); symlinkSync(root, link)
for (const [name, change] of Object.entries({ "no receipt": { workerUpdateReceipt: undefined }, "no folder": { workerUpdateState: undefined }, "empty receipt": { workerUpdateReceipt: "" }, "empty folder": { workerUpdateState: "" }, "0x digest": { workerUpdateReceipt: "0x" + receipt }, "line break": { workerUpdateReceipt: receipt + "\n" },
  "relative folder": { workerUpdateState: "state" }, "linked folder": { workerUpdateState: link }, "missing folder": { workerUpdateState: join(root, "none") } }))
  await t("refused before login: " + name, () => refuses(() => launch({ ...update, ...change }, {}), "machine_target_changed", 0))
rmSync(root, { recursive: true, force: true })
console.log(`${passed} passed, ${failed} failed`); process.exitCode = failed ? 1 : 0
