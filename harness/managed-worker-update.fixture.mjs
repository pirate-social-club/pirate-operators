// Invented Cloudflare and packages for the offline tests. No network, login or credential.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as m from "./managed-worker-update.mjs"
import { recognitionWorkerVersion } from "../test/fixtures/recognition-worker-version.ts"
process.umask(0o077)

export const root = mkdtempSync(join(realpathSync(tmpdir()), "worker-update-")), CANARY = "SECRET-CANARY", TOKEN = "offline-token"
export const A = "a".repeat(32), TID = "b".repeat(32), ZONE = "c".repeat(32), P = "pirate-v1-example-publish", R = P + "-recognition"
export const WID = { publish: "1".repeat(32), recognition: "2".repeat(32) }, ORIGIN = "https://publish.example", uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
export const CONF = { publish: "0x" + "3".repeat(64), recognition: "0x" + "4".repeat(64) }, ROLE = { [P]: "publish", [R]: "recognition" }
export const clone = x => structuredClone(x), put = (d, n, x) => writeFileSync(join(d, n), x, { mode: 0o600 })
export const pins = (first = "one") => Object.fromEntries([["apps/managed-moderation/migrations/0001_managed.sql", first], ["packages/release/schema/managed-publishing-admission.sql", "three"],
  ["packages/release/schema/managed-publishing-admission-window-rotation.sql", "four"], ["packages/recognition/schema.sql", "two"]].map(([source, text]) => [source, "0x" + m.sha(text)]))
export function pack(label, change = {}) {
  const dir = mkdtempSync(join(root, "p-")); for (const d of ["worker", "migrations", "recognition-migrations"]) mkdirSync(join(dir, d))
  const code = role => (change.code?.[role] ?? `// ${role} ${label}`) + `\n;{ if (env.MANAGED_CONFIGURATION_DIGEST !== "${change.embedded ?? CONF[role]}") throw 0 }\n`
  put(dir, "worker/worker.mjs", code("publish")); put(dir, "worker/recognition.mjs", code("recognition"))
  put(dir, "migrations/0001_managed.sql", "one" + (change.sql ?? "")); put(dir, "migrations/0002_admission.sql", "three"); put(dir, "migrations/0003_rotation.sql", "four"); put(dir, "recognition-migrations/0001_recognition.sql", "two")
  const p = { prefix: change.prefix ?? P, packageProfile: "managed-web2", label, identity: { prefix: change.prefix ?? P }, trust: change.trust ?? { root: "public" },
    configurationDelivery: { publishing: change.embedded ?? CONF.publish, recognition: change.embedded ?? CONF.recognition }, migrations: ["0001_managed.sql"], admissionMigrationName: "0002_admission.sql", admissionWindowRotationMigrationName: "0003_rotation.sql", recognitionMigrationName: "0001_recognition.sql",
    sourceHashes: { "apps/managed-moderation/alchemy.run.ts": change.source ?? "0x1", ...pins("one" + (change.sql ?? "")) },
    bundles: [["worker/worker.mjs", "publish"], ["worker/recognition.mjs", "recognition"]].map(([path, role]) => ({ path, sha256: "0x" + m.sha(code(role)) })), ...change.extra }
  const text = (change.serialize ?? JSON.stringify)(p)
  put(dir, "managed-web2-package.json", text); if (change.tamper) put(dir, change.tamper, "changed after packaging")
  return { dir, code, p, hash: "0x" + m.sha(text) }
}
export const OLD = pack("old"), NEW = pack("new")
/** Packages whose recognition Worker has a Mailbox. `world` then gives it every field of a real answer. */
export const NAMESPACE = "9".repeat(32), withMailbox = { extra: { recognitionPolicy: { kind: "hns-primary" } } }, MAIL = { old: pack("old", withMailbox), next: pack("new", withMailbox) }

