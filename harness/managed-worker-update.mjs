// Replaces only the script of the two managed Workers of an installed community.
// harness/managed-install-stack.ts creates a fresh stack and refuses an existing one; this command never creates.
//   plan     --state DIR --target FILE      reads only, saves plan-DIGEST.json
//   update   --state DIR --approve DIGEST   uploads without traffic, compares, then deploys; restores the old versions on failure
//   verify   --state DIR --approve DIGEST   reads only
//   rollback --state DIR --approve DIGEST   deploys the exact previous versions again
// An owner starts workers-update.ts instead, which finds every value and calls run() of this file.
// An applied update leaves a receipt; acceptReceipt lets managed-install-cloud.ts recognise exactly that update and nothing else.
// The token comes from the launcher, through managed-worker-update.sh on stdin or as CLOUDFLARE_API_TOKEN. Cloudflare returns names of secrets, never values, and no provider text is printed.
import { createHash } from "node:crypto"
import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const API = "https://api.cloudflare.com/client/v4"
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, ID = /^[0-9a-f]{32}$/, DIGEST = /^[0-9a-f]{64}$/, PREFIX = /^pirate-[a-z0-9-]{1,48}$/
export const LEDGER = "SELECT id,name,hash FROM __alchemy_migrations ORDER BY id"
const ROLES = {
  // Publish calls recognition, so recognition is updated first and restored last.
  recognition: { suffix: "-recognition", bundle: 1, module: "recognition.mjs", migrations: "recognition-migrations" },
  publish: { suffix: "", bundle: 0, module: "worker.mjs", migrations: "migrations" },
}
const ORDER = Object.keys(ROLES)
// Fields that describe one version, not a setting. The first group is the list observed in names-77c-retire-b-recog-worker-0857.
const PER_VERSION = ["annotations", "author_email", "author_id", "bindings", "created_by", "created_on", "env", "id", "metadata", "modules", "number", "source",
  "startup_time_ms", "urls"]
// Settings that a version can carry. They are copied into the new one when present. Any other field, such as assets, stops the plan.
// The Mailbox, `exports`, is no plain copy: see below.
const COPIED = ["compatibility_date", "compatibility_flags", "limits", "logpush", "main_module", "observability", "placement", "tail_consumers", "usage_model"]

export const sha = x => createHash("sha256").update(x).digest("hex")
const sorted = x => Array.isArray(x) ? x.map(sorted) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map(k => [k, sorted(x[k])])) : x
const text = x => JSON.stringify(sorted(x)) ?? "undefined"
export const digestOf = x => sha(text(x))
const same = (a, b) => text(a) === text(b)
export class Stop extends Error { constructor(code, more = {}) { super(code); this.more = more } }
const need = (ok, code, more) => { if (!ok) throw new Stop(code, more) }
const one = (list, code) => { need(Array.isArray(list) && list.length === 1, code); return list[0] }
const without = (x, keys) => Object.fromEntries(Object.entries(x).filter(([k]) => !keys.includes(k)))
/** Names of the places that differ, never their values. */
export function differences(a, b, at = "", depth = 4) {
  if (same(a, b)) return []
  const plain = x => x && typeof x === "object" && !Array.isArray(x)
  if (!depth || !plain(a) || !plain(b)) return [at]
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().flatMap(k => differences(a[k], b[k], at ? at + "." + k : k, depth - 1))
}

const compare = (was, now, code) => { const at = differences(was, now); need(!at.length, code, { differs: at }) }

// ---- the Mailbox, a Durable Object of the recognition Worker

const MAILBOX = { Mailbox: { type: "durable-object", storage: "sqlite" } }, MAILBOX_BINDING = "RECOGNITION_MAILBOX"
const present = x => Object.fromEntries(Object.entries(x).filter(([, v]) => v != null)), empty = x => x == null || Array.isArray(x) && !x.length
/** What Cloudflare reports about the `exports` of an upload. It belongs to that upload and is no setting.
 * `classes` may have been created or updated by it. Every other change, warning or remark counts as unclean, also one under a name that is new here. */
const REPORT = ["created", "deleted", "info", "removable_entries", "renamed", "transfer_pending", "transferred", "updated", "warnings"]
export const cleanReconciliation = (report, classes) => report == null || typeof report === "object" && [report.warnings, report.info].every(x => Array.isArray(x) && !x.length) &&
  ["deleted", "renamed", "removable_entries", "transfer_pending", "transferred"].every(k => empty(report[k])) && ["created", "updated"].every(k => empty(report[k]) || same(report[k], classes)) &&
  Object.keys(report).every(k => REPORT.includes(k) || empty(report[k]))
/** For every read of an update: nothing changed, and not even an empty entry that this program does not know. */
export const changesNothing = report => cleanReconciliation(report, []) && Object.keys(report ?? {}).every(k => REPORT.includes(k))
/** The binding, or null when this Worker has no Mailbox. Declaration and binding count only together, and only in the form that the package makes.
 * Cloudflare may also say what goes without saying: the state "created" and the Worker's own name. Both are left out, so that versions compare. */
function mailboxOf(v, role, name) {
  const bound = v.bindings.filter(b => b.name === MAILBOX_BINDING || b.type === "durable_object_namespace"), declared = v.exports ?? {}
  const none = !bound.length && same(declared, {})
  need(cleanReconciliation(v.exports_reconciliation, none ? [] : ["Mailbox"]), "mailbox_unexpected", { role })
  if (none) return null
  const { state = "created", ...entry } = present(declared.Mailbox ?? {}), { script_name = name, ...b } = present(bound[0] ?? {})
  need(role === "recognition" && bound.length === 1 && same({ ...declared, Mailbox: entry }, MAILBOX) && state === "created" && script_name === name &&
    same(Object.keys(b).sort(), ["class_name", "name", "namespace_id", "type"]) && b.name === MAILBOX_BINDING && b.type === "durable_object_namespace" && b.class_name === "Mailbox" &&
    typeof b.namespace_id === "string" && b.namespace_id && b.namespace_id.trim() === b.namespace_id, "mailbox_unexpected", { role })
  return b
}

// ---- files on disk

