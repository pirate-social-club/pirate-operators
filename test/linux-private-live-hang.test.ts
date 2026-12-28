// A storage node that accepts and never answers might cost a host the whole
// Live: the page stops after 20 s without an accepted upload, and the service
// after 40 s without a heartbeat. The entry, the journal, the launchers and
// the author's protocol are real. The node and the chain are simulated.
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Miniflare, Response as LocalResponse, type Request as LocalRequest } from "miniflare";
import { LIVE_ROOM } from "../packages/community/live.ts";
import { header, hosting, installation, nodeUrl, providers } from "./fixtures/private-live-host.ts";
import { launchers } from "./fixtures/private-live-launchers.ts";

test("a node that never answers for a minute does not end a Live on air", { timeout: 170_000 }, async t => {
  const site = await installation(), { origin, identity, endpoints } = site;
  const setupId = crypto.randomUUID(), provider = providers(site.communityId, setupId);
  const { bootId, ...selected } = identity, f = await launchers(t, selected, bootId);
  const forward = (req: LocalRequest) => new Promise<LocalResponse>((resolve, reject) => {
    const { pathname, search } = new URL(req.url);
    const names = ["content-type", "content-length", "transfer-encoding", "swarm-postage-batch-id"];
    const headers = Object.fromEntries(names.flatMap(name => req.headers.has(name) ? [[name, req.headers.get(name)!]] : []));
    const out = httpRequest({ socketPath: join(f.scratch, "author.sock"), agent: false, method: req.method,
      path: pathname + search, headers: { ...headers, host: new URL(nodeUrl).host } }, async res => {
      const chunks: Buffer[] = [];
      for await (const chunk of res) chunks.push(chunk);
      const proof = res.headers[header];
      resolve(new LocalResponse(chunks.length ? Buffer.concat(chunks) : null, { status: res.statusCode!,
        headers: typeof proof === "string" ? { [header]: proof } : {} }));
    }).once("error", reject);
    void req.arrayBuffer().then(bytes => out.end(Buffer.from(bytes)), reject);
  });
  const worker = new Miniflare({
    cf: false, modules: true, script: site.script, compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    bindings: site.bindings, d1Databases: ["DB"], r2Buckets: ["MEDIA"],
    serviceBindings: {
      COMMUNITY_LIVE_WRITER_SERVICE: async () => new LocalResponse(null, { status: 403 }),
      COMMUNITY_LIVE_AUTHOR_SERVICE: forward,
      COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM })),
    },
    outboundService: async (req: LocalRequest) => {
      if (!endpoints.some(endpoint => new URL(req.url).origin === endpoint)) return new LocalResponse(null, { status: 403 });
      const { id, method, params } = JSON.parse(await req.text());
      return new LocalResponse(JSON.stringify({ jsonrpc: "2.0", id, result: provider.chain(method, params) }));
    },
  });
  t.after(() => worker.dispose());
  const { db, host, reserve } = await hosting(worker, site, provider, setupId, origin);
  await reserve();
  provider.mine();
  f.node.write = async path => Response.json(provider.replies[path] ?? { reference: "f".repeat(64) });
  f.node.health = async () => Response.json(provider.replies["/health"]);
  await f.startAuthor();
  await f.ready();
  const capture = { ...host, "x-live-capture": crypto.randomUUID() };
  const started = await worker.dispatchFetch(origin + "/api/live/setup/" + setupId + "/go-live", { method: "POST", headers: capture });
  const start = await started.json() as { broadcast: { id: string } };
  assert.equal(started.status, 201, JSON.stringify(start));
  const live = origin + "/api/live/broadcast/" + start.broadcast.id;

  const slowest = { heartbeat: 0, upload: 0 };
  async function answered(kind: keyof typeof slowest, reply: ReturnType<typeof worker.dispatchFetch>, status: number) {
    const at = Date.now(), response = await reply;
    assert.equal(response.status, status, await response.text());
    slowest[kind] = Math.max(slowest[kind], Date.now() - at);
  }
  // What the host's page does: a heartbeat, and a file for each four seconds.
  let files = 0;
  async function picture() {
    const path = files ? "segment-" + files + ".m4s" : "init.m4s", at = Date.now(), body = "picture " + files;
    await answered("heartbeat", worker.dispatchFetch(live + "/heartbeat", { method: "POST",
      headers: { ...capture, "content-type": "application/json" }, body: JSON.stringify({ failed: false }) }), 200);
    await answered("upload", worker.dispatchFetch(live + "/file/" + path, { method: "PUT", body,
      headers: { ...capture, "content-length": String(body.length), "x-live-upload-order": "contiguous",
        "x-live-capture-completed-at-ms": String(at),
        ...(files && { "x-live-segment-timing": "4.000," + new Date(at).toISOString() }) } }), 201);
    files++;
    await delay(Math.max(0, 4000 - (Date.now() - at)), undefined, { signal: t.signal });
  }
  const journal = async () => (await db.prepare("SELECT path,status FROM live_swarm_publication_events ORDER BY sequence")
    .all<{ path: string; status: string }>()).results;

  const { write, health } = f.node, from = Date.now();
  let waits = 0;
  const silent = (signal: AbortSignal) => new Promise<Response>((_resolve, reject) => {
    waits++;
    signal.addEventListener("abort", () => reject(Error()), { once: true });
  });
  f.node.health = silent;
  f.node.write = (_, signal) => silent(signal);
  while (Date.now() - from < 62_000) await picture();
  assert(waits > 2, "the node was asked and kept silent");
  assert((await journal()).every(file => file.status !== "confirmed"));
  const row = await db.prepare("SELECT admission_state,broadcast_json FROM live_broadcasts").first<Record<string, string>>();
  assert.equal(row?.admission_state, "preparing");
  assert.partialDeepStrictEqual(JSON.parse(row!.broadcast_json!), { state: "live" });
  assert.equal(f.connections(), 1, "the author's process stayed");

  // Nothing is lost: the service sends what it kept once the node answers.
  f.node.health = health;
  f.node.write = write;
  const missed = files, back = Date.now();
  while ((await journal()).slice(0, missed).some(file => file.status !== "confirmed")) {
    assert(Date.now() - back < 60_000, JSON.stringify(await journal()));
    await picture();
  }
  t.diagnostic(JSON.stringify({ files: missed, nodeWaits: waits, sentAgainAfterMs: Date.now() - back, slowestMs: slowest }));
  assert.equal(f.connections(), 1);
});
