// Fetches the provider replies that launch-journal-values.ts checks, with the
// UTC time of each read, and writes them to one new private file. The same
// checks choose the reads and run on every reply, so a refused capture leaves no
// file. The bearer tokens come from the environment and are never written.
import { resolve } from "node:path";
import { CommunityError, hashJson, insist, object } from "../packages/community/common.ts";
import { artifact, catalogBinding, cloudflareAccounts, competingWorkers, custodyRecord, deployedInstallation, emptyCatalog,
  emptyDatabase, everyPage, writerLists, type Replies, type Row } from "./launch-journal-values.ts";
import { destination, options, report } from "./launch-cli.ts";

export interface CapturePorts {
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** Milliseconds. */
  now(): number;
  token(name: "CLOUDFLARE_API_TOKEN" | "ACRCLOUD_CATALOG_TOKEN"): string | undefined;
}
interface Read { url: string; sql?: string; capturedAtMs: number; response: Row }
const live: CapturePorts = { fetch: (url, init) => fetch(url, init), now: Date.now, token: (name) => process.env[name] };
const maxBytes = 16 * 1024 ** 2;

// Only evidence fields may cross the file boundary. Never copy an opaque
// provider object, even under a known field name.
function fields(input: unknown, names: string[]): Row {
  const value = object(input), out: Row = {};
  for (const name of names) if (Object.hasOwn(value, name)) {
    const field = value[name];
    insist(field === null || ["string", "boolean", "number"].includes(typeof field), "evidence_capture_reply_invalid", 503);
    out[name] = field;
  }
  return out;
}

function list(input: unknown, select: (row: Row) => Row) {
  insist(Array.isArray(input), "evidence_capture_reply_invalid", 503);
  return input.map((item) => select(object(item)));
}

function catalogReply(url: string, reply: Row, catalog: Row) {
  const api = catalog.catalogOrigin + "/api/";
  insist(!(reply.links as Row | undefined)?.next && Number((reply.meta as Row | undefined)?.last_page ?? 1) <= 1,
    "journal_values_readback_incomplete");
  const bucketIds = (input: unknown) => list(input, (row) => fields(row, ["id"]));
  if (url === api + "base-projects/" + catalog.projectId) {
    const project = object(reply.data), accessKey = project.access_key;
    insist(typeof accessKey === "string" && accessKey, "journal_values_access_key_missing", 409);
    const accessKeySha256 = hashJson({ accessKey });
    insist(accessKeySha256 === catalog.accessKeySha256, "journal_values_catalog_changed", 409);
    return { data: { ...fields(project, ["id", "uid", "state", "region"]), buckets: bucketIds(project.buckets), accessKeySha256 } };
  }
  if (url === api + "buckets/" + catalog.bucketId)
    return { data: fields(reply.data, ["id", "uid", "state", "region", "type", "access_permission", "num", "size"]) };
  insist(url === api + "base-projects/" + catalog.projectId + "/buckets-status", "evidence_capture_reply_invalid");
  return { data: { File: list(object(reply.data ?? reply).File, (index) =>
    ({ nodes: fields(index.nodes, ["status"]), buckets: bucketIds(index.buckets) })) } };
}