const MAX_FILE = 64 * 1024 * 1024, MAX_RESPONSE = 16 * 1024 * 1024
export function privateFolder(dir, code) {
  let s; try { s = lstatSync(dir); need(realpathSync(dir) === dir, code) } catch { throw new Stop(code) }
  need(s.isDirectory() && s.uid === process.getuid() && (s.mode & 0o7777) === 0o700, code)
}
/** 0600 and 0400. */
const PRIVATE = mode => (mode & 0o7177) === 0
/** Only for migrations: also readable by others, such as 0644 and 0444, and 0664, which a checkout made with umask 002 gives.
 * The folder is 0700, so nobody else reaches the file, and readPackage compares its bytes with the digest that the package pins. */
const MIGRATION = mode => (mode & 0o7133) === 0 || (mode & 0o7777) === 0o664
/** Reads through one descriptor: no link anywhere in the path, own file, an allowed mode. */
function readPrivate(file, code, allowed = PRIVATE) {
  let fd
  try {
    need(realpathSync(file) === file, code)
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); const s = fstatSync(fd)
    need(s.isFile() && s.uid === process.getuid() && allowed(s.mode) && s.size <= MAX_FILE, code)
    return readFileSync(fd)
  } catch { throw new Stop(code) } finally { if (fd !== undefined) closeSync(fd) }
}

export function readTarget(file) {
  const t = JSON.parse(readPrivate(file, "target_file_not_private"))
  need(same(Object.keys(t).sort(), ["accountId", "installation", "installed", "prefix", "running", "schema", "target", "tokenId", "workerIds", "zoneIds"]) &&
    t.schema === "pirate.managed-worker-update-target/2" && same(Object.keys(t.installation ?? {}).sort(), ["mailboxNamespaceId", "publish", "recognition"]) &&
    ORDER.every(r => UUID.test(t.installation[r])) &&
    (t.installation.mailboxNamespaceId === null || typeof t.installation.mailboxNamespaceId === "string" && t.installation.mailboxNamespaceId.length > 0) &&
    ID.test(t.accountId) && ID.test(t.tokenId) && PREFIX.test(t.prefix) &&
    same(Object.keys(t.workerIds ?? {}).sort(), ["publish", "recognition"]) && Object.values(t.workerIds).every(x => ID.test(x)) && t.workerIds.publish !== t.workerIds.recognition &&
    Array.isArray(t.zoneIds) && t.zoneIds.every(x => ID.test(x)) && new Set(t.zoneIds).size === t.zoneIds.length &&
    ["installed", "running", "target"].every(k => typeof t[k] === "string" && t[k].startsWith("/")), "target_file_invalid")
  return t
}

/** The migrations that a package names, by folder, each with the source whose digest the package pins. As in managed-install-stack.ts. */
const pinnedMigrations = p => ({
  migrations: [...(p.migrations ?? []).map(n => [n, "apps/managed-moderation/migrations/" + n]), [p.admissionMigrationName, "packages/release/schema/managed-publishing-admission.sql"],
    [p.admissionWindowRotationMigrationName, "packages/release/schema/managed-publishing-admission-window-rotation.sql"]],
  "recognition-migrations": [[p.recognitionMigrationName, "packages/recognition/schema.sql"],
    // Absent only in a package built before the held-gate history existed.
    ...(p.recognitionOperationsMigrationName === undefined ? [] : [[p.recognitionOperationsMigrationName, "packages/recognition/operations-schema.sql"]])] })

export function readPackage(dir, prefix) {
  privateFolder(dir, "package_folder_not_private")
  const file = (name, allowed) => readPrivate(join(dir, name), "package_file_not_private", allowed)
  // Older packages hold copies with the mode of their source. Every file must be named by the package and have its pinned digest.
  const migrations = folder => { privateFolder(join(dir, folder), "package_folder_not_private")
    const found = Object.fromEntries(readdirSync(join(dir, folder)).sort().map(n => [n, sha(file(folder + "/" + n, n.endsWith(".sql") ? MIGRATION : PRIVATE))])), pinned = pinnedMigrations(p)[folder]
    need(same(Object.keys(found), pinned.map(x => x[0]).sort()), "package_migrations_unexpected", { folder })
    for (const [name, source] of pinned) need("0x" + found[name] === p.sourceHashes?.[source], "package_migration_digest_mismatch", { file: folder + "/" + name })
    return found }
  const bytes = file("managed-web2-package.json"), p = JSON.parse(bytes)
  need(p.prefix === prefix && p.identity?.prefix === prefix && p.packageProfile === "managed-web2", "package_is_for_another_install")
  // Signing assets would need an asset upload, which a script replacement does not do.
  need(!p.operatorSigning, "package_with_assets_not_supported")
  need(Array.isArray(p.bundles) && p.bundles.length === 2, "package_bundles_invalid")
  const roles = {}
  for (const [role, r] of Object.entries(ROLES)) {
    const pin = p.bundles[r.bundle], code = file("worker/" + r.module), configuration = p.configurationDelivery?.[role === "publish" ? "publishing" : "recognition"]
    need(pin.path === "worker/" + r.module && pin.sha256 === "0x" + sha(code), "package_bundle_digest_mismatch", { role })
    // managed-configuration-delivery.ts puts this check in each bundle. With another digest every event of the Worker would throw.
    const embedded = [...code.toString("utf8").matchAll(/env\.MANAGED_CONFIGURATION_DIGEST !== "(0x[0-9a-f]{64})"/g)].map(m => m[1])
    need(embedded.length && embedded.every(d => d === configuration), "bundle_configuration_digest_mismatch", { role })
    roles[role] = { sha256: sha(code), configuration, code, migrations: migrations(r.migrations) }
  }
  return { profileHash: "0x" + sha(bytes), trust: p.trust, stackSource: p.sourceHashes?.["apps/managed-moderation/alchemy.run.ts"], policy: p.recognitionPolicy, roles }
}

export function readPackages(t) {
  const [installed, running, target] = ["installed", "running", "target"].map(k => readPackage(t[k], t.prefix))
  for (const p of [running, target]) {
    // The databases, bindings and settings stay, so a release that changes one of them cannot be delivered this way.
    need(p.stackSource && p.stackSource === installed.stackSource, "release_changes_the_resource_program")
    need(same(p.trust, installed.trust), "release_changes_trust")
    need(same(p.policy, installed.policy), "release_changes_the_mailbox")
    for (const role of ORDER) {
      need(p.roles[role].configuration === installed.roles[role].configuration, "release_changes_configuration", { role })
      need(same(p.roles[role].migrations, installed.roles[role].migrations), "release_changes_migrations", { role })
    }
  }
  const steps = ORDER.filter(role => running.roles[role].sha256 !== target.roles[role].sha256)
  need(steps.length, "nothing_to_update")
  return { installed, running, target, steps }
}

