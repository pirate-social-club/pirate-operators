import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { Miniflare, Response as LocalResponse } from "miniflare";
import type { EIP1193Parameters, PublicRpcSchema } from "viem";
import { bytesToHex, ContractFunctionExecutionError, HttpRequestError, LimitExceededRpcError, RpcRequestError, TimeoutError, zeroAddress } from "viem";
import { BATCH_ANSWER_BYTES, batchedReadClient } from "../packages/community/chain-batch-limits.ts";
import { canonical, CommunityError, hashJson, hashText, publicId } from "../packages/community/common.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import { readWeb2Community } from "../packages/community/web2-directory-reader.ts";
import { canonicalCommunityClient } from "../packages/recognition/canonical-transport.ts";
import { collectorPost, proofHeader, recognitionMailboxTransport, type CollectorSelection } from "../packages/recognition/collector-channel.ts";
import { collectorClient, collectorRpcFetch, type CollectorCheck } from "../services/collector-operations.ts";
import { communityIpfsTransport } from "../services/community-deployment-profile.ts";
import { ownerSongRuntime, publicPostsProfile } from "../services/first-song-runtime.ts";
import { linuxRecognitionConfirmation, linuxSiteConfirmation } from "../services/linux-recognition-confirmation.ts";
import { configuredPublishingAdmission } from "../services/managed-publishing-admission.ts";
import { applyCatalogObligations, communityRuntime } from "./community-runtime.ts";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";
import { web2DirectoryFixture } from "./fixtures/web2-directory.ts";
import { web2Controller, web2Publisher } from "./fixtures/web2-first-song-chain.ts";
import { reservationSigner } from "./recognition-reservation-fixture.ts";

type RpcCall = { id: number; method: string };

test("guarded Directory reads keep pairing, throttling and batch fallback", async () => {
  const url = "https://registry.invalid";
  const limit = { jsonrpc: "2.0", id: null, error: { code: -32005, message: "rate limited" } };
  for (const mode of ["success", "temporary", "throttled", "limited form", "fallback", "malformed"]) {
    const batches: boolean[] = [];
    const rpc = batchedReadClient(undefined, url, collectorRpcFetch(() => {}, async (_, init) => {
      const call = JSON.parse(String(init?.body)) as RpcCall | RpcCall[];
      batches.push(Array.isArray(call));
      if (batches.length === 1) {
        if (mode === "temporary") return new Response(null, { status: 503 });
        if (mode === "throttled") return Response.json(limit);
        if (mode === "limited form") return Response.json(limit, { status: 400 });
        if (mode === "fallback") return Response.json({ ...limit, error: { code: -32600, message: "batch disabled" } });
        if (mode === "malformed") return Response.json([]);
      }
      const answer = ({ id, method }: RpcCall) => ({ jsonrpc: "2.0", id, result: method === "eth_chainId" ? "0x18c7" : "0x7" });
      return Response.json(Array.isArray(call) ? call.map(answer).reverse() : answer(call));
    }));
    const reads = [rpc.getChainId(), rpc.getBlockNumber({ cacheTime: 0 })] as const;
    if (mode === "limited form" || mode === "malformed") {
      const results = await Promise.allSettled(reads);
      assert.deepEqual(results.map(r => r.status), ["rejected", "rejected"]);
      if (mode === "limited form") for (const read of reads)
        await assert.rejects(read, (error: unknown) =>
          error instanceof LimitExceededRpcError && error.code === -32005 &&
          error.cause instanceof RpcRequestError && error.cause.status === 400);
      assert.deepEqual(batches, [true]);
    } else {
      assert.deepEqual(await Promise.all(reads), [6343, 7n]);
      assert.deepEqual(batches, mode === "success" ? [true] : mode === "fallback" ? [true, false, false] : [true, true]);
    }
  }
});

function guardedRpc(check: CollectorCheck, send: typeof fetch) {
  // The installed Directory wraps the check and forwards its signal.
  const guard = Object.assign(() => check(), { signal: check.signal });
  return collectorClient(batchedReadClient(undefined, "https://registry.invalid", collectorRpcFetch(guard, send)), guard);
}

