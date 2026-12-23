// The capture command against a provider that lives in this process. Nothing here
// opens a connection. The captured files then go through launch-journal-values.ts.
//
// Ways the command could fail, written before the tests:
// 1. It stops at the first page of a list, or accepts a page that was cut.
// 2. It saves or prints a token, the project secret or a Worker's plain variable.
// 3. It leaves a file behind after a reply that proves nothing.
// 4. It records a time later than the read, or sends a token to another host.
// 5. It reads the Workers one after another, or so many at once that Cloudflare refuses,
//    or goes on after a refusal, or saves reads that ran together under another time.
import assert from "node:assert/strict";
import { mkdir, readFile, stat } from "node:fs/promises";
import test from "node:test";
import { captureCatalog, captureDatabases, captureInventory, captureNames, type CapturePorts } from "../harness/launch-evidence-capture.ts";
import { associationEvidence, custodyEvidence, journalValues } from "../harness/launch-journal-values.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { refused, runLaunch } from "./fixtures/launch-cli.ts";
import { accessKey, accountId, base, catalogReads, installation, installationId, listed, ok, type Read } from "./fixtures/launch-installation.ts";
import { privateFiles, syntheticCommunity } from "./fixtures/synthetic-launch-signing.ts";

const tokens = { CLOUDFLARE_API_TOKEN: "synthetic-cloudflare-token", ACRCLOUD_CATALOG_TOKEN: "synthetic-catalog-token" };
const absent = (path: string) => assert.rejects(stat(path), { code: "ENOENT" }, path);

function provider(replies: (url: string, sql?: string) => Read | undefined) {
  const requests: { url: string; at: number }[] = [], load = { now: 0, most: 0 };
  const ports: CapturePorts = { now: Date.now, token: (name) => tokens[name], async fetch(url, init) {
    const at = Date.now(), cloudflare = url.startsWith("https://api.cloudflare.com/");
    assert.equal((init.headers as Record<string, string>).authorization,
      "Bearer " + tokens[cloudflare ? "CLOUDFLARE_API_TOKEN" : "ACRCLOUD_CATALOG_TOKEN"]);
    assert.equal(init.redirect, "error");
    const sql = init.method === "POST" ? JSON.parse(init.body as string).sql as string : undefined, reply = replies(url, sql);
    requests.push({ url, at });
    load.most = Math.max(load.most, ++load.now);
    // Later requests are answered first, as a real provider may do.
    await new Promise((done) => setTimeout(done, 6 - requests.length % 6));
    load.now--;
    return reply ? Response.json(reply.response) : new Response("no such reply", { status: 404 });
  } };
  return { ports, requests, load };
}
const saved = async (path: string, requests: { at: number }[]) => {
  const text = await readFile(path, "utf8"), { reads } = JSON.parse(text);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  for (const token of Object.values(tokens)) assert(!text.includes(token));
  assert.equal(reads.length, requests.length);
  for (const [i, read] of reads.entries()) assert(Number.isSafeInteger(read.capturedAtMs) && read.capturedAtMs <= requests[i]!.at);
  return { text, reads };
};

test("a capture of both databases proves the journal values", async (t) => {
  const f = await installation(t), all = () => [...f.reads("publishing"), ...f.reads("recognition")];
  const from = (reads: Read[]) => (url: string, sql?: string) => reads.find((read) => read.url === url && read.sql === sql);
  const outputs = (name: string) => ({ config: f.paths.config, publishing: f.files.path(name + "-publishing.json"),
    recognition: f.files.path(name + "-recognition.json") });

  const aliases = outputs("aliases"), unused = provider(from(all()));
  await assert.rejects(captureDatabases({ ...aliases, recognition: aliases.publishing.replace(/\/([^/]+)$/, "/./$1") },
    unused.ports), { message: "launch_output_exists" });
  assert.equal(unused.requests.length, 0);
  await absent(aliases.publishing);

  const good = outputs("good"), { ports, requests } = provider(from(all()));
  await captureDatabases(good, ports);
  const half = f.reads("publishing").length;
  await saved(good.publishing, requests.slice(0, half));
  await saved(good.recognition, requests.slice(half));
  assert.equal((await journalValues(good)).publishing.epoch, f.epochs.publishing);
  await assert.rejects(captureDatabases(good, ports), { message: "launch_output_exists" });

  // The clock of the capture is recorded, so an old read cannot prove this deployment.
  const old = outputs("old");
  await captureDatabases(old, { ...ports, now: () => 1 });
  await assert.rejects(journalValues(old), { message: "journal_values_readback_stale" });

  const replica = all(), last = replica.at(-1)!;
  last.response.result[0].meta.served_by_primary = false;
  const bad = outputs("replica");
  await assert.rejects(captureDatabases(bad, provider(from(replica)).ports), { message: "journal_values_readback_unconfirmed" });
  await absent(bad.publishing);
  await absent(bad.recognition);
});