function cloudflareReply(url: string, reply: Row, sql?: string): Row {
  insist(reply.success === true && (reply.errors === null || Array.isArray(reply.errors) && !reply.errors.length),
    "journal_values_readback_unconfirmed");
  const page = reply.result_info, path = new URL(url).pathname, result = reply.result;
  // R2 alone pages by a cursor. everyBucket follows it.
  const byCursor = path.endsWith("/r2/buckets");
  const out: Row = { success: true, errors: [] };
  if (page != null) {
    const info = object(page);
    insist((byCursor || !info.cursor) && !info.cursors, "journal_values_readback_incomplete");
    out.result_info = fields(info, ["total_count", "total_pages", "count", "page", "per_page", ...(byCursor ? ["cursor"] : [])]);
  }
  if (path.endsWith("/d1/database")) {
    out.result = list(result, row => fields(row, ["name"]));
  } else if (byCursor) {
    const { buckets, cursor, truncated } = object(result), info = object(page ?? {});
    insist(!cursor && (info.cursor || !truncated && !info.is_truncated && !info.truncated), "journal_values_readback_incomplete");
    out.result = list(buckets, row => fields(row, ["name"]));
  } else if (path.endsWith("/workers/workers")) {
    out.result = list(result, (row) => fields(row, ["name", "deployed_on"]));
  } else if (path.endsWith("/settings")) {
    out.result = { bindings: list(object(result).bindings ?? [], (row) => fields(row, ["name", "type"])) };
  } else if (path.endsWith("/queues")) {
    const endpoints = (v: unknown) => list(v ?? [], (row) => fields(row, ["type", "script", "script_name"]));
    out.result = list(result, (queue) => ({
      ...fields(queue, ["queue_name", "consumers_total_count", "producers_total_count"]),
      producers: endpoints(queue.producers), consumers: endpoints(queue.consumers),
    }));
  } else if (sql !== undefined && path.endsWith("/query")) {
    const columns = sql.startsWith("SELECT id,name,hash ") ? ["id", "name", "hash"] :
      sql.startsWith("SELECT name ") ? ["name"] : ["n"];
    out.result = list(result, (query) => ({ ...fields(query, ["success"]), meta: fields(query.meta, ["served_by_primary"]),
      results: list(query.results, (row) => fields(row, columns)) }));
  } else {
    insist(path.includes("/d1/database/"), "evidence_capture_reply_invalid");
    out.result = fields(result, ["uuid", "name"]);
  }
  return out;
}

function recorder(ports: CapturePorts, name: Parameters<CapturePorts["token"]>[0], catalog?: Row) {
  const token = ports.token(name), reads: Read[] = [];
  insist(token && token.length >= 8 && !/[^\x21-\x7e]/.test(token), "evidence_capture_token_required");
  const source: Replies = {
    async take(url, sql) {
      // The time before the request, so a slow reply never looks newer than it is.
      // The entry takes its place now, so reads that run together stay in this order.
      const read = { url, ...(sql === undefined ? {} : { sql }), capturedAtMs: ports.now() } as Read;
      reads.push(read);
      let reply: Row;
      try {
        const response = await ports.fetch(url, { headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          ...(sql === undefined ? {} : { method: "POST", body: JSON.stringify({ sql }) }),
          redirect: "error", cache: "no-store", signal: AbortSignal.timeout(20_000) });
        insist(response.status === 200 && !response.redirected, "evidence_capture_provider_refused");
        const bytes = await response.arrayBuffer();
        insist(bytes.byteLength <= maxBytes, "evidence_capture_provider_refused");
        reply = object(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)));
      } catch { throw new CommunityError("evidence_capture_provider_refused", 503); }
      const response = catalog ? catalogReply(url, reply, catalog) : cloudflareReply(url, reply, sql);
      insist(!JSON.stringify(response).includes(token), "evidence_capture_has_secret");
      return read.response = response;
    },
    finish() {},
  };
  return { source, reads };
}
const readbackFile = (reads: Read[]) => ({ schema: "pirate.provider-readback/1", reads });

/** Both deployed D1 databases, one file each. */
export async function captureDatabases(files: { config: string; publishing: string; recognition: string }, ports = live) {
  const { base, services } = await deployedInstallation(files.config);
  insist(resolve(files.publishing) !== resolve(files.recognition), "launch_output_exists", 409);
  const outputs = [["publishing", await destination(files.publishing)], ["recognition", await destination(files.recognition)]] as const;
  const captured = [];
  for (const [service, write] of outputs) {
    const { source, reads } = recorder(ports, "CLOUDFLARE_API_TOKEN");
    await emptyDatabase(source, base, services[service]);
    captured.push({ write, reads });
  }
  const [publishing, recognition] = [await captured[0]!.write(readbackFile(captured[0]!.reads)),
    await captured[1]!.write(readbackFile(captured[1]!.reads))];
  return { publishingSha256: publishing.sha256, recognitionSha256: recognition.sha256 };
}