test("guarded cold Directory reads split only on explicit log limits", async () => {
  for (const error of [
    { code: -32602, message: "block range is too wide" },
    { code: -32005, message: "query returned more than 10000 results" },
  ]) {
    const f = await web2DirectoryFixture();
    f.state.safe = 20_050n;
    const ranges: bigint[][] = [];
    const client = guardedRpc(() => {}, async (_, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === "eth_getLogs") {
        const { fromBlock, toBlock } = body.params[0];
        ranges.push([BigInt(fromBlock), BigInt(toBlock)]);
        if (BigInt(toBlock) - BigInt(fromBlock) >= 10_000n)
          return Response.json({ jsonrpc: "2.0", id: body.id, error }, { status: 400 });
      }
      const answer = async (call: RpcCall & EIP1193Parameters<PublicRpcSchema>) =>
        ({ id: call.id, jsonrpc: "2.0", result: await f.client.request(call) });
      return Response.json(Array.isArray(body) ? await Promise.all(body.map(answer)) : await answer(body));
    });
    const read = await readWeb2Community(client, f.profile, f.policy, f.transport);
    assert.deepEqual(read.config, f.config);
    assert.deepEqual(ranges, [[50n, 20050n], [50n, 10049n], [10050n, 20049n], [20050n, 20050n]]);
  }
});

test("a broken error body retains HTTP evidence without splitting an ambiguous batch", { timeout: 10_000 }, async () => {
  for (const batch of [false, true]) {
    let requests = 0;
    const client = guardedRpc(() => {}, async () => {
      requests++;
      return new Response(new ReadableStream({
        pull(c) { c.error(new TypeError("fetch failed")); },
      }), { status: 400, headers: { "content-type": "application/json" } });
    });
    const reads: Promise<unknown>[] = [client.getChainId()];
    if (batch) reads.push(client.getBlock({ blockTag: "safe" }));
    await Promise.all(reads.map(read =>
      assert.rejects(read, (e: unknown) => e instanceof HttpRequestError && e.status === 400)));
    assert.equal(requests, 1);
  }
});

test("an oversized Directory error stops at the byte cap without waiting for cancel", { timeout: 5_000 }, async () => {
  let cancelled = false, pulls = 0;
  const chunk = new Uint8Array(BATCH_ANSWER_BYTES / 2);
  const client = guardedRpc(() => {}, async () => new Response(new ReadableStream<Uint8Array>({
    pull(c) { if (++pulls <= 3) c.enqueue(chunk); else c.close(); },
    cancel() { cancelled = true; return new Promise<void>(() => {}); },
  }, { highWaterMark: 0 }), { status: 400 }));
  await assert.rejects(client.getChainId(), (e: unknown) => e instanceof HttpRequestError && e.status === 400);
  assert.deepEqual([pulls, cancelled], [3, true]);
});