test("a capture of the catalog and the account follows every page and keeps no secret", async (t) => {
  const files = await privateFiles(t), writer = "pirate-synthetic-recognition", stateDir = files.path("state");
  await mkdir(stateDir, { mode: 0o700 });
  const { associationEvidenceSha256: _, ...stock } = (await syntheticCommunity()).recognitionBody({}).binding;
  const draft = { ...stock, accessKeySha256: hashJson({ accessKey }) }, binding = await files.save("binding.json", draft);

  const catalog = (change: (reads: Read[]) => unknown = () => {}) => {
    const reads = catalogReads();
    reads[0]!.response.data.access_secret = "synthetic-project-secret";
    for (const read of reads) {
      read.response.trace = "synthetic-opaque";
      read.response.data.unexpected = "synthetic-opaque";
    }
    reads[0]!.response.data.buckets[0].auth = "synthetic-opaque";
    reads[2]!.response.data.File[0].nodes.private = "synthetic-opaque";
    change(reads);
    return provider((url) => reads.find((read) => read.url === url));
  };
  const readback = files.path("readback.json"), acr = catalog();
  await captureCatalog({ binding, output: readback }, acr.ports);
  const captured = await saved(readback, acr.requests);
  assert(!captured.text.includes("synthetic-project-secret"));
  assert(!captured.text.includes("synthetic-opaque"));
  assert(!captured.text.includes(accessKey));
  assert(!captured.text.includes("access_key"));
  assert.equal(captured.reads[0].response.data.accessKeySha256, draft.accessKeySha256);
  const { associationEvidenceSha256 } = await associationEvidence(draft, readback);

  const lists = { httpWriters: [], scheduledWriters: [], queueWriters: [], externalWriters: [] }, profileHash = hashText("profile");
  const paths = { config: await files.save("config.json", { profileHash, stateDir, accountId, installationId,
    custody: { writers: [writer], bindingDigest: hashJson({ ...draft, associationEvidenceSha256 }) } }), others: await files.save("others.json", { otherCatalogs: [] }),
    custody: await files.save("custody.json", { schema: "pirate.managed-catalog-custody/1", accountId, installationId, profileHash,
      binding: { ...draft, associationEvidenceSha256 }, writer, ...lists }) };
  // 205 other Workers and 101 other queues, so both lists have more than one page.
  const other = (i: number) => "unrelated-" + i;
  type Account = { workers: string[]; queues: string[]; holders: string[]; edit?: (read: Read) => void };
  const account = ({ workers, queues, holders, edit }: Account) => provider((url) => {
    const { pathname, searchParams } = new URL(url), page = Number(searchParams.get("page")), path = pathname.split("/accounts/" + accountId)[1]!;
    let read: Read;
    if (path === "/workers/workers") read = listed(base + path, workers.map((name) => ({ id: "0".repeat(32), name })), page);
    else if (path === "/queues") read = listed(base + path, queues.map((queue_name) => ({ queue_name,
      producers: [{ type: "worker", script: writer }], consumers: [{ type: "worker", script_name: writer }] })), page);
    else {
      const name = path.split("/")[3]!;
      read = { url, response: ok({ bindings: [{ type: "plain_text", name: "NOTE", text: "synthetic-plain-variable" },
        ...holders.includes(name) ? [{ type: "secret_text", name: "ACRCLOUD_CATALOG_TOKEN" }] : []] }) };
    }
    read.response.additional = "synthetic-extra";
    if (Array.isArray(read.response.result)) for (const row of read.response.result) row.metadata = { internal: "synthetic-extra" };
    edit?.(read);
    return read;
  });
  const full: Account = { workers: [...Array.from({ length: 205 }, (_, i) => other(i)), writer],
    queues: [...Array.from({ length: 101 }, (_, i) => other(i)), writer + "-jobs"], holders: [writer] };

  const inventory = files.path("inventory.json"), cloud = account(full);
  assert.equal((await captureInventory({ ...paths, output: inventory }, cloud.ports)).phase, "deployed");
  assert(cloud.load.most > 5 && cloud.load.most <= 10, "at once: " + cloud.load.most);
  const pages = (path: string) => cloud.requests.filter((r) => r.url.startsWith(base + path)).map((r) => r.url.split("&page=")[1]);
  assert.deepEqual([pages("/workers/workers?"), pages("/queues?")], [["1", "2", "3"], ["1", "2"]]);
  assert.doesNotMatch((await saved(inventory, cloud.requests)).text, /synthetic-plain-variable|synthetic-extra/);
  assert.equal((await custodyEvidence({ ...paths, readback, inventory })).phase, "deployed");

  const fresh = files.path("fresh.json"), empty = { workers: [other(1)], queues: [], holders: [] };
  assert.equal((await captureInventory({ ...paths, output: fresh }, account(empty).ports)).phase, "before_deploy");
  assert.equal((await custodyEvidence({ ...paths, readback, inventory: fresh })).phase, "before_deploy");

  // No settings endpoint exists for an undeployed Worker. Its name must still count on its page.
  for (const absent of [false, true]) {
    const optional = account({ workers: [other(7), other(8), writer], queues: [writer + "-jobs"], holders: [writer],
      edit(read) {
        if (read.url.includes("/workers/workers?")) read.response.result[0].deployed_on = null;
        if (read.url.includes("/unrelated-8/settings")) read.response.result = absent ? {} : { bindings: null };
        if (read.url.includes("/queues?")) read.response.result[0] = { queue_name: writer + "-jobs",
          ...absent ? {} : { producers: null, consumers: null } };
      } });
    const output = files.path("optional-" + Number(absent) + ".json");
    const captured = await captureInventory({ ...paths, output }, optional.ports);
    assert.equal(captured.phase, "deployed");
    assert.equal(captured.undeployedWorkers, 1);
    assert(!optional.requests.some((r) => r.url.includes("/unrelated-7/settings")));
    assert(optional.requests.some((r) => r.url.includes("/unrelated-8/settings")));
    assert.equal((await custodyEvidence({ ...paths, readback, inventory: output })).phase, "deployed");
  }

  // A refused capture leaves no file.
  const refusedFile = files.path("refused.json");
  const refuses = async (code: string, value: Account) => {
    await assert.rejects(captureInventory({ ...paths, output: refusedFile }, account(value).ports), { message: code }, code);
    await absent(refusedFile);
  };
  await refuses("journal_values_writer_queue_present_without_worker", { ...full, edit(read) {
    if (read.url.includes("/workers/workers?")) for (const worker of read.response.result)
      if (worker.name === writer) worker.deployed_on = null;
  } });
  await refuses("journal_values_readback_incomplete", { ...full, edit(read) {
    if (read.url.includes("/queues?")) for (const queue of read.response.result)
      if (queue.queue_name === writer + "-jobs") Object.assign(queue, { producers: null, producers_total_count: 1 });
  } });
  await refuses("journal_values_readback_unconfirmed", { ...empty, edit(read) {
    if (read.url.includes("/workers/workers?")) read.response.result[0].name = 17;
  } });
  await refuses("journal_values_other_writer", { ...full, holders: [writer, other(204)] }); // Only on the third page.
  await refuses("journal_values_writer_worker_present_without_queue", { ...full, queues: [other(1)] });
  await refuses("journal_values_writer_queue_present_without_worker", { ...full, workers: [other(1)], holders: [] });
  for (const edit of [(read: Read) => { delete read.response.result_info; },
    (read: Read) => { if (read.url.endsWith("&page=2")) read.response.result.pop(); }])
    await refuses("journal_values_readback_incomplete", { ...full, edit });
  const stopped = account({ ...full, edit(read) { if (read.url.includes("/unrelated-20/settings")) read.response.success = false; } });
  await assert.rejects(captureInventory({ ...paths, output: refusedFile }, stopped.ports), { message: "journal_values_readback_unconfirmed" });
  await absent(refusedFile);
  assert(stopped.requests.length < 50, "requests after a refusal: " + stopped.requests.length);
  await refuses("evidence_capture_has_secret", { ...empty, workers: [tokens.CLOUDFLARE_API_TOKEN] });

  for (const [code, { ports }] of [
    ["journal_values_access_key_missing", catalog((reads) => { delete reads[0]!.response.data.access_key; })],
    ["journal_values_access_key_missing", catalog((reads) => { reads[0]!.response.data.access_key = ""; })],
    ["journal_values_access_key_missing", catalog((reads) => {
      delete reads[0]!.response.data.access_key;
      reads[0]!.response.data.accessKeySha256 = draft.accessKeySha256;
    })],
    ["journal_values_catalog_changed", catalog((reads) => {
      reads[0]!.response.data.access_key = "different";
      reads[0]!.response.data.accessKeySha256 = draft.accessKeySha256;
    })],
    ["evidence_capture_provider_refused", catalog((reads) => { reads.pop(); })],
    ["evidence_capture_token_required", { ports: { ...acr.ports, token: () => undefined } }],
    ["evidence_capture_provider_refused", { ports: { ...acr.ports, fetch: () => Promise.reject(new Error(tokens.ACRCLOUD_CATALOG_TOKEN)) } }],
  ] as const) {
    await assert.rejects(captureCatalog({ binding, output: refusedFile }, ports), { message: code }, code);
    await absent(refusedFile);
  }
  assert.deepEqual(await runLaunch("launch-evidence-capture.ts", ["other"]), refused("launch_arguments_invalid"));
});

