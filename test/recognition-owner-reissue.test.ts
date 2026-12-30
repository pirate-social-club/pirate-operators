import assert from "node:assert/strict";
import test from "node:test";
import { Effect } from "effect";
import { hashJson, hashText } from "../packages/community/common.ts";
import { publicationStep } from "../packages/community/publication.ts";
import { resumeUncertainJob } from "../packages/community/publication-store.ts";
import { verifyCanonicalResponse, type CanonicalWireRequest } from "../packages/recognition/canonical-protocol.ts";
import { collectorUrl, receiptHeader } from "../packages/recognition/collector-channel.ts";
import { originalOperationId, reservationId } from "../packages/recognition/intent.ts";
import { firstSongDriver } from "../services/first-song-driver.ts";
import { ownerSongRuntime } from "../services/first-song-runtime.ts";
import { linuxRecognitionCollector } from "../services/linux-recognition-collector.ts";
import { workerMailbox } from "./fixtures/recognition-mailbox-requests.ts";
import { song } from "./fixtures/recognition-songs.ts";
import { rows } from "./recognition-reservation-helpers.ts";

test("a new owner answers the same open authorization after shutdown and settles one lookup",
  { timeout: 90_000 }, async t => {
    let matches = 0;
    const f = await song(t, { named: true, wrapProvider: () => ({
      async request(request) {
        assert.equal(new URL(request.url).pathname, "/v1/identify");
        matches++;
        return Response.json({ status: { code: 0 }, metadata: { music: [{ acrid: "fixture-match" }] } });
      },
    }) });
    const { host, service, jobId, intent } = f;
    const app = service.apps[0]!, db = host.community.db;
    const id = reservationId(intent), operation = originalOperationId(id), digest = hashJson(intent);
    const step = () => Effect.runPromise(publicationStep(db, jobId, firstSongDriver(host.ports)));
    const worker = await workerMailbox(t, service, f, 2_000);
    service.communityOverrides.set(intent.communityId, worker.client);

    type Claim = { wire: CanonicalWireRequest; generation: number };
    const claims: Claim[] = [], attempts: number[] = [], accepted: number[] = [];
    const calls: [number, string, string][] = [];
    async function start(lifetime: 1 | 2) {
      const owner = linuxRecognitionCollector(), lease = new AbortController();
      const site = worker.site(f);
      const pending = new Set<Promise<Response>>();
      let reads = 0, atClaim = -1, atReservation = -1, accountChecked = false;
      let question: string | undefined;
      const catalog = ownerSongRuntime({
        ...app.env, MANAGED_PROFILE_HASH: hashText("managed fixture profile"),
        OWNER_AUTHORIZATION_JSON: JSON.stringify(host.ownerAuthorization),
        RECOGNITION_PROFILE_JSON: JSON.stringify(service.profile),
        async CATALOG_ACCOUNT_FENCE(...args) {
          await host.canonicalPorts.currentAccount(...args);
          if (atClaim >= 0 && reads > atClaim) accountChecked = true;
        },
      }, await host.current(), async check => {
        check?.();
        const config = await host.current();
        check?.();
        reads++;
        return config;
      }, undefined, app.ports.deployment).catalog!;

      async function relay(request: Request) {
        assert.ok(reads > 0, "collector sent before its opening configuration read");
        const [, , , , route, key, version] = new URL(request.url).pathname.split("/");
        if (route === "answer" && key === question) {
          assert.equal(request.headers.get("x-answer-status"), "200");
          assert.ok(atReservation >= 0 && reads > atReservation, "answer lacked a closing read");
          attempts.push(Number(version));
          if (lifetime === 1) {
            // Verify the outgoing answer locally, then drop it before forwarding any bytes.
            const bytes = new Uint8Array(await request.arrayBuffer());
            await verifyCanonicalResponse(JSON.parse(request.headers.get(receiptHeader)!), claims[0]!.wire,
              host.configuration, bytes);
            assert.equal(JSON.parse(new TextDecoder().decode(bytes)).authorized, true);
            lease.abort();
            throw lease.signal.reason;
          }
          const result = await site.send(request);
          assert.equal(result.status, 204);
          accepted.push(Number(version));
          return result;
        }
        const result = await site.send(request);
        if (route === "collect" && result.status === 200) {
          const { wire, generation } = await result.clone().json() as Claim;
          if (wire.payload.action === "authorize") {
            claims.push({ wire, generation });
            question = hashJson(wire);
            atClaim = reads;
            accountChecked = false;
          }
        }
        return result;
      }

      // A sibling long poll can take the next generation even if shutdown
      // loses its response. Queue the first owner's polls before dispatch.
      let turn = Promise.resolve();
      async function firstOwnerPoll(request: Request) {
        const previous = turn;
        const next = Promise.withResolvers<void>();
        turn = next.promise;
        await previous;
        try {
          request.signal.throwIfAborted();
          return await relay(request);
        } finally {
          // Once authorization arrives, release queued polls only on abort.
          if (!question || lease.signal.aborted) next.resolve();
          else lease.signal.addEventListener("abort", () => next.resolve(), { once: true });
        }
      }

      const done = owner.start(lease.signal, {
        selection: site.selection,
        ports: { ...catalog, async authorizeRecognition(...args) {
          assert.ok(accountChecked, "reservation lacked fresh configuration and account checks");
          calls.push([lifetime, args[0], args[1]]);
          const window = await catalog.authorizeRecognition(...args);
          atReservation = reads;
          return window;
        } },
        async send(request) {
          const task = lifetime === 1 && request.url === collectorUrl(site.selection, "/collect")
            ? firstOwnerPoll(request) : relay(request);
          pending.add(task);
          try { return await task; } finally { pending.delete(task); }
        },
      });
      return {
        done,
        watch<T>(task: Promise<T>) {
          return Promise.race([task, done.then(() => assert.fail("collector exited early"))]);
        },
        async stop() {
          lease.abort();
          await owner.stop();
          await Promise.allSettled(pending);
          await done;
        },
      };
    }

    async function spending(state: "reserved" | "settled") {
      const settled = state === "settled";
      const reservations = (await rows(db, "spending_reservations")).filter(r => r.asset === "recognition_requests");
      assert.deepEqual(reservations.map(r => [r.reservation_id, r.request_hash, r.amount, r.status, r.actual]),
        [[operation, digest, "1", state, settled ? "1" : null]]);
      const budgets = (await rows(db, "spending_budgets")).filter(r => r.asset === "recognition_requests");
      assert.deepEqual(budgets.map(r => [r.reserved, r.spent]), [settled ? ["0", "1"] : ["1", "0"]]);
    }

    let site = await start(1);
    try {
      assert.equal(await site.watch(step()), "uncertain");
      assert.equal(service.responses[0]!.status, 202);
      const waiting = service.runShared(id);
      await Promise.race([site.done, waiting.then(() => assert.fail("queue returned before shutdown"))]);
      await site.stop();
      assert.deepEqual(attempts, [1]);
      assert.deepEqual(calls, [[1, operation, digest]]);
      const first = claims[0]!;
      assert.equal(first.wire.body.operationId, operation);
      const open = await worker.progress(first);
      assert.deepEqual([open.active, open.reading, open.sent], [1, true, 0]);
      await spending("reserved");
      assert.equal(matches, 0);
      assert.deepEqual(await rows(service.db, "shared_recognition_original_calls"), []);

      // Keep the same queue delivery, canonical client, mailbox and installation.
      site = await start(2);
      await site.watch(waiting);
      assert.deepEqual(claims.map(c => c.generation), [1, 2]);
      assert.deepEqual(claims[1]!.wire, first.wire);
      assert.equal(matches, 1);
      const closed = await worker.progress(first);
      assert.ok(!closed.active && !closed.reading && closed.sent > 0);
      await spending("reserved");
      for (let i = 0; i < 16 && service.wakes.length; i++) await site.watch(service.deliverShared());
      await resumeUncertainJob(db, jobId, host.session.account_id);
      assert.equal(await site.watch(step()), "failed");
      const status = service.responses.at(-1)!;
      assert.equal(status.path, "/v1/reservations/status");
      assert.equal(JSON.parse(status.body).receipt.payload.state, "recognition_music_match");

      assert.equal(claims.length, 2);
      assert.deepEqual(attempts, [1, 2]);
      assert.deepEqual(accepted, [2]);
      assert.deepEqual(calls, [[1, operation, digest], [2, operation, digest]]);
      assert.equal(matches, 1);
      const reservations = await rows(service.db, "shared_recognition_reservations");
      assert.deepEqual(reservations.map(r => [r.reservation_id, r.job_id, r.intent_sha256]), [[id, jobId, digest]]);
      const originals = await rows(service.db, "shared_recognition_original_calls");
      assert.deepEqual(originals.map(r => [r.operation_id, r.reservation_id, r.state]), [[operation, id, "received"]]);
      const charges = await rows(service.db, "shared_recognition_quota_charges");
      // Each original uses both the service quota and the community quota.
      assert.deepEqual(charges.map(r => r.operation_id), [operation, operation]);
      await spending("settled");
      assert.equal(host.posts.broadcasts(), 0);
      assert.equal(f.offline.mock.callCount(), 0);
      t.diagnostic(JSON.stringify({ attempts, accepted, authorizations: calls.length, matches,
        operations: originals.length, reservations: reservations.length, settled: 1 }));
    } finally { await site.stop(); }
  });
