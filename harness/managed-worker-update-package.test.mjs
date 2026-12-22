// readPackages() of the update command on packages that harness/managed-package.ts wrote itself, with the modes its copies really get.
// The writer, its folders and all its SQL files are real. Invented: the two small bundles, the configuration, and an empty dependency folder.
import assert from "node:assert/strict"
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
process.umask(0o077); process.chdir(fileURLToPath(new URL("..", import.meta.url))) // the writer reads its sources relative to the repository
globalThis.fetch = () => { throw Error("network_used") }
const { writeManagedWeb2ServicesPackage } = await import("./managed-package.ts"), { managedMigrations } = await import("./package-migrations.ts")
const { canonical, hashJson, hashText } = await import("../packages/community/common.ts"), { readPackages } = await import("./managed-worker-update.mjs")

let passed = 0, failed = 0
const t = async (name, f) => { try { await f(); passed++; console.log("pass " + name) } catch (e) { failed++; console.log("FAIL " + name + ": " + (e.stack ?? e)) } }
const refuses = (f, code) => { let e; try { f() } catch (x) { e = x } assert(e, "not refused"); assert.equal(e.message, code, e.stack) }
const root = mkdtempSync(join(realpathSync(tmpdir()), "worker-package-")), modules = join(root, "modules"), prefix = "pirate-v1-package-test"; mkdirSync(modules)
const FOLDERS = ["migrations", "recognition-migrations"], mode = f => lstatSync(f).mode & 0o7777
const sql = dir => FOLDERS.flatMap(d => readdirSync(join(dir, d)).map(n => join(dir, d, n)))

let count = 0
async function written(label) {
  const conf = { publishing: "0x" + "3".repeat(64), recognition: "0x" + "4".repeat(64) }, code = kind => `// ${kind} ${label}\n;{ if (env.MANAGED_CONFIGURATION_DIGEST !== "${conf[kind]}") throw 0 }\n`
  const sources = ["packages/release/schema/managed-publishing-admission.sql", "packages/release/schema/managed-publishing-admission-window-rotation.sql", "packages/recognition/schema.sql", "packages/recognition/operations-schema.sql", "apps/managed-moderation/alchemy.run.ts", ...managedMigrations(true).map(n => "apps/managed-moderation/migrations/" + n)]
  const profile = { schema: "pirate.managed-web2-services-package/1", packageProfile: "managed-web2", prefix, identity: { prefix, packageProfile: "managed-web2", planId: "0x" + "5".repeat(64), state: { store: "pirate-encrypted-local", stack: prefix } },
    operatorSigning: null, trust: { root: "public" }, migrations: managedMigrations(true), admissionMigrationName: "0101_admission.sql", admissionWindowRotationMigrationName: "0102_rotation.sql",
    recognitionMigrationName: "0001_recognition.sql", recognitionOperationsMigrationName: "0002_recognition_operations.sql", sourceHashes: Object.fromEntries(sources.map(f => [f, hashText(readFileSync(f, "utf8"))])),
    configurationDelivery: { schema: "pirate.embedded-managed-configuration/1", ...conf }, bundles: [["worker/worker.mjs", "publishing"], ["worker/recognition.mjs", "recognition"]].map(([path, kind]) => ({ path, sha256: hashText(code(kind)), bytes: code(kind).length })) }
  const bytes = kind => new TextEncoder().encode(code(kind))
  return writeManagedWeb2ServicesPackage(join(root, "package-" + ++count), { dependencyInput: { modules, verify: async () => {}, provenance: { kind: "test", modules, manifestSha256: "", lockSha256: "" } },
    profile, profileHash: hashJson(profile), bytes: bytes("publishing"), recognitionBytes: bytes("recognition"), signingAssets: [] })
}
const read = (installed, target) => readPackages({ installed, running: installed, target, prefix })