// ---- Cloudflare

/** Asks whether the token may write, and can change nothing: neither this Worker nor this version exists. */
export const rightsCheck = t => ({ path: `/accounts/${t.accountId}/workers/scripts/${t.prefix}-rights-check/deployments`,
  body: deploymentBody("00000000-0000-4000-8000-000000000000", "rights check", "0".repeat(64)) })
const DOMAINS = "/workers/domains?service=", VERSIONS = "/versions", PAGE = /^\?page=[1-9][0-9]?&per_page=100$/
/** Every row of a list. An account of some age has more than one page. A list that ignores the page number ends too, because it repeats itself. */
export async function everyPage(get, path, key) {
  const rows = new Map()
  for (let page = 1; ; page++) {
    const next = await get(`${path}?page=${page}&per_page=100`), before = rows.size
    need(Array.isArray(next) && page < 100, "list_incomplete"); for (const row of next) rows.set(row[key], row)
    if (next.length < 100 || rows.size === before) return [...rows.values()]
  }
}
/** The only requests that can leave this program. The two writes need `armed`. */
export function guard(t, method, path, body, armed) {
  const names = ORDER.map(r => t.prefix + ROLES[r].suffix), ids = Object.values(t.workerIds), a = "/accounts/" + t.accountId
  const m = path.startsWith(a + "/") ? path.slice(a.length) : null
  if (method === "GET") {
    need(m === "/tokens/verify" || ["/workers/workers", "/queues"].some(x => m?.startsWith(x) && PAGE.test(m.slice(x.length))) || /^\/queues\/[0-9a-f]{32}(\/consumers)?$/.test(m) || /^\/d1\/database\/[0-9a-f-]{36}$/.test(m) ||
      names.some(n => ["deployments", "schedules", "subdomain", "secrets"].some(x => m === `/workers/scripts/${n}/${x}`) || m === DOMAINS + n) ||
      ["", "/domains/managed", "/domains/custom"].some(x => m === `/r2/buckets/${t.prefix}-media${x}`) ||
      ids.some(i => m === "/workers/workers/" + i || m?.startsWith("/workers/workers/" + i + VERSIONS) && PAGE.test(m.slice(("/workers/workers/" + i + VERSIONS).length)) || m?.startsWith(`/workers/workers/${i}/versions/`) && /^[0-9a-f-]{36}\?include=modules$/.test(m.split("/").at(-1)) && m.split("/").length === 6) ||
      t.zoneIds.some(z => path === `/zones/${z}/workers/routes`), "request_not_allowed")
    return
  }
  need(method === "POST" && m, "request_not_allowed")
  if (/^\/d1\/database\/[0-9a-f-]{36}\/query$/.test(m)) return need(same(body, { sql: LEDGER }), "request_not_allowed")
  need(armed, "write_not_armed")
  const check = rightsCheck(t); if (path === check.path) return need(same(body, check.body), "request_not_allowed")
  if (ids.some(i => m === `/workers/workers/${i}/versions`)) return need(Object.keys(body).every(k => [...COPIED, "annotations", "bindings", "exports", "modules"].includes(k)) &&
    // A version that has the Mailbox must declare it again, unchanged. Without that Cloudflare refuses the version or takes the Mailbox away.
    same(body.exports, body.bindings.some(b => b.name === MAILBOX_BINDING) ? MAILBOX : undefined) && (!body.exports || m.includes(t.workerIds.recognition)) &&
    body.modules.length === 1 && body.bindings.length && body.bindings.every(b => same(Object.keys(b).sort(), ["name", "type", "version_id"]) && b.type === "inherit" && UUID.test(b.version_id)), "request_not_allowed")
  need(names.some(n => m === `/workers/scripts/${n}/deployments`) && same(Object.keys(body).sort(), ["annotations", "strategy", "versions"]) && body.strategy === "percentage" &&
    body.versions.length === 1 && body.versions[0].percentage === 100 && UUID.test(body.versions[0].version_id), "request_not_allowed")
}

export function cloudflare(t, token, fetcher = fetch) {
  need(typeof token === "string" && token && token.trim() === token, "token_missing")
  return async (method, path, body, armed = false) => {
    guard(t, method, path, body, armed)
    let status, raw
    try {
      const r = await fetcher(API + path, { method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}), redirect: "error", cache: "no-store", signal: AbortSignal.timeout(armed ? 60000 : 20000) })
      status = r.status
      if ([200, 201].includes(status)) {
        const bytes = await r.arrayBuffer(); need(bytes.byteLength <= MAX_RESPONSE, "response_too_large")
        raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
      }
    } catch (e) { throw e instanceof Stop ? e : new Stop("provider_unreachable_or_unreadable") }
    // An HTTP error status is a definite answer, whatever its body says.
    need([200, 201].includes(status) && raw?.success === true && !raw.errors?.length, "provider_refused", { status })
    return raw.result
  }
}

/** Compare the same normalized binding that is retained in a plan, including during recovery. */
export function checkInstalledMailbox(view, installation) {
  const namespace = installation.mailboxNamespaceId
  const expected = namespace === null ? undefined : digestOf({ name: MAILBOX_BINDING, type: "durable_object_namespace", class_name: "Mailbox", namespace_id: namespace })
  need(view.bindings[MAILBOX_BINDING]?.sha256 === expected, "mailbox_unexpected", { role: "recognition" })
}