test("the names of an account are read to the last page of every list", async () => {
  const many = (kind: string, count: number) => Array.from({ length: count }, (_, i) => `${kind}-${String(i).padStart(3, "0")}`);
  const all = { workers: many("worker", 205), queues: many("queue", 101), databases: many("database", 120), buckets: many("bucket", 47) };
  // R2 gives at most 20 buckets here, whatever the request asks for, and a cursor while there are more.
  const account = (edit: (reply: any, cursor: string | null) => void = () => {}) => provider((url) => {
    const { pathname, searchParams } = new URL(url), path = pathname.split("/accounts/" + accountId)[1]!, page = Number(searchParams.get("page"));
    if (path === "/workers/workers") return listed(base + path, all.workers.map((name) => ({ name, deployed_on: name === "worker-000" ? null : "2026-12-23" })), page);
    if (path === "/queues") return listed(base + path, all.queues.map((queue_name) => ({ queue_name })), page);
    if (path === "/d1/database") return listed(base + path, all.databases.map((name) => ({ name })), page);
    assert.equal(path, "/r2/buckets");
    const cursor = searchParams.get("cursor"), from = cursor ? Number(/^after\+(\d+)=$/.exec(cursor)![1]) : 0;
    const response = { ...ok({ buckets: all.buckets.slice(from, from + 20).map((name) => ({ name, creation_date: "2026-12-23" })) }),
      result_info: { per_page: 20, ...(from + 20 < all.buckets.length ? { cursor: `after+${from + 20}=` } : {}) } };
    edit(response, cursor);
    return { url, response };
  });
  const good = account();
  assert.deepEqual(await captureNames(accountId, good.ports), { names: all,
    deployed: all.workers.map((name) => ({ name, deployed_on: name === "worker-000" ? null : "2026-12-23" })) });
  assert.equal(good.requests.filter((r) => r.url.includes("/r2/buckets")).length, 3);

  for (const edit of [
    (reply: any) => { reply.result_info.cursor = "after+20="; }, // The same page for ever.
    (reply: any, cursor: string | null) => { if (cursor) { delete reply.result_info.cursor; reply.result_info.is_truncated = true; } },
    (reply: any, cursor: string | null) => { if (cursor) { delete reply.result_info.cursor; reply.result_info.total_count = 47; } },
    (reply: any, cursor: string | null) => { if (cursor) reply.result.buckets[0].name = "bucket-000"; },
  ]) await assert.rejects(captureNames(accountId, account(edit).ports), { message: "journal_values_readback_incomplete" });
  await assert.rejects(captureNames(accountId, account((reply, cursor) => { if (cursor) reply.success = false; }).ports),
    { message: "journal_values_readback_unconfirmed" });
});