/** The ACRCloud project, bucket and index of the binding. */
export async function captureCatalog(files: { binding: string; output: string }, ports = live) {
  const binding = catalogBinding((await artifact(files.binding)).value), write = await destination(files.output);
  const { source, reads } = recorder(ports, "ACRCLOUD_CATALOG_TOKEN", binding);
  await emptyCatalog(source, binding);
  return { sha256: (await write(readbackFile(reads))).sha256 };
}

/** Every Worker and queue of the account. `others` is the operator's statement
 * about Workers of other installations. */
export async function captureInventory(files: { config: string; custody: string; others: string; output: string }, ports = live) {
  const { custody, deployedAt } = await custodyRecord(files), others = (await artifact(files.others)).value.otherCatalogs;
  insist(Array.isArray(others), "journal_values_other_catalog_invalid");
  const write = await destination(files.output), { source, reads } = recorder(ports, "CLOUDFLARE_API_TOKEN");
  const { phase, undeployedWorkers } = await competingWorkers(source, cloudflareAccounts + custody.accountId, custody,
    others.map((other) => object(other)), deployedAt);
  const { namespace, projectId, bucketId } = object(custody.binding);
  const { sha256 } = await write({ schema: "pirate.catalog-writer-inventory/1", accountId: custody.accountId,
    installationId: custody.installationId, namespace, projectId, bucketId, writer: custody.writer,
    ...Object.fromEntries(writerLists.map((name) => [name, custody[name]])), otherCatalogs: others, reads });
  return { phase, undeployedWorkers, sha256 };
}

/** Every bucket of the account. Cloudflare may give fewer than `per_page`, and
 * only a reply without a cursor is the last one. */
async function everyBucket(source: Replies, url: string) {
  const all: Row[] = [], followed = new Set<unknown>();
  for (let cursor: unknown; ;) {
    const body = await source.take(url + "?per_page=1000" + (cursor ? "&cursor=" + encodeURIComponent(String(cursor)) : ""));
    const info = (body.result_info ?? {}) as Row;
    all.push(...body.result as Row[]);
    if (!info.cursor) {
      insist(info.total_count === undefined || Number(info.total_count) <= all.length, "journal_values_readback_incomplete");
      return all;
    }
    insist(!followed.has(info.cursor), "journal_values_readback_incomplete");
    followed.add(cursor = info.cursor);
  }
}

/** A queue consumer cannot exist without its queue. Return names, and when each
 * Worker was deployed, to the caller's private pipe. Never infer absence from a refused read. */
export async function captureNames(account: string, ports = live) {
  insist(/^[0-9a-f]{32}$/.test(account), "launch_arguments_invalid");
  const base = cloudflareAccounts + account;
  const { source } = recorder(ports, "CLOUDFLARE_API_TOKEN");
  const names = (items: unknown, key = "name") => {
    insist(Array.isArray(items), "journal_values_readback_incomplete");
    const result = items.map(item => object(item)[key]);
    insist(new Set(result).size === result.length && result.every(v => typeof v === "string" && v),
      "journal_values_readback_incomplete");
    return result;
  };
  const [workers, queues, databases, buckets] = await Promise.all([everyPage(source, base + "/workers/workers"),
    everyPage(source, base + "/queues"), everyPage(source, base + "/d1/database"), everyBucket(source, base + "/r2/buckets")]);
  return { deployed: workers.map((row) => fields(row, ["name", "deployed_on"])), names: { workers: names(workers), queues: names(queues, "queue_name"), databases: names(databases), buckets: names(buckets) } };
}

if (import.meta.main) await report(async () => {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "names") return { ok: true, ...await captureNames(options(rest, ["account"]).account) };
  if (command === "databases") return { ok: true, ...await captureDatabases(options(rest, ["config", "publishing", "recognition"])) };
  if (command === "catalog") return { ok: true, ...await captureCatalog(options(rest, ["binding", "output"])) };
  insist(command === "inventory", "launch_arguments_invalid");
  return { ok: true, ...await captureInventory(options(rest, ["config", "custody", "others", "output"])) };
});