const old = await written("old"), next = await written("next"), all = [...sql(old), ...sql(next)]
await t("the writer keeps its folders at 0700 and all its files at 0600", async () => { for (const d of [".", "worker", ...FOLDERS]) assert.equal(mode(join(old, d)), 0o700, d); for (const f of ["worker/worker.mjs", "worker/recognition.mjs", "managed-web2-package.json"]) assert.equal(mode(join(old, f)), 0o600, f); for (const f of all) assert.equal(mode(f), 0o600, f) })
// A checkout made with umask 002 has 0664 sources, and copyFile keeps that mode. The sources are copied, so this checkout is not changed.
await t("under umask 002 and from 0664 sources, every migration is still written 0600", async () => { const here = process.cwd(), checkout = join(root, "checkout"), before = process.umask(0o002)
  try { const files = ["alchemy.run.ts", "encrypted-state.ts", "protected-data.ts"].map(n => "apps/managed-moderation/" + n).concat(managedMigrations(true).map(n => "apps/managed-moderation/migrations/" + n),
      ["managed-publishing-admission.sql", "managed-publishing-admission-window-rotation.sql"].map(n => "packages/release/schema/" + n), ["schema.sql", "operations-schema.sql"].map(n => "packages/recognition/" + n))
    for (const f of files) { mkdirSync(dirname(join(checkout, f)), { recursive: true }); copyFileSync(f, join(checkout, f)); chmodSync(join(checkout, f), 0o664) }
    process.chdir(checkout); const p = await written("umask"); assert.equal(sql(p).length, managedMigrations(true).length + 4)
    for (const f of sql(p)) assert.equal(mode(f).toString(8), "600", f); for (const d of FOLDERS) assert.equal(mode(join(p, d)), 0o700, d); read(old, p)
  } finally { process.chdir(here); process.umask(before) } })
await t("a migration edited after packaging is refused, also when both packages have the edit", async () => { const a = await written("edit-a"), b = await written("edit-b"), n = sql(a).map(f => f.slice(a.length))
  for (const f of n) { const was = readFileSync(a + f); for (const d of [a, b]) writeFileSync(d + f, was + "-- edited\n"); refuses(() => read(a, b), "package_migration_digest_mismatch"); for (const d of [a, b]) writeFileSync(d + f, was) } read(a, b) })
await t("a package as the writer made it is read, with every migration", async () => { const p = read(old, next); assert.deepEqual(p.steps, ["recognition", "publish"]); assert.equal(p.installed.profileHash, hashJson(JSON.parse(readFileSync(join(old, "managed-web2-package.json"), "utf8"))))
  assert.equal(readFileSync(join(old, "managed-web2-package.json"), "utf8"), canonical(JSON.parse(readFileSync(join(old, "managed-web2-package.json"), "utf8"))))
  assert.equal(Object.keys(p.installed.roles.publish.migrations).length, managedMigrations(true).length + 2); assert.equal(Object.keys(p.installed.roles.recognition.migrations).length, 2) })
await t("0644, 0444 and 0664 migrations are read, as in packages made before", async () => { for (const m of [0o644, 0o444, 0o664]) { for (const f of all) chmodSync(f, m); read(old, next) } })
await t("a migration that everyone can write or run, or a link, is refused", async () => { const f = sql(next)[0], other = sql(old)[0]; for (const m of [0o666, 0o646, 0o755, 0o4644]) { chmodSync(f, m); refuses(() => read(old, next), "package_file_not_private") }
  rmSync(f); symlinkSync(other, f); refuses(() => read(old, next), "package_file_not_private") })
await t("bundles, profile and folders stay strict", async () => { const p = await written("strict"); for (const f of sql(p)) chmodSync(f, 0o644); read(old, p)
  for (const f of ["worker/worker.mjs", "worker/recognition.mjs", "managed-web2-package.json"]) { chmodSync(join(p, f), 0o644); refuses(() => read(old, p), "package_file_not_private"); chmodSync(join(p, f), 0o600) }
  for (const d of [".", ...FOLDERS]) { chmodSync(join(p, d), 0o755); refuses(() => read(old, p), "package_folder_not_private"); chmodSync(join(p, d), 0o700) }
  read(old, p) })
rmSync(root, { recursive: true, force: true })
console.log(`${passed} passed, ${failed} failed`); process.exitCode = failed ? 1 : 0