export function reader(t, api, installation = t.installation) {
  const a = "/accounts/" + t.accountId, get = path => api("GET", a + path), nameOf = role => t.prefix + ROLES[role].suffix
  async function head(role) {
    const list = (await get(`/workers/scripts/${nameOf(role)}/deployments`))?.deployments
    need(Array.isArray(list) && list.length, "deployment_unreadable", { role })
    const view = d => ({ deployment: d.id, versions: (d.versions ?? []).map(v => [v.version_id, v.percentage]) })
    const now = view(list[0]), [id, share] = one(now.versions, "traffic_is_split")
    need(now.deployment && UUID.test(id) && share === 100, "traffic_is_split", { role })
    return { deployment: now.deployment, version: id, previous: list[1] ? view(list[1]) : null }
  }
  async function version(role, id) {
    const v = await get(`/workers/workers/${t.workerIds[role]}/versions/${id}?include=modules`), r = ROLES[role]
    // Only the original installation may have created its Mailbox. A later read can omit the report.
    if (id !== installation?.[role]) need(changesNothing(v?.exports_reconciliation), "upload_changes_the_mailbox", { role })
    need(v?.id === id && Number.isSafeInteger(v.number) && Array.isArray(v.bindings), "version_unreadable", { role })
    const m = one(v.modules, "modules_unexpected")
    need(m.name === r.module && v.main_module === m.name && typeof m.content_base64 === "string" && typeof m.content_type === "string", "modules_unexpected", { role })
    const settings = Object.fromEntries(Object.entries(without(v, [...PER_VERSION, "exports", "exports_reconciliation"])).filter(([, x]) => x != null)), unknown = Object.keys(settings).filter(k => !COPIED.includes(k))
    need(!unknown.length, "version_has_unknown_setting", { role, fields: unknown })
    const mailbox = mailboxOf(v, role, nameOf(role)); if (mailbox) settings.exports = MAILBOX
    const bindings = Object.fromEntries(v.bindings.map(b => [b.name, { type: b.type, sha256: b.type === "secret_text" ? null : digestOf(b.name === mailbox?.name ? mailbox : b) }]))
    need(Object.keys(bindings).length === v.bindings.length && v.bindings.every(b => b.type !== "secret_text" || Object.keys(b).every(k => ["name", "type"].includes(k))), "bindings_unexpected", { role })
    return { raw: v, view: { id, number: v.number, sha256: sha(Buffer.from(m.content_base64, "base64")), contentType: m.content_type, bindings, settings } }
  }
  /** Versions uploaded after the given one. Only our own rolled-back uploads may be among them. */
  async function newer(role, number) {
    const list = await everyPage(get, "/workers/workers/" + t.workerIds[role] + VERSIONS, "id")
    need(list.every(v => UUID.test(v.id) && Number.isSafeInteger(v.number)) && list.some(v => v.number === number), "version_list_incomplete", { role })
    return list.filter(v => v.number > number).map(v => v.id)
  }
  /** Everything about one Worker that this command must leave alone, plus the version that serves. */
  async function observe(role, packages) {
    const name = nameOf(role), script = "/workers/scripts/" + name, h = await head(role), { raw, view } = await version(role, h.version)
    const bound = key => one(raw.bindings.filter(b => b.name === key), "bindings_unexpected")
    const record = await get("/workers/workers/" + t.workerIds[role])
    need(record?.id === t.workerIds[role] && record.name === name, "worker_id_is_for_another_worker", { role })
    const crons = (await get(script + "/schedules"))?.schedules, subdomain = await get(script + "/subdomain"), secrets = await get(script + "/secrets"), domains = await get(DOMAINS + name)
    need([crons, secrets, domains].every(Array.isArray) && typeof subdomain?.enabled === "boolean", "worker_settings_unreadable", { role })
    const routes = {}
    for (const zone of t.zoneIds) {
      const list = await api("GET", `/zones/${zone}/workers/routes`); need(Array.isArray(list), "routes_unreadable")
      routes[zone] = list.filter(x => x.script === name).map(x => ({ id: x.id, pattern: x.pattern })).sort((x, y) => text(x) < text(y) ? -1 : 1)
    }
    const queues = await everyPage(get, "/queues", "queue_id")
    const uses = q => [...(q.producers ?? []), ...(q.consumers ?? [])].some(x => [x.script, x.script_name].includes(name))
    const q = one(queues.filter(x => x.queue_name === name + "-jobs"), "queue_not_found"), jobs = bound("JOBS")
    need(ID.test(q.queue_id) && jobs.type === "queue" && jobs.queue_name === q.queue_name && [undefined, q.queue_id].includes(jobs.queue_id), "queue_binding_unexpected", { role })
    const stable = x => without(x, ["modified_on"]), queue = stable(await get("/queues/" + q.queue_id)), consumers = (await get(`/queues/${q.queue_id}/consumers`))
    need(queue.queue_id === q.queue_id && Array.isArray(consumers) && consumers.length === 1 && queue.producers?.length === 1 && [consumers[0], queue.producers[0]].every(x => (x.script_name ?? x.script) === name), "queue_users_unexpected", { role })
    const db = bound("DB"), dbId = db.id ?? db.database_id; need(db.type === "d1" && UUID.test(dbId), "database_binding_unexpected", { role })
    const info = await get("/d1/database/" + dbId); need(info?.uuid === dbId && info.name === name + "-db", "database_unexpected", { role })
    const ledger = one(await api("POST", `${a}/d1/database/${dbId}/query`, { sql: LEDGER }), "ledger_unreadable")
    need(ledger.success === true && Array.isArray(ledger.results), "ledger_unreadable", { role })
    let media = null, admission = null
    if (role === "publish") {
      const b = bound("MEDIA"), bucket = "/r2/buckets/" + name + "-media"; need(b.type === "r2_bucket" && b.bucket_name === name + "-media", "media_binding_unexpected")
      media = { bucket: await get(bucket), managed: await get(bucket + "/domains/managed"), custom: await get(bucket + "/domains/custom") }
      need(media.bucket?.name === b.bucket_name && typeof media.managed?.enabled === "boolean" && Array.isArray(media.custom?.domains), "media_bucket_unreadable")
      const origin = bound("SERVICE_ORIGIN"); need(origin.type === "plain_text" && URL.parse(origin.text)?.origin === origin.text && origin.text.startsWith("https://"), "service_origin_unexpected")
    } else { const b = bound("ADMISSION_DB"); need(b.type === "d1", "database_binding_unexpected", { role }); admission = b.id ?? b.database_id }
    const installed = packages?.installed.roles[role]
    if (installed) {
      need(ledger.results.length === Object.keys(installed.migrations).length && ledger.results.every(x => installed.migrations[x.name] === x.hash), "database_ledger_differs_from_package", { role })
      need(bound("MANAGED_CONFIGURATION_DIGEST").text === installed.configuration && same(JSON.parse(bound("SERVICE_CONFIGURATION_TRUST_JSON").text), packages.installed.trust) &&
        (role !== "publish" || bound("SERVICE_PROFILE_HASH").text === packages.installed.profileHash), "install_is_not_the_installed_package", { role })
      need(role !== "recognition" || (view.settings.exports !== undefined) === (packages.installed.policy !== undefined), "install_is_not_the_installed_package", { role })
      // Later reads only compare with this state, so it has to be healthy at the start.
      need([undefined, false].includes(queue.settings?.delivery_paused) && consumers[0].settings?.batch_size === 1 && consumers[0].settings.max_concurrency === 1, "queue_settings_unexpected", { role })
      need(!media || media.managed.enabled === false && media.custom.domains.length === 0, "media_bucket_is_public")
      need(view.sha256 === packages.running.roles[role].sha256, "running_bundle_digest_mismatch", { role })
    }
    need(same(await head(role), h), "deployment_changed_while_reading", { role })
    return { head: h, version: view, fixed: { record: without(record, ["updated_on", "deployed_on"]), crons: crons.map(c => c.cron).sort(), subdomain, domains: domains.filter(d => d.service === name),
      routes, media, admission, secrets: secrets.map(s => ({ name: s.name, type: s.type })).sort((x, y) => x.name < y.name ? -1 : 1), queue,
      consumers: consumers.map(stable), queuesUsed: queues.filter(uses).map(x => x.queue_id).sort(), database: { id: dbId, name: info.name, ledger: ledger.results } } }
  }
  const all = async packages => { const x = {}; for (const role of ORDER) x[role] = await observe(role, packages)
    need(!packages || x.recognition.fixed.admission === x.publish.fixed.database.id, "admission_database_is_not_the_publish_database"); return x }
  let expires = 0
  const lasting = seconds => need(expires > Date.now() + seconds * 1000, "token_lifetime_too_short")
  async function identity(seconds) {
    const r = await get("/tokens/verify"); need(r?.id === t.tokenId && r.status === "active", "token_is_not_the_expected_one")
    need(!r.not_before || Date.parse(r.not_before) <= Date.now(), "token_is_not_valid_yet"); expires = Date.parse(r.expires_on); lasting(seconds)
  }
  return { head, version, newer, observe, all, identity, lasting, nameOf, a }
}

