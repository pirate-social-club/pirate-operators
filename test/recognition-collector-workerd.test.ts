import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Effect } from "effect";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { catalogPhaseTransitionStatements } from "../packages/community/catalog-phase-transition.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { publicationStep } from "../packages/community/publication.ts";
import { resumeUncertainJob } from "../packages/community/publication-store.ts";
import { signCanonicalRequest, verifyCanonicalResponse, type CanonicalWireRequest } from "../packages/recognition/canonical-protocol.ts";
import { proofHeader, receiptHeader } from "../packages/recognition/collector-channel.ts";
import { originalOperationId, reservationId } from "../packages/recognition/intent.ts";
import { firstSongDriver } from "../services/first-song-driver.ts";
import { applyCatalogObligations, communityRuntime, runRetainedBatch } from "./community-runtime.ts";
import { accountFence } from "./fixtures/recognition-collector-workerd.ts";
import { workerMailbox } from "./fixtures/recognition-mailbox-requests.ts";
import { prepareSong } from "./fixtures/recognition-songs.ts";
import { reservationFixture } from "./recognition-reservation-fixture.ts";
import { rows } from "./recognition-reservation-helpers.ts";

const faults = ["poll", "opening", "answer", "refusal", "single 403", "batch 403"] as const;
type Fault = typeof faults[number];