test("one serving lease waits for the installed successor and answers through its mailbox",
  { timeout: 120_000 }, async t => {
    const f = await managedServicesFixture({ typedOwnerAuthorization: true });
    t.after(f.close);
    const { chain, registration: { scope, grant } } = f;
    const { publishing, recognition, trust } = f.packageInputs();
    const { provisionSigner: sign, record } = await f.linuxInputs();
    const target = await chain.deployLearningResultsV5();
    const privatePracticeTargets = { [scope.communityId]: target };
    await f.setPrivatePracticeTargets(privatePracticeTargets);
    assert.equal((await f.prepare()).status, 200);
    assert.equal((await f.attach()).status, 200);
    const gate = configuredPublishingAdmission({
      DB: f.db, SERVICE_CONFIGURATION_TRUST_JSON: canonical(trust),
      MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical({ ...publishing, privatePracticeTargets }),
    });
    const admitted = async () => (await gate.attached(scope.communityId)).configuration;
    const first = await admitted();
    const authorization = { schema: "pirate.owner-publishing-authorization/2" as const, communityId: scope.communityId,
      ownerWallet: grant.ownerWallet, policy: grant.policy, validFrom: grant.validFrom, expiresAt: grant.expiresAt };
    const signature = await web2Controller.signTypedData(ownerAuthorizationTypedData(authorization, first));
    const attachment = { schema: "pirate.web2-publishing-attachment/1", selection: f.selection,
      authorization: { authorization, signature }, custodyBindingDigest: f.registration.custody.custodyBindingDigest };
    const digest = hashJson(attachment);
    const held = await chain.holdSafe();
    const second = await chain.publishPrivatePracticeRevision(target);
    assert.deepEqual(await admitted(), first);
    assert.equal(first.configurationRevision, 1);
    assert.equal(second.configurationRevision, 2);
    const profile = recognition.body.profile;
    const original = sign<CollectorSelection>({
      schema: "pirate.recognition-collector/1", communityId: scope.communityId, installationId: scope.installationId,
      publisher: scope.publisher, siteOrigin: scope.origin, serviceOrigin: profile.origin, signer: profile.signer,
      configurationSha256: hashJson(first),
    });
    const practice = sign({ ...original.body, configurationSha256: hashJson(second) });
    const selection = { selected: true, registration: record.body.registration, trust,
      expectedLearningRecords: target, collector: { original, practice } };

    // Bridge the existing mailbox fixture to the attached registration. Only
    // the successor is installed here. Empty long polls should never call CURRENT.
    let peerReads = 0;
    const built = await build({ entryPoints: ["test/fixtures/recognition-mailbox-worker.ts"],
      bundle: true, write: false, format: "esm", platform: "browser", target: "es2024",
      external: ["cloudflare:workers", "node:*"] });
    const runtime = new Miniflare({
      modules: true, script: built.outputFiles[0].text, compatibilityDate: "2026-08-06",
      compatibilityFlags: ["nodejs_compat"], d1Databases: ["DB"], r2Buckets: ["MEDIA"],
      durableObjects: { RECOGNITION_MAILBOX: { className: "Mailbox", useSQLite: true } },
      bindings: { SITES: canonical([practice]), SERVICE_CONFIGURATION_TRUST_JSON: canonical(trust) },
      serviceBindings: { CURRENT: async () => { peerReads++; return LocalResponse.json(await admitted()); } },
    });
    const site = await communityRuntime({ runtime });
    t.after(site.dispose);
    await applyCatalogObligations(site.db);
    async function send(request: Request) {
      const response = await runtime.dispatchFetch(request.url, {
        method: "POST", headers: Object.fromEntries(request.headers), signal: request.signal,
        body: request.body ? await request.arrayBuffer() : undefined,
      });
      return new Response(response.status === 204 ? null : await response.arrayBuffer(), {
        status: response.status, headers: Object.fromEntries(response.headers),
      });
    }

    // Model the site's settled port using independent Directory reads. The
    // included result can explain a wait but cannot authorize a single poll.
    let reads = 0;
    const signals: AbortSignal[] = [];
    async function settled(check?: CollectorCheck) {
      check?.();
      if (check?.signal) signals.push(check.signal);
      const current = await admitted();
      reads++;
      if (current.configurationRevision === 1) {
        const latest = await readWeb2Community(chain.client, chain.profile, {
          now: () => BigInt(Math.floor(Date.now() / 1000)),
          maxSafeBlockAgeSeconds: BigInt(chain.deployment.freshness.maxSafeBlockAgeSeconds),
        }, communityIpfsTransport(chain.deployment), undefined, undefined, "latest");
        assert.equal(latest.eligibility.status, "available");
        assert.deepEqual(latest.config, second);
        assert.ok(latest.configurationEvidence.log.blockNumber > held);
        throw new CommunityError("community_registration_confirming", 503);
      }
      // A different reader still sees the old safe height at group startup.
      if (reads === 2) await chain.holdSafe(held);
      return current;
    }
    const { catalog } = ownerSongRuntime({
      DB: site.db, MEDIA: site.media, COMMUNITY_PUBLISHER_PRIVATE_KEY: bytesToHex(f.publisherKey),
      OWNER_GRANT_JSON: canonical(grant), OWNER_AUTHORIZATION_JSON: canonical(attachment.authorization),
      WEB2_PUBLISHING_ATTACHMENT_JSON: canonical({ ...attachment, digest }), WEB2_PUBLISHING_ATTACHMENT_SHA256: digest,
      WEB2_PUBLISHING_SELECTION_SHA256: f.selection.selectionDigest, OWNER_GRANT_ADMISSION_REFERENCE: f.selection.admissionReference,
      MANAGED_PROFILE_HASH: hashText("managed fixture profile"), RECOGNITION_PROFILE_JSON: canonical(profile),
      async CATALOG_ACCOUNT_FENCE() { throw Error("empty catalog has no accounts"); },
    }, second, settled, undefined, chain.deployment);
    assert.ok(catalog);
    const input = { selection, configurationSha256: hashJson(second), ports: catalog, send, delayMs: 5, maxWaits: 2 };
    // A valid revision one without positive confirmation evidence is terminal.
    await assert.rejects(linuxRecognitionConfirmation({ ...input, ports: { ...catalog, currentConfiguration: admitted } })
      .start(new AbortController().signal), { code: "collector_selection_stale", status: 409 });
    const url = "https://registry.invalid";
    const lost = new Error("Network connection lost.");
    const timeout = new TimeoutError({ url, body: {} });

    // Let viem and the real batch queue see the response, including the
    // fallback singles. A body failure must never replace the HTTP denial.
    for (const mode of ["single", "batch", "refresh", "fallback"] as const) {
      for (const failure of [lost, new TypeError("fetch failed")]) {
        const denied = new AbortController(), batches: boolean[] = [];
        let openings = 0, challenges = 0, pulls = 0, cancelled = 0;
        const refused = linuxRecognitionConfirmation({ ...input,
          ports: { ...catalog, async currentConfiguration(check) {
            // Also exercise a refusal on the supervisor's fresh read.
            if (++openings === 1 && mode === "refresh") return second;
            assert.equal(openings, mode === "refresh" ? 2 : 1);
            assert.ok(check);
            const rpc = batchedReadClient(undefined, url, collectorRpcFetch(check, async (_, init) => {
              const batch = Array.isArray(JSON.parse(String(init?.body)));
              batches.push(batch);
              if (batch && mode === "fallback") return new Response("batch refused", { status: 413 });
              return new Response(new ReadableStream<Uint8Array>({
                pull(controller) { pulls++; controller.error(failure); },
                cancel() { cancelled++; throw failure; },
              }, { highWaterMark: 0 }), { status: 403, headers: { "content-type": "application/json" } });
            }));
            const calls: Promise<unknown>[] = [rpc.getChainId()];
            if (mode !== "single") calls.push(rpc.getBlockNumber({ cacheTime: 0 }));
            const results = await Promise.allSettled(calls);
            for (const result of results) {
              assert.ok(result.status === "rejected");
              assert.ok(result.reason instanceof HttpRequestError);
              assert.equal(result.reason.status, 403);
            }
            await Promise.all(calls);
            return second;
          } },
          async send() { challenges++; return new Response(null, { status: 403 }); },
          onConfirming: () => assert.fail("RPC refusal used confirmation budget"),
        });
        const terminal = refused.start(denied.signal);
        await assert.rejects(terminal, (e: unknown) => e instanceof HttpRequestError && e.status === 403);
        assert.equal(refused.start(denied.signal), terminal);
        assert.deepEqual(batches, mode === "fallback" ? [true, false, false] : [mode !== "single"]);
        assert.deepEqual([openings, challenges, pulls, cancelled],
          [mode === "refresh" ? 2 : 1, 0, 0, mode === "fallback" ? 2 : 1]);
      }
    }
    const directory = (check: CollectorCheck, send: typeof fetch) =>
      readWeb2Community(guardedRpc(check, send), chain.profile, {
        now: () => BigInt(Math.floor(Date.now() / 1000)),
        maxSafeBlockAgeSeconds: BigInt(chain.deployment.freshness.maxSafeBlockAgeSeconds),
      }, communityIpfsTransport(chain.deployment));

    // The Directory waits for both, then examines chain ID first. Neither
    // that order nor the arrival order may hide a sibling's refusal.
    for (const deniedMethod of ["eth_chainId", "eth_getBlockByNumber"]) {
      for (const firstStatus of [408, 403, "reset"] as const) {
        const lease = new AbortController(), responses: number[] = [];
        let opens = 0, sends = 0, resets = 0;
        const refused = linuxRecognitionConfirmation({ ...input,
          ports: { ...catalog, async currentConfiguration(check) {
            assert.ok(check);
            assert.equal(++opens, 1);
            const read = await directory(check, async (_, init) => {
              const call = JSON.parse(String(init?.body));
              if (Array.isArray(call)) {
                assert.deepEqual(call.map(c => c.method).sort(), ["eth_chainId", "eth_getBlockByNumber"]);
                responses.push(413);
                return new Response("batch refused", { status: 413 });
              }
              const status = call.method === deniedMethod ? 403 : 408;
              if (firstStatus === "reset" && status === 408) {
                resets++;
                throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
              }
              if (status !== firstStatus) await delay(10);
              responses.push(status);
              return new Response(new ReadableStream({ pull(c) { c.error(lost); } }), { status });
            });
            return read.config;
          } },
          async send() { sends++; return new Response(null, { status: 403 }); },
          onConfirming: () => assert.fail("refusal used confirmation budget"),
        });
        const lifetime = refused.start(lease.signal);
        await assert.rejects(lifetime, (e: unknown) => e instanceof HttpRequestError && e.status === 403);
        assert.equal(refused.start(lease.signal), lifetime);
        if (firstStatus === "reset") {
          assert.deepEqual(responses, [413, 403]);
          assert.equal(resets, 3);
        } else assert.deepEqual(responses, [413, firstStatus, firstStatus === 403 ? 408 : 403]);
        assert.deepEqual([opens, sends], [1, 0]);
      }
    }

    // Inject the observed workerd disconnect directly and through viem.
    const disconnected = batchedReadClient(undefined, url, collectorRpcFetch(() => {}, async () => { throw lost; }));
    const wrapped = await disconnected.readContract({
      address: zeroAddress,
      abi: [{ type: "function", name: "configuration", stateMutability: "view", inputs: [], outputs: [] }],
      functionName: "configuration",
    }).then(() => assert.fail("unexpected response"), (error: unknown) => error);
    assert.ok(wrapped instanceof ContractFunctionExecutionError);
    const transport = wrapped.walk(error => error instanceof HttpRequestError);
    assert.ok(transport instanceof HttpRequestError);
    assert.equal(transport.cause, lost);
    const beforeHeaders = [lost, new DOMException("request timed out", "TimeoutError")];
    const faults: Error[] = [timeout, lost];
    const gaps: number[] = [];
    let failedAt = 0, initialChallenges = 0;
    const lease = new AbortController(), idle = Promise.withResolvers<void>();
    let waits = 0, polls = 0, answers = 0, traffic = 0, openingReads = 0;
    const owner = linuxRecognitionConfirmation({
      ...input,
      ports: { ...catalog, async currentConfiguration(check) {
        if (failedAt) {
          gaps.push(performance.now() - failedAt);
          failedAt = 0;
        }
        const cut = beforeHeaders.shift();
        if (cut) {
          assert.ok(check);
          let attempts = 0;
          try {
            return (await directory(check, async () => { attempts++; throw cut; })).config;
          } catch (error) {
            assert.equal(attempts, 3);
            assert.ok(error instanceof HttpRequestError && error.cause === cut);
            assert.equal(error.status, undefined);
            failedAt = performance.now();
            throw error;
          }
        }
        const fault = faults.shift();
        if (fault) {
          assert.equal(traffic, 0);
          failedAt = performance.now();
          throw fault;
        }
        return settled(check);
      } },
      onConfirming(wait) {
        assert.equal(wait, waits + 1);
        if (wait === 1) faults.push(wrapped, new CommunityError("community_authority_unavailable", 503));
        assert.equal(traffic, 0);
        assert.ok(signals.at(-1)?.aborted);
        waits++;
        chain.releaseSafe();
      },
      async send(request) {
        if (!traffic++) {
          assert.equal(waits, 2);
          assert.equal(faults.length, 0);
          openingReads = reads;
        }
        const path = new URL(request.url).pathname;
        if (!polls && path.endsWith("/challenge/collect")) initialChallenges++;
        if (path.includes("/answer/") && request.body) answers++;
        if (path.endsWith("/collect") && !path.includes("/challenge/") && ++polls === 4) idle.resolve();
        return send(request);
      },
    });
    const done = owner.start(lease.signal);
    const watch = <T>(work: Promise<T>) => Promise.race([work, done.then(() => assert.fail("early exit"))]);
    try {
      assert.equal(owner.start(lease.signal), done);
      await watch(idle.promise);
      assert.equal(initialChallenges, 3);
      assert.equal(gaps.length, 6);
      for (const [i, minimum] of [150, 350, 750, 1550, 150, 350].entries()) assert.ok(gaps[i] >= minimum);
      assert.deepEqual([waits, reads, peerReads], [2, openingReads, 0]);
      assert.equal(owner.start(lease.signal), done);
      const client = canonicalCommunityClient({ signer: reservationSigner, currentConfiguration: admitted,
        chain: { client: chain.client, posts: publicPostsProfile(chain.deployment) },
        transport: recognitionMailboxTransport(practice.body, reservationSigner, send) });
      assert.equal(await watch(client.findPublication(publicId(), 1)), null);
      assert.equal(answers, 1);
      assert.equal(f.attachCalls(), 1);
      assert.equal((await f.rows()).length, 1);
    } finally {
      lease.abort();
      await done;
    }
    assert.equal(owner.start(lease.signal), done);

    // Repeat through the local site path. Only the mailbox has the signed
    // slot. A lagging safe read must not cause a poll or duplicate the owner.
    const local = { configurationSha256: hashJson(second), ports: catalog, delayMs: 5, maxWaits: 1 };
    const mixed = { ...local, send, selection: { ...selection, collector: { original, practice: original } } };
    assert.throws(() => linuxRecognitionConfirmation(mixed), /collector_installation_changed/);
    assert.throws(() => linuxSiteConfirmation(mixed), /collector_selection_unexpected/);
    await chain.holdSafe(held);
    const serving = new AbortController(), ready = Promise.withResolvers<void>();
    let localWaits = 0, localTraffic = 0, localAnswers = 0;
    const siteOwner = linuxSiteConfirmation({ ...local,
      onConfirming() {
        assert.equal(localTraffic, 0);
        localWaits++;
        chain.releaseSafe();
      },
      async send(request) {
        localTraffic++;
        assert.equal(request.headers.get("x-pirate-collector-selection"), hashJson(practice.body));
        const path = new URL(request.url).pathname;
        if (path.endsWith("/collect") && !path.includes("/challenge/")) ready.resolve();
        if (path.includes("/answer/") && request.body) localAnswers++;
        return send(request);
      },
    });
    const running = siteOwner.start(serving.signal);
    const watchSite = <T>(work: Promise<T>) => Promise.race([work, running.then(() => assert.fail("site stopped early"))]);
    try {
      assert.equal(siteOwner.start(serving.signal), running);
      await watchSite(ready.promise);
      const prior = reads;
      const client = canonicalCommunityClient({ signer: reservationSigner, currentConfiguration: admitted,
        chain: { client: chain.client, posts: publicPostsProfile(chain.deployment) },
        transport: recognitionMailboxTransport(practice.body, reservationSigner, send) });
      assert.equal(await watchSite(client.findPublication(publicId(), 1)), null);
      assert.ok(reads > prior);
      assert.deepEqual([localWaits, localAnswers, f.attachCalls(), (await f.rows()).length], [1, 1, 1, 1]);
    } finally {
      serving.abort();
      await running;
    }
    // The first read matches, but a second independent view is behind.
    // Never fall back to the other valid slot or retry a terminal refusal.
    const priorTraffic = localTraffic;
    let fresh = 0;
    const staleOwner = linuxSiteConfirmation({ ...local,
      ports: { ...catalog, async currentConfiguration() {
        if (++fresh === 2) await chain.holdSafe(held);
        return admitted();
      } },
      async send() { localTraffic++; return new Response(null, { status: 403 }); },
      onConfirming: () => assert.fail("retried stale configuration"),
    });
    const staleLease = new AbortController(), staleRun = staleOwner.start(staleLease.signal);
    await assert.rejects(staleRun, { code: "collector_installation_changed", status: 403 });
    assert.equal(staleOwner.start(staleLease.signal), staleRun);
    assert.deepEqual([fresh, localTraffic], [2, priorTraffic]);
    chain.releaseSafe();

    // Stop within the first backoff. Even a now healthy read must not run.
    const cancelled = new AbortController(), entered = Promise.withResolvers<void>();
    let attempts = 0, sends = 0;
    const interrupted = linuxRecognitionConfirmation({ ...input,
      ports: { ...catalog, async currentConfiguration(check) {
        if (++attempts > 1) return settled(check);
        entered.resolve();
        throw wrapped;
      } },
      async send() { sends++; return new Response(null, { status: 403 }); },
      onConfirming: () => assert.fail("transport used confirmation budget"),
    });
    const exiting = interrupted.start(cancelled.signal);
    await Promise.race([entered.promise, exiting.then(() => assert.fail("missed opening read"))]);
    await delay(25);
    cancelled.abort();
    await exiting;
    await delay(225);
    assert.equal(interrupted.start(cancelled.signal), exiting);
    assert.deepEqual([attempts, sends], [1, 0]);

    for (const error of [
      new CommunityError("managed_attachment_unavailable", 403),
      new HttpRequestError({ url, status: 403, cause: lost }),
      new HttpRequestError({ url, status: 200, cause: lost }),
      new HttpRequestError({ url, headers: new Headers(), cause: lost }),
      Object.assign(new DOMException("timeout", "TimeoutError"), { status: 403 }),
      new HttpRequestError({ url, cause: Object.assign(new DOMException("timeout", "TimeoutError"), { status: 403 }) }),
      new HttpRequestError({ url, cause: new SyntaxError(lost.message) }),
      new HttpRequestError({ url, cause: new TypeError("invalid response") }),
      new HttpRequestError({ url, cause: Object.assign(new TypeError("fetch failed"), { status: 403 }) }),
      new TypeError("invalid configuration"),
      Object.assign(new TypeError("fetch failed"), { status: 403 }),
      Object.assign(new Error(lost.message), { status: 403 }),
      new Error(lost.message, { cause: new SyntaxError("invalid response") }),
      new Error("Network connection lost. Invalid response"),
      new Error("unknown", { cause: lost }),
    ]) {
      const denied = new AbortController();
      let calls = 0;
      const rejected = linuxRecognitionConfirmation({ ...input,
        ports: { ...catalog, async currentConfiguration() {
          assert.equal(++calls, 1);
          throw error;
        } },
        async send() { sends++; return new Response(null, { status: 403 }); },
        onConfirming: () => assert.fail("retried refusal"),
      });
      const terminal = rejected.start(denied.signal);
      await assert.rejects(terminal, (e: unknown) =>
        error instanceof TypeError ? e instanceof Error && e.cause === error : e === error);
      assert.equal(rejected.start(denied.signal), terminal);
      assert.deepEqual([calls, sends], [1, 0]);
    }

    // Both an old slot and a missing proof get an empty 403. Neither is
    // permission to restart. Even an identical error code from transport
    // must not masquerade as a settled Directory read.
    const stale = await collectorPost(original.body, web2Publisher, send, "/collect", {});
    assert.equal(stale.status, 403);
    assert.equal(await stale.text(), "");
    const refused = linuxRecognitionConfirmation({ ...input, async send(request) {
      request.headers.delete(proofHeader);
      return send(request);
    }, onConfirming: () => assert.fail("retried denial") });
    const other = new AbortController();
    const failure = refused.start(other.signal);
    await assert.rejects(failure, { status: 403, code: "collector_unavailable" });
    assert.equal(refused.start(other.signal), failure);
    const confirming = new CommunityError("community_registration_confirming", 503);
    await assert.rejects(linuxRecognitionConfirmation({ ...input, async send() { throw confirming; },
      onConfirming: () => assert.fail("retried transport") }).start(new AbortController().signal), e => e === confirming);

    await chain.holdSafe(held);
    const stop = new AbortController(), waiting = Promise.withResolvers<void>();
    const pending = linuxRecognitionConfirmation({ ...input, delayMs: 30_000, onConfirming: () => waiting.resolve() });
    const stopped = pending.start(stop.signal);
    await Promise.race([waiting.promise, stopped.then(() => assert.fail("missed wait"))]);
    const before = reads;
    stop.abort();
    await stopped;
    assert.equal(reads, before);
    await assert.rejects(linuxRecognitionConfirmation({ ...input, maxWaits: 1 }).start(new AbortController().signal),
      { code: "collector_confirmation_exhausted" });
    assert.equal(reads, before + 2);

    let revoke: Promise<unknown> | undefined;
    const revoked = linuxRecognitionConfirmation({ ...input, onConfirming() {
      chain.releaseSafe();
      revoke = f.revoke();
    }, ports: { ...catalog, async currentConfiguration(check) {
      await revoke;
      return settled(check);
    } } });
    await assert.rejects(revoked.start(new AbortController().signal),
      { code: "managed_attachment_unavailable", status: 403 });
    assert.ok(revoke);
    t.diagnostic(JSON.stringify({ held: String(held), waits, gaps, initialChallenges, polls, answers, reads, peerReads }));
  });