export const reply = (status, x) => ({ status, redirected: false, arrayBuffer: async () => new TextEncoder().encode(typeof x === "string" ? x : JSON.stringify(x)).buffer })
export function world({ next = NEW, old = OLD, target = {} } = {}) {
  const state = mkdtempSync(join(root, "s-")), file = join(state, "..", "target-" + state.slice(-6) + ".json")
  writeFileSync(file, JSON.stringify({ schema: "pirate.managed-worker-update-target/2",
    installation: { publish: uuid(1), recognition: uuid(2), mailboxNamespaceId: old.p.recognitionPolicy ? NAMESPACE : null }, accountId: A, tokenId: TID, prefix: P, workerIds: WID, zoneIds: [ZONE], installed: old.dir, running: old.dir, target: next.dir, ...target }), { mode: 0o600 })
  const w = { state, file, calls: [], writes: [], workers: {}, queues: [], dbs: {}, routes: [{ id: "r1", pattern: "x.example/*", script: P }, { id: "r2", pattern: "y.example/*", script: "other" }], ids: 100, number: 10, hooks: {}, token: {}, bucket: { name: P + "-media" }, managed: { enabled: false }, custom: { domains: [] } }
  for (const [name, role] of Object.entries(ROLE)) {
    const n = role === "publish" ? 1 : 2, v = uuid(n), qid = String(n + 4).repeat(32), db = uuid(n + 10)
    const plain = (k, text) => ({ name: k, type: "plain_text", text }), secret = k => ({ name: k, type: "secret_text" })
    const bindings = [{ name: "DB", type: "d1", id: db }, { name: "JOBS", type: "queue", queue_name: name + "-jobs" }, plain("MANAGED_CONFIGURATION_DIGEST", CONF[role]), plain("SERVICE_CONFIGURATION_TRUST_JSON", '{"root":"public"}'),
      secret("ACRCLOUD_ACCESS_KEY"), ...(role === "publish" ? [plain("SERVICE_PROFILE_HASH", old.hash), plain("SERVICE_ORIGIN", ORIGIN), { name: "MEDIA", type: "r2_bucket", bucket_name: P + "-media" }, secret("MODERATION_SIGNER_PRIVATE_KEY")] : [{ name: "ADMISSION_DB", type: "d1", id: uuid(11) }, secret("RECOGNITION_SIGNER_PRIVATE_KEY")])]
    w.workers[name] = { versions: { [v]: { id: v, number: 1, created_on: "x", source: "api", main_module: role === "publish" ? "worker.mjs" : "recognition.mjs", compatibility_date: "2026-11-15", compatibility_flags: ["nodejs_compat"], limits: { cpu_ms: 30000 }, observability: { enabled: true, redactQueryString: true, logs: { enabled: true } }, logpush: false, tail_consumers: null, assets: null,
      modules: [{ name: role === "publish" ? "worker.mjs" : "recognition.mjs", content_type: "application/javascript+module", content_base64: Buffer.from(old.code(role)).toString("base64") }], bindings } },
      deployments: [{ id: "d-" + n, versions: [{ version_id: v, percentage: 100 }] }], crons: [{ cron: "* * * * *", modified_on: "x" }], subdomain: { enabled: true, previews_enabled: false }, domains: [],
      record: { id: WID[role], name, updated_on: 1, observability: { enabled: true } } }
    if (role === "recognition" && old.p.recognitionPolicy) { const { env, ...real } = recognitionWorkerVersion(name, NAMESPACE), own = w.workers[name].versions[v]
      w.workers[name].versions[v] = { ...real, id: v, number: 1, modules: own.modules, bindings: [...real.bindings.filter(b => !bindings.some(x => x.name === b.name)), ...bindings] } }
    w.queues.push({ queue_id: qid, queue_name: name + "-jobs", modified_on: "x", settings: { delivery_paused: false }, producers: [{ type: "worker", script: name }], consumers: [{ type: "worker", script: name, settings: { batch_size: 1, max_concurrency: 1 } }] })
    w.queues.at(-1).full = [{ type: "worker", script_name: name, settings: { batch_size: 1, max_concurrency: 1 } }]
    const d = role === "publish" ? [["0001_managed.sql", "one"], ["0002_admission.sql", "three"], ["0003_rotation.sql", "four"]] : [["0001_recognition.sql", "two"]]
    w.dbs[db] = { uuid: db, name: name + "-db", ledger: d.map(([name, sql], i) => ({ id: i + 1, name, hash: m.sha(sql) })) }
  }
  w.serving = name => w.workers[name].deployments[0].versions[0].version_id
  w.versionOf = name => w.workers[name].versions[w.serving(name)]
  w.push = (name, id) => w.workers[name].deployments.unshift({ id: "d-" + w.ids++, versions: [{ version_id: id, percentage: 100 }] })
  const answer = (method, path, body) => {
    const p = path.replace("/accounts/" + A, ""), [, , , x, y] = p.split("/")
    if (path.startsWith("/zones/")) return w.routes
    const paged = rows => { const page = Number(/[?&]page=([0-9]+)/.exec(p)[1]); return rows.slice(page * 100 - 100, page * 100) }
    if (p.startsWith("/workers/workers?")) return paged([...(w.others ?? []), ...Object.entries(w.workers).map(([name, k]) => ({ id: k.record.id, name }))])
    if (x?.endsWith("-rights-check")) throw Object.assign(Error("absent"), { status: w.writer === false ? 403 : 404 })
    if (p === "/tokens/verify") return { id: TID, status: "active", expires_on: new Date(Date.now() + 1200000).toISOString(), ...w.token }
    if (p.startsWith("/r2/")) return p.endsWith("/managed") ? w.managed : p.endsWith("/custom") ? w.custom : w.bucket
    if (p.startsWith("/queues?")) return paged(w.queues.map(({ full, ...q }) => q))
    if (p.startsWith("/queues/")) { const { full, ...q } = w.queues.find(q => q.queue_id === p.split("/")[2]); return p.endsWith("/consumers") ? full : q }
    if (p.startsWith("/d1/")) { const d = w.dbs[p.split("/")[3]]; return method === "POST" ? [{ success: true, results: w.rows?.(body.sql) ?? d.ledger, meta: { served_by_primary: true, changes: 0 } }] : { uuid: d.uuid, name: d.name, file_size: w.calls.length } }
    if (p.startsWith("/workers/domains?service=")) return w.workers[p.split("=")[1]].domains
    if (p.startsWith("/workers/workers/")) {
      const name = x === WID.publish ? P : R, k = w.workers[name]
      if (!y) return { ...k.record, updated_on: w.calls.length }
      if (method === "GET" && y.startsWith("versions?")) return paged(Object.values(k.versions).map(({ id, number }) => ({ id, number })))
      if (method === "GET") return k.versions[p.split("/")[5].split("?")[0]]
      assert(readdirSync(w.state).some(f => f.startsWith("intent-")), "intent first")
      // As documented: a Worker with declared Durable Objects has to declare them in every version, and the answer then reports what that changed.
      const hosts = body.bindings.some(b => clone(k.versions[b.version_id].bindings.find(o => o.name === b.name)).type === "durable_object_namespace")
      if (hosts !== Boolean(body.exports)) throw Object.assign(Error("exports"), { status: 400 })
      const id = uuid(w.ids++), n = { id, number: w.number++, created_on: "y", source: "api", ...clone(body), bindings: body.bindings.map(b => clone(k.versions[b.version_id].bindings.find(o => o.name === b.name))),
        ...(hosts ? { exports_reconciliation: Object.fromEntries(["created", "updated", "deleted", "renamed", "transferred", "transfer_pending", "removable_entries", "info", "warnings"].map(x => [x, []])) } : {}) }
      w.writes.push("upload " + ROLE[name]); w.hooks.upload?.(n, name); k.versions[id] = n; const said = clone(n.exports_reconciliation)
      w.hooks.uploaded?.(name, n); return { id, ...(said === undefined ? {} : { exports_reconciliation: said }) }
    }
    const k = w.workers[x]
    if (y === "deployments") { if (method === "GET") return { deployments: k.deployments }
      w.writes.push("deploy " + ROLE[x]); if (w.hooks.deploy?.(x, body) === "refuse") throw Object.assign(Error("refused"), { status: 403 }); w.push(x, body.versions[0].version_id); w.hooks.deployed?.(x); if (w.hooks.lost) throw Error("reply lost"); return { id: "ok" } }
    if (y === "schedules") return { schedules: k.crons }
    if (y === "subdomain") return k.subdomain
    if (y === "secrets") return w.versionOf(x).bindings.filter(b => b.type === "secret_text").map(b => ({ name: b.name, type: b.type }))
    throw Error("unexpected " + path)
  }
  w.fetch = async (url, o) => {
    const path = url.replace("https://api.cloudflare.com/client/v4", ""); assert.equal(o.headers.authorization, "Bearer " + TOKEN); const method = o.method ?? (o.body ? "POST" : "GET"); w.calls.push(method + " " + path)
    if (w.hooks.before?.(method, path) === "refuse") return reply(403, { success: false, errors: [{ message: CANARY }] })
    let result; try { w.hooks.answer?.(); result = clone(answer(method, path, o.body && JSON.parse(o.body))) } catch (e) { if (e.code === "ERR_ASSERTION") throw e; if (e.message === "power cut") return new Promise(() => {}); if (e.message === "reply lost") throw e; return reply(e.status ?? 400, { success: false, errors: [{ message: CANARY }] }) }
    return reply(200, { success: true, errors: path.includes("/queues") ? null : [], messages: [CANARY], result })
  }
  w.run = (mode, approve = w.digest) => m.run({ mode, state, target: file, approve }, x => m.cloudflare(x, TOKEN, w.fetch))
  w.plan = async () => { const r = await w.run("plan"); w.digest = r.digest; return r }
  w.files = () => readdirSync(state).filter(f => !f.startsWith("plan-")).sort()
  return w
}