// ---- requests that change something

const message = digest => "managed-worker-update " + digest.slice(0, 16)
export const versionBody = (raw, id, code, digest) => ({ ...Object.fromEntries(COPIED.filter(k => raw[k] != null).map(k => [k, raw[k]])),
  // "inherit" from the exact serving version. The default is the newest one, which can be an upload that never served.
  bindings: raw.bindings.map(b => ({ name: b.name, type: "inherit", version_id: id })),
  ...(raw.bindings.some(b => b.name === MAILBOX_BINDING) ? { exports: MAILBOX } : {}),
  modules: [{ name: raw.modules[0].name, content_type: raw.modules[0].content_type, content_base64: Buffer.from(code).toString("base64") }],
  annotations: { "workers/message": message(digest) } })
export const deploymentBody = (id, why, digest) => ({ strategy: "percentage", versions: [{ version_id: id, percentage: 100 }], annotations: { "workers/message": `${why} ${digest.slice(0, 16)}` } })

// ---- comparisons with a plan

function checksFor(plan) {
  const old = role => plan.before[role].version
  const checkBefore = now => compare(Object.fromEntries(ORDER.map(r => [r, { version: old(r), fixed: plan.before[r].fixed }])),
    Object.fromEntries(ORDER.map(r => [r, { version: now[r].version, fixed: now[r].fixed }])), "state_differs_from_before")
  /** Same everything, except the script and the version that carries it. */
  const checkVersion = (role, now, id) => {
    need(now.id === id && now.number > old(role).number, "new_version_unexpected", { role })
    need(now.sha256 === plan.next[role], "new_bundle_digest_mismatch", { role })
    compare(without(old(role), ["id", "number", "sha256"]), without(now, ["id", "number", "sha256"]), "new_version_changes_more_than_the_script")
  }
  /** `history` also requires that no other deployment happened since the plan. */
  const checkAfter = (now, ids, roles = plan.steps, history = true) => {
    for (const role of ORDER) {
      compare(plan.before[role].fixed, now[role].fixed, "resources_or_settings_changed")
      if (!roles.includes(role)) { compare({ head: history && plan.before[role].head, version: old(role) }, { head: history && now[role].head, version: now[role].version }, "other_worker_changed"); continue }
      checkVersion(role, now[role].version, ids[role])
      need(!history || same(now[role].head.previous, { deployment: plan.before[role].head.deployment, versions: [[old(role).id, 100]] }), "another_deployment_in_between", { role })
    }
  }
  return { old, checkBefore, checkVersion, checkAfter }
}

const RECEIPT = "pirate.managed-worker-update-receipt/3", PLAN = "pirate.managed-worker-update-plan/2"
/** Which zones were read for routes. The Publishing automation token has no zone permission, so usually none. */
const zonesChecked = t => t.zoneIds.length ? [...t.zoneIds] : "no zone checked"
export function store(state) {
  const file = n => join(state, n + ".json"), has = n => existsSync(file(n)), bytes = n => readPrivate(file(n), "state_file_not_private"), load = n => JSON.parse(bytes(n))
  const plan = digest => { const p = load("plan-" + digest); need(p.schema === PLAN && digestOf(p) === digest, "plan_is_not_the_approved_one"); return p }
  // A record with drift, also one of an earlier release of this command, never counts as rolled back.
  const rolledBack = i => has("rolled-back-" + i) && load("rolled-back-" + i).drift?.length === 0
  // `returning` is there from before the first step back, so a way back that was cut is open and not applied.
  const applied = i => has("applied-" + i) && !["returning-", "rolled-back-", "rollback-drift-"].some(x => has(x + i))
  /** Versions of one Worker that a clean rollback record names as our own upload. */
  const retired = (role, until) => Array.from({ length: until }, (_, i) => i + 1).filter(rolledBack).map(i => load("rolled-back-" + i))
    .filter(r => r.schema === RECEIPT && UUID.test(r.uploaded?.[role] ?? "")).map(r => r.uploaded[role])
  return { file, has, bytes, load, plan, rolledBack, applied, retired, attempts: readdirSync(state).filter(n => /^intent-\d+\.json$/.test(n)).length }
}