let compiled: Promise<string> | undefined;
async function exercise(t: TestContext, fault: Fault) {
  let matches = 0;
  const service = await reservationFixture({ named: true, wrapProvider: () => ({
    async request(request) {
      assert.equal(new URL(request.url).pathname, "/v1/identify");
      matches++;
      return Response.json({ status: { code: 0 }, metadata: { music: [{ acrid: "fixture-match" }] } });
    },
  }) });
  t.after(() => service.dispose());
  const app = service.apps[0]!, host = app.f, config = host.configuration;
  const script = await (compiled ??= build({
    entryPoints: ["test/fixtures/recognition-collector-workerd.ts"], bundle: true, write: false,
    format: "esm", platform: "browser", target: "es2024", external: ["node:*", "cloudflare:workers"],
  }).then(bundle => bundle.outputFiles[0].text));
  t.diagnostic("Site bundle SHA-256 " + hashText(script));

  const end = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<never>();
  const cancel = new AbortController();
  const signal = AbortSignal.any([cancel.signal, t.signal]);
  const server = createServer((req, res) => {
    relay(req, res).catch(error => { failed.reject(error); res.destroy(); });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { end.resolve(); server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const local = "http://127.0.0.1:" + address.port;
  const bindings = {
    LOCAL: local, COMMUNITY_PUBLISHER_PRIVATE_KEY: app.env.COMMUNITY_PUBLISHER_PRIVATE_KEY,
    OWNER_GRANT_JSON: JSON.stringify(host.grant), OWNER_AUTHORIZATION_JSON: JSON.stringify(host.ownerAuthorization),
    RECOGNITION_PROFILE_JSON: JSON.stringify(service.profile), MANAGED_PROFILE_HASH: hashText("managed fixture profile"),
  };
  for (const [name, value] of Object.entries(bindings)) assert.ok(typeof value === "string" && value.length, name);
  const runtime = new Miniflare({
    cf: false, modules: true, script, compatibilityDate: "2026-08-06",
    compatibilityFlags: ["nodejs_compat", "service_binding_extra_handlers"],
    outboundService: { network: { allow: ["127.0.0.1/32"] } },
    d1Databases: ["DB"], r2Buckets: ["MEDIA"],
    bindings,
  });
  const community = await communityRuntime({ runtime });
  t.after(() => community.dispose());
  const { db, media } = community;
  const installed = await runtime.getBindings<typeof bindings>();
  for (const name of Object.keys(bindings) as (keyof typeof bindings)[])
    assert.ok(installed[name] === bindings[name], name);
  const windows = await readFile("apps/community-wizard/infra/migrations/0012_owner_budget_windows.sql", "utf8");
  await runRetainedBatch(db, windows.replace(/--[^\n]*/g, "").split(";").map(s => s.trim()).filter(Boolean).map(s => db.prepare(s)));
  await runRetainedBatch(db, catalogPhaseTransitionStatements(db, await readFile("packages/community/catalog-phase-rebuild.sql", "utf8")));
  await applyCatalogObligations(db);
  await db.prepare("INSERT INTO community_accounts VALUES(?,?,?)")
    .bind(host.session.account_id, host.session.author_id, Date.now()).run();
  const f = await prepareSong({ ...host, community });
  const worker = await workerMailbox(t, service, f, 2_000);
  service.communityOverrides.set(config.communityId, worker.client);

  const offline = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected direct request"); });
  const denied = fault === "single 403" || fault === "batch 403";
  const isolate = fault === "poll" || fault === "answer";
  const parked = new Set<ServerResponse>();
  let broken: ServerResponse | undefined;
  let polls = 0, cuts = 0, beforeCut = 0, refusals = 0, firstChallenge = 0, rpc = 0, traffic = 0;
  const claims: CanonicalWireRequest[] = [], answers: string[] = [];
  const generations: number[] = [];
  let lost: string | undefined, repolled = false, renewed = false;
  function alone() {
    assert.equal(parked.size, 2, "sibling poll escaped");
    assert.ok(performance.now() - firstChallenge < 9_000, "too close to sibling poll expiry");
  }

  // Drop actual HTTP connections. Keep the signed SQLite mailbox on the other side.
  async function relay(req: IncomingMessage, res: ServerResponse) {
    const path = req.url!;
    if (path === "/stop") { await end.promise; res.end(); return; }
    if (path === "/cut") {
      assert.ok(denied && broken);
      cuts++;
      broken.destroy();
      broken = undefined;
      res.writeHead(204).end();
      return;
    }
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk);
    const bytes = Buffer.concat(body);
    if (path.startsWith("/rpc/")) {
      rpc++;
      const call = JSON.parse(bytes.toString());
      if (fault === "batch 403") {
        assert.ok(Array.isArray(call));
        assert.deepEqual(call.map(c => c.method).sort(), ["eth_call", "eth_chainId"]);
      } else assert.equal(call.method, "eth_call");
      if (fault === "opening" && path === "/rpc/1") { cuts++; req.socket.destroy(); return; }
      res.setHeader("content-type", "application/json");
      if (denied) {
        assert.equal(rpc, 1, "retry after RPC refusal");
        broken = res;
        res.writeHead(403, { "content-length": "512" });
        res.write('{"error":');
        return;
      }
      const digest = hashJson(await host.current());
      if (cuts) renewed = true;
      res.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: digest }));
      return;
    }
    traffic++;
    assert.ok(!denied && path.startsWith("/v1/collector/" + config.communityId + "/"));
    const verified = Number(req.headers["x-fixture-verified"]);
    assert.ok(verified > 0, "collector traffic before successful authority read");
    const route = "/" + path.split("/").slice(4).join("/");
    if (route === "/challenge/collect") firstChallenge ||= performance.now();
    if (cuts && !repolled) {
      if (isolate) alone();
      assert.ok(renewed && verified > beforeCut, "send before fresh authority");
      assert.ok(route === "/challenge/collect" || route === "/collect");
      if (route === "/collect") repolled = true;
    }
    const headers: Record<string, string> = {};
    for (const name of [proofHeader, receiptHeader, "content-type", "x-answer-status", "prefer"]) {
      const value = req.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    if (route === "/collect") {
      assert.ok(headers[proofHeader]);
      polls++;
      if (fault === "refusal") delete headers[proofHeader];
      if (isolate && polls <= 2) {
        // Leave both siblings on their initial polls through the cut and redelivery.
        parked.add(res);
        res.once("close", () => parked.delete(res));
        return;
      }
      if (fault === "poll" && polls === 3) {
        delete headers.prefer;
        assert.equal((await worker.raw(route, headers, undefined, signal)).status, 204);
        beforeCut = verified;
        cuts++;
        req.socket.destroy();
        return;
      }
      ready.resolve();
    }
    if (route.startsWith("/answer/") || route.startsWith("/upload/")) {
      const id = route.split("/")[2]!;
      answers.push(id);
      if (id === lost && !cuts) {
        // The entire answer crossed the socket, but never reached the mailbox.
        alone();
        assert.equal(headers["x-answer-status"], "200");
        assert.ok(bytes.length && headers[receiptHeader] && headers[proofHeader]);
        const wire = claims.find(c => hashJson(c) === id);
        assert.ok(wire && JSON.parse(bytes.toString()).authorized === true);
        await verifyCanonicalResponse(JSON.parse(headers[receiptHeader]), wire, config, bytes);
        beforeCut = verified;
        cuts++;
        req.socket.destroy();
        return;
      }
    }
    const canceled = new AbortController();
    res.once("close", () => { if (!res.writableEnded) canceled.abort(); });
    const aborted = AbortSignal.any([signal, canceled.signal]);
    // A client can abandon the relay after headers arrive but before the body drains.
    function abandoned(error: unknown, phase: "headers" | "body") {
      if (!canceled.signal.aborted || aborted.reason !== canceled.signal.reason || error !== canceled.signal.reason) throw error;
      t.diagnostic("Relay client disconnected during response " + phase);
    }
    const response = await worker.raw(route, headers, bytes.length ? new Uint8Array(bytes) : undefined, aborted)
      .catch(error => abandoned(error, "headers"));
    if (!response) return;
    const payload = await response.arrayBuffer().catch(error => abandoned(error, "body"));
    if (!payload) return;
    const data = Buffer.from(payload);
    if (response.status === 403) refusals++;
    if (route === "/collect" && response.status === 200) {
      const { wire, generation } = JSON.parse(data.toString());
      claims.push(wire);
      if (hashJson(wire) === lost) {
        alone();
        generations.push(generation);
      }
    }
    res.writeHead(response.status, { "content-type": response.headers.get("content-type") ?? "application/json", connection: "close" });
    res.end(data);
  }

  const result = runtime.dispatchFetch("https://site.invalid/", { method: "POST", signal, body: JSON.stringify({
    config, selection: worker.selection, batch: fault === "batch 403", deployment: { ...app.ports.deployment, rpcUrl: local + "/rpc" },
  }) }).then(async r => {
    assert.equal(r.status, 200);
    return await r.json() as { stopped?: boolean; code?: string; status?: number; retained?: boolean;
      attempts: number; verified: number; reservations: number; stale: number; sends: number;
      laterSends?: number; laterReads?: number; refusals: number[] };
  });
  const done = Promise.race([result, failed.promise]);
  const deadline = setTimeout(() => failed.reject(Error("collector did not finish, polls=" + polls)), 30_000);
  const opening = setTimeout(() => failed.reject(Error("no usable poll in 8 seconds, polls=" + polls)), 8_000);
  const watch = <T>(task: Promise<T>) => Promise.race([task, done.then(out => assert.fail("early exit " + JSON.stringify(out)))]);
  try {
    if (denied || fault === "refusal") {
      const out = await done;
      t.diagnostic(JSON.stringify({ ...out, polls, mailboxRefusals: refusals, rpc, cuts }));
      assert.deepEqual([out.status, out.stopped, out.retained, out.attempts, out.laterReads, out.laterSends],
        [403, false, true, 1, 0, 0]);
      assert.deepEqual([rpc, out.reservations, matches, answers.length], [1, 0, 0, 0]);
      assert.deepEqual(await Promise.race([rows(db, "spending_reservations"), failed.promise]), []);
      assert.equal(offline.mock.callCount(), 0);
      if (denied) {
        assert.deepEqual(out.refusals, fault === "batch 403" ? [403, 403] : [403]);
        assert.deepEqual([cuts, out.verified, out.sends, traffic, polls], [1, 0, 0, 0, 0]);
      } else {
        assert.equal(out.code, "collector_unavailable");
        assert.ok(refusals > 0 && polls <= 3 && out.sends <= 6);
      }
      return;
    }
    await watch(ready.promise);
    clearTimeout(opening);
    const { intent, jobId } = f;
    assert.deepEqual((await watch(worker.client.read(jobId))).intent, intent);
    if (fault === "poll") alone();
    if (fault === "answer") {
      const posting = { ...host.ports.posting, db };
      const ports = { ...host.ports, db, media, posting,
        catalog: { ...host.ports.catalog!, db, media, posting, currentAccount: accountFence(db) } };
      const step = () => Effect.runPromise(publicationStep(db, jobId, firstSongDriver(ports)));
      service.flags.loseReserveAck = true;
      assert.equal(await watch(step()), "uncertain");
      assert.equal(service.responses[0]!.status, 202);
      const id = reservationId(intent), operation = originalOperationId(id);
      const wire = await signCanonicalRequest(f.inputs.signer, config, "authorize", { source: intent, operationId: operation });
      lost = hashJson(wire);
      assert.equal((await watch(worker.ask(wire, 5_000))).status, 504);
      assert.deepEqual(generations.slice(0, 2), [1, 2], "missing lease redelivery");
      assert.deepEqual(answers.filter(id => id === lost), [lost]);
      assert.equal(matches, 0);
      assert.deepEqual(await watch(rows(service.db, "shared_recognition_original_calls")), []);
      assert.deepEqual((await watch(rows(db, "spending_reservations"))).map(r => [r.reservation_id, r.status]), [[operation, "reserved"]]);
      await watch(service.runShared(id));
      for (let i = 0; i < 16 && service.wakes.length; i++) await watch(service.deliverShared());
      const fresh = claims.find(c => c.payload.action === "authorize" && c.payload.nonce !== wire.payload.nonce);
      assert.ok(fresh && answers.includes(hashJson(fresh)));
      assert.deepEqual(fresh.body, wire.body);
      await watch(resumeUncertainJob(db, jobId, host.session.account_id));
      assert.equal(await watch(step()), "failed");
      assert.equal(service.responses.at(-1)!.path, "/v1/reservations/status");
      assert.equal(JSON.parse(service.responses.at(-1)!.body).receipt.payload.state, "recognition_music_match");
      assert.equal(matches, 1);
      assert.deepEqual((await watch(rows(db, "spending_budgets"))).filter(r => r.asset === "recognition_requests")
        .map(r => [r.reserved, r.spent]), [["0", "1"]]);
      assert.deepEqual((await watch(rows(service.db, "shared_recognition_original_calls"))).map(r => [r.operation_id, r.state]),
        [[operation, "received"]]);
      assert.deepEqual((await watch(rows(db, "spending_reservations"))).filter(r => r.asset === "recognition_requests")
        .map(r => [r.reservation_id, r.request_hash, r.status, r.actual]), [[operation, hashJson(intent), "settled", "1"]]);
    }
    end.resolve();
    const out = await done;
    assert.equal(out.stopped, true, JSON.stringify(out));
    assert.equal(out.stale, 0, "work began without fresh authority after claim");
    assert.equal(out.reservations, fault === "answer" ? 2 : 0);
    if (fault === "opening") assert.equal(out.attempts - out.verified, 1);
    assert.ok(repolled && (fault === "opening" ? cuts > 0 : cuts === 1));
    assert.equal(new Set(answers).size, answers.length);
    assert.equal(host.posts.broadcasts(), 0);
    assert.equal(offline.mock.callCount(), 0);
    t.diagnostic(JSON.stringify({ ...out, cuts, polls, generations, claims: claims.length, answers: answers.length, matches }));
  } finally {
    clearTimeout(opening);
    clearTimeout(deadline);
    end.resolve();
    await Promise.race([result.catch(() => {}), delay(2_000, undefined, { ref: false })]);
    cancel.abort();
    server.closeAllConnections();
  }
}

for (const fault of faults)
  test("workerd recognition collector on one serving lease: " + fault, { timeout: 60_000 }, t => exercise(t, fault));