const verified = new WeakSet()
/** True only for the object that acceptReceipt returned in this process, never for a copy or a look-alike. */
export const isVerifiedUpdate = x => typeof x === "object" && x !== null && verified.has(x)
const frozen = x => { if (x && typeof x === "object") { Object.values(x).forEach(frozen); Object.freeze(x) } return x }

/** Read-only, for the installer's inspection. `workers` are the versions and bundles of the original install.
 * Null when exactly those serve, for example after a rollback. Otherwise the original and the served versions, but only
 * when the receipt with the reviewed digest explains them and everything else is as it was. All other cases throw.
 * Routes are compared only in the zones that the plan names. Without zones none is read, and the receipt says so. */
export async function acceptReceipt({ state, receipt, accountId, prefix, profileHash, workers }, send) {
  const originalIds = Object.fromEntries(ORDER.map(role => [role, workers[role].version]))
  const connect = t => reader(t, async (method, path, body) => { guard(t, method, path, body, false); return send(path, body) }, originalIds)
  const workerIds = Object.fromEntries(ORDER.map(r => [r, workers[r].workerId])), first = connect({ accountId, prefix, workerIds, zoneIds: [] })
  let original = true
  for (const role of ORDER) original = (await first.head(role)).version === workers[role].version && original
  if (original) return null
  let plan, versions
  try {
    privateFolder(state, "state_folder_not_private"); const s = store(state)
    const n = Array.from({ length: s.attempts }, (_, i) => i + 1).find(i => s.has("applied-" + i) && sha(s.bytes("applied-" + i)) === receipt)
    need(DIGEST.test(receipt) && n, "receipt_digest_mismatch"); need(s.applied(n), "receipt_was_rolled_back")
    for (let i = n + 1; i <= s.attempts; i++) need(s.rolledBack(i), "a_later_attempt_exists")
    const r = s.load("applied-" + n), intent = s.load("intent-" + n), uploaded = s.load("uploaded-" + n)
    need(r.schema === RECEIPT && r.attempt === n && DIGEST.test(r.digest ?? ""), "receipt_invalid"); plan = s.plan(r.digest); versions = uploaded.versions
    need(plan.attempt === n && intent.digest === r.digest && uploaded.digest === r.digest && same(versions, r.versions) && same(Object.keys(versions).sort(), [...plan.steps].sort()), "receipt_invalid")
    need([r, plan.target].every(x => x.accountId === accountId && x.prefix === prefix) && [r.profileHash, plan.installed.profileHash].every(x => x === profileHash) && same(plan.target.workerIds, workerIds), "receipt_is_for_another_install")
    for (const role of ORDER) {
      const installed = { version: workers[role].version, sha256: workers[role].sha256 }
      need(same(plan.origin[role], installed) && plan.installed[role] === installed.sha256, "receipt_names_another_original", { role })
      need(same(r.workers[role], { workerId: workerIds[role], installed, live: { version: versions[role] ?? plan.before[role].version.id, sha256: plan.next[role] } }), "receipt_names_other_workers", { role })
    }
    need(same(r.zonesChecked, zonesChecked(plan.target)), "receipt_invalid")
  } catch (e) { throw e instanceof Stop ? e : new Stop("receipt_invalid") }
  const cf = connect(plan.target), now = await cf.all(), only = ["id", "number", "sha256"]
  checksFor(plan).checkAfter(now, versions, plan.steps, false)
  for (const role of ORDER) {
    // Independent of the saved plan: Cloudflare's own record of the original version.
    const { view } = await cf.version(role, workers[role].version); need(view.sha256 === workers[role].sha256, "original_bundle_digest_mismatch", { role })
    compare(without(view, only), without(now[role].version, only), "served_version_changes_more_than_the_script")
  }
  const accepted = frozen({ receipt, zonesChecked: zonesChecked(plan.target), workers: Object.fromEntries(ORDER.map(r => [r, {
    installed: { version: workers[r].version, sha256: workers[r].sha256 }, live: { version: now[r].version.id, sha256: now[r].version.sha256 } }])) })
  verified.add(accepted); return accepted
}

// ---- commands

/** `tokenId` names the token for `verify` and `rollback` when the one of the plan has ended since. */
export async function run({ mode, state, target, approve, tokenId }, connect, sleep = async () => {}, seen = () => {}) {
  const { file, has, bytes, load, plan: loadPlan, rolledBack, applied, retired, attempts } = store(state)
  const save = (n, v) => {
    const content = JSON.stringify(v, null, 1) + "\n", part = join(state, ".unfinished-" + n)
    // A power cut leaves the whole file or none. The link fails if the name is taken.
    rmSync(part, { force: true }); writeFileSync(part, content, { flag: "wx", mode: 0o600, flush: true })
    try { linkSync(part, file(n)) } finally { rmSync(part, { force: true }) }
    const fd = openSync(state, constants.O_DIRECTORY | constants.O_RDONLY); try { fsyncSync(fd) } finally { closeSync(fd) }
    return sha(content)
  }
  // Only reads are repeated: a new version or deployment can show up late.
  const settle = async f => { for (let i = 1; ; i++) { try { return await f() } catch (e) { if (i === 5 || e.message === "upload_changes_the_mailbox") throw e; await sleep(3000) } } }
  // Newer versions than the serving one are refused, except those that this command uploaded and rolled back.
  const foreign = async (cf, role, number, own = []) => {
    const mine = [...retired(role, attempts), ...own], unknown = []
    for (const id of (await cf.newer(role, number)).filter(id => !mine.includes(id))) if (!await unnamed(cf, role, id)) unknown.push(id)
    return unknown
  }
  // An upload whose answer never came, for example after a power cut, has no record with its id. The version itself names the
  // attempt, which must be rolled back, and it must hold exactly the code of that plan.
  async function unnamed(cf, role, id) {
    for (let i = 1; i <= attempts; i++) {
      if (!rolledBack(i) || has(`staged-${i}-${role}`)) continue
      const { digest } = load("intent-" + i), p = loadPlan(digest); if (!p.steps.includes(role)) continue
      const { raw, view } = await cf.version(role, id)
      if (raw.annotations?.["workers/message"] === message(digest) && view.sha256 === p.next[role]) return true
    }
    return false
  }
  // An update needs time for its own rollback as well. A rollback itself must not be refused for a short remaining life.
  const life = mode === "update" ? 600 : 60

  const build = async (t, attempt) => {
    need(t.installation, "original_version_unknown")
    seen("packages"); const packages = readPackages(t)
    seen("read-before"); const cf = reader(t, connect(t)); await cf.identity(life)
    const digests = p => ({ profileHash: p.profileHash, ...Object.fromEntries(ORDER.map(r => [r, p.roles[r].sha256])) })
    const before = await cf.all(packages)
    checkInstalledMailbox(before.recognition.version, t.installation)
    for (const role of packages.steps) need(!(await foreign(cf, role, before[role].version.number)).length, "a_newer_version_exists", { role })
    let last; for (let i = 1; i <= attempts; i++) if (applied(i)) last = load("applied-" + i)
    const origin = {}
    for (const role of ORDER) {
      const v = before[role].version, was = last?.workers?.[role]
      // The installer knows only the version it created, so an update of an update must still name that one.
      origin[role] = { version: t.installation[role], sha256: packages.installed.roles[role].sha256 }
      need(!last || same(was?.installed, origin[role]) && was.workerId === t.workerIds[role], "original_version_unknown", { role })
      need(same(last ? was.live : origin[role], { version: v.id, sha256: v.sha256 }), "original_version_unknown", { role })
      if (last) compare(loadPlan(last.digest).before[role].fixed, before[role].fixed, "state_changed_since_the_last_update")
    }
    const plan = { schema: PLAN, attempt, origin, target: t, steps: packages.steps, routesObserved: t.zoneIds.length > 0,
      installed: digests(packages.installed), running: digests(packages.running), next: digests(packages.target), before }
    return { plan, packages, cf }
  }

  if (mode === "plan") {
    for (let i = 1; i <= attempts; i++) need(rolledBack(i) || applied(i), "an_attempt_is_open_roll_it_back_first", { attempt: i })
    const t = readTarget(target)
    for (let i = 1; i <= attempts; i++) need(load("intent-" + i).prefix === t.prefix, "state_folder_is_for_another_install")
    const { plan } = await build(t, attempts + 1), digest = digestOf(plan)
    seen("save"); if (!has("plan-" + digest)) save("plan-" + digest, plan)
    return { ok: true, mode, writes: 0, digest, steps: plan.steps, running: plan.running, next: plan.next, routesObserved: plan.routesObserved,
      versions: Object.fromEntries(ORDER.map(r => [r, plan.before[r].version.id])) }
  }

  seen("plan"); need(tokenId === undefined || ID.test(tokenId) && mode !== "update", "arguments_invalid"); need(DIGEST.test(approve ?? "") && has("plan-" + approve), "plan_is_not_the_approved_one")
  const plan = loadPlan(approve), n = plan.attempt, t = tokenId ? { ...plan.target, tokenId } : plan.target, { old, checkBefore, checkVersion, checkAfter } = checksFor(plan)
  const done = (more = {}) => ({ schema: RECEIPT, digest: approve, attempt: n, ...more })
  const receipt = (versions, more) => save("applied-" + n, done({ versions, accountId: t.accountId, prefix: t.prefix, profileHash: plan.installed.profileHash, zonesChecked: zonesChecked(t),
    workers: Object.fromEntries(ORDER.map(r => [r, { workerId: t.workerIds[r], installed: plan.origin[r], live: { version: versions[r] ?? old(r).id, sha256: plan.next[r] } }])), ...more }))
  const deploy = async (cf, role, id, why) => { // true when Cloudflare confirmed, false when no readable answer came and the reads must decide
    try { await cf.api("POST", `${cf.a}/workers/scripts/${cf.nameOf(role)}/deployments`, deploymentBody(id, why, approve), true); return true } catch (e) { if (e.message !== "provider_unreachable_or_unreadable") throw e; return false }
  }
  const originalIds = Object.fromEntries(ORDER.map(role => [role, plan.origin[role].version]))
  const connected = async () => { const api = connect(t), cf = Object.assign(reader(t, api, originalIds), { api }); await cf.identity(life); return cf }

  async function restore(cf) {
    const ids = has("uploaded-" + n) ? load("uploaded-" + n).versions : {}, failed = [], restored = []
    for (const role of [...plan.steps].reverse()) {
      try {
        const h = await settle(() => cf.head(role))
        if (h.version === old(role).id) continue
        need(h.version === ids[role], "another_version_is_serving")
        compare(old(role), (await settle(() => cf.version(role, old(role).id))).view, "old_version_changed")
        await deploy(cf, role, old(role).id, "managed-worker-rollback")
        await settle(async () => need((await cf.head(role)).version === old(role).id, "old_version_is_not_serving"))
        restored.push(role)
      } catch (e) { failed.push({ role, code: e instanceof Stop ? e.message : "unexpected_error", ...(e.more?.status ? { status: e.more.status } : {}) }) }
    }
    need(!failed.length, "rollback_incomplete", { failed, restored })
    let drift = []
    try { await settle(async () => checkBefore(await cf.all())) } catch (e) { if (!e.more?.differs) throw e; drift = e.more.differs }
    // With drift the attempt stays open: no new plan until rollback runs again and finds the old state.
    const uploaded = Object.fromEntries(plan.steps.filter(r => has(`staged-${n}-${r}`)).map(r => [r, load(`staged-${n}-${r}`).version]))
    const name = (drift.length ? "rollback-drift-" : "rolled-back-") + n
    if (!has(name)) save(name, done({ restored, uploaded, versions: Object.fromEntries(ORDER.map(r => [r, old(r).id])), drift }))
    need(!drift.length, "rolled_back_but_something_else_differs", { restored, differs: drift })
    return { restored }
  }

  if (mode === "verify" || mode === "rollback") {
    need(has("intent-" + n) && load("intent-" + n).digest === approve, "nothing_attempted_with_this_plan"); need(n === attempts, "a_later_attempt_exists")
  }
  if (mode === "verify") {
    const cf = await connected(); seen("read-after")
    const now = await cf.all().catch(error => {
      // An interrupted deployment must not gain a receipt when a later read omits the report.
      if (error.message === "upload_changes_the_mailbox" && !has("applied-" + n) && !has("returning-" + n)) save("returning-" + n, done())
      throw error
    })
    need(has("rolled-back-" + n) || !has("rollback-drift-" + n), "rollback_left_drift_run_rollback_again")
    need(has("rolled-back-" + n) || !has("returning-" + n), "rollback_unfinished_run_rollback_again")
    if (has("rolled-back-" + n)) { checkBefore(now); return { ok: true, mode, writes: 0, digest: approve, serving: "old" } }
    need(has("uploaded-" + n), "update_never_reached_deployment"); const { versions } = load("uploaded-" + n); checkAfter(now, versions)
    const id = has("applied-" + n) ? sha(bytes("applied-" + n)) : receipt(versions, { by: "verify" })
    return { ok: true, mode, writes: 0, digest: approve, serving: "new", versions, receipt: id }
  }
  if (mode === "rollback") {
    need(!has("rolled-back-" + n), "already_rolled_back")
    const cf = await connected(); if (!has("returning-" + n)) save("returning-" + n, done())
    seen("rollback"); return { ok: true, mode, digest: approve, ...await restore(cf) }
  }

  need(mode === "update", "arguments_invalid"); need(n === attempts + 1, "already_attempted")
  const fresh = await build(t, n), { packages } = fresh; compare(plan, fresh.plan, "state_differs_from_the_plan")
  const cf = await connected()
  seen("intent"); save("intent-" + n, { digest: approve, prefix: t.prefix, running: plan.running, next: plan.next, rollbackTo: Object.fromEntries(plan.steps.map(r => [r, old(r).id])) })
  try {
    const versions = {}; let acknowledged = true
    for (const role of plan.steps) {
      seen("upload-" + role); const { raw, view } = await cf.version(role, old(role).id); compare(old(role), view, "old_version_changed")
      need(!(await foreign(cf, role, view.number)).length, "a_newer_version_exists", { role })
      const uploaded = await cf.api("POST", `${cf.a}/workers/workers/${t.workerIds[role]}/versions`, versionBody(raw, view.id, packages.target.roles[role].code, approve), true), id = uploaded?.id
      need(UUID.test(id ?? "") && id !== view.id, "upload_unconfirmed", { role })
      save(`staged-${n}-${role}`, done({ role, version: id })) // before any check, so that a rollback record can name it
      // The installation may create its Mailbox. An upload that creates or changes one would leave the waiting work behind.
      // The answer to the upload counts too: a real later read of a version that had created its Mailbox did not say so.
      need(changesNothing(uploaded.exports_reconciliation), "upload_changes_the_mailbox", { role })
      await settle(async () => checkVersion(role, (await cf.version(role, id)).view, id))
      await settle(async () => { need((await cf.newer(role, view.number)).includes(id), "upload_not_listed", { role }); need(!(await foreign(cf, role, view.number, [id])).length, "another_version_was_uploaded", { role }) }); versions[role] = id
    }
    save("uploaded-" + n, done({ versions }))
    seen("read-before-deploy")
    // Nothing serves the new code yet, and nothing else may have moved during the uploads.
    const still = await cf.all(); checkBefore(still)
    for (const role of ORDER) need(same(still[role].head, plan.before[role].head), "another_deployment_in_between", { role })
    for (const [i, role] of plan.steps.entries()) {
      cf.lasting(300); seen("deploy-" + role); acknowledged = await deploy(cf, role, versions[role], "managed-worker-update") && acknowledged
      seen("read-after-" + role); await settle(async () => checkAfter(await cf.all(), versions, plan.steps.slice(0, i + 1)))
    }
    seen("receipt"); const id = receipt(versions, { acknowledged })
    return { ok: true, mode, digest: approve, acknowledged, versions, receipt: id, rollbackTo: Object.fromEntries(plan.steps.map(r => [r, old(r).id])) }
  } catch (e) {
    const cause = { code: e instanceof Stop ? e.message : "unexpected_error", ...(e.more ?? {}) }
    if (cause.code === "upload_changes_the_mailbox" && has("uploaded-" + n)) save("returning-" + n, done())
    let back; try { back = { rolledBack: true, ...await restore(cf) } } catch (x) { back = { rolledBack: x.message === "rolled_back_but_something_else_differs", rollbackCode: x instanceof Stop ? x.message : "unexpected_error", ...(x.more ?? {}) } }
    throw new Stop("update_failed", { cause, ...back })
  }
}

export function parseArgs([mode, ...rest]) {
  const o = { mode }; need(rest.length === 4, "arguments_invalid")
  for (let i = 0; i < 4; i += 2) { const k = rest[i]?.slice(2); need(rest[i] === "--" + k && ["state", "target", "approve"].includes(k) && !(k in o), "arguments_invalid"); o[k] = rest[i + 1] }
  need(o.state?.startsWith("/") && (mode === "plan" ? o.target?.startsWith("/") : ["update", "verify", "rollback"].includes(mode) && DIGEST.test(o.approve ?? "")), "arguments_invalid")
  return o
}

if (import.meta.main) {
  process.umask(0o077); let phase = "arguments"
  try {
    const o = parseArgs(process.argv.slice(2)), token = process.env.CLOUDFLARE_API_TOKEN ?? readFileSync(0, "utf8"); delete process.env.CLOUDFLARE_API_TOKEN
    phase = "state"; if (o.mode === "plan" && !existsSync(o.state)) mkdirSync(o.state, { mode: 0o700 })
    privateFolder(o.state, "state_folder_not_private")
    console.log(JSON.stringify(await run(o, t => cloudflare(t, token), ms => new Promise(r => setTimeout(r, ms)), x => { phase = x }), null, 2))
  } catch (e) { console.log(JSON.stringify({ ok: false, phase, code: e instanceof Stop ? e.message : "unexpected_error", ...(e instanceof Stop ? e.more : {}) }, null, 2)); process.exitCode = 1 }
}
