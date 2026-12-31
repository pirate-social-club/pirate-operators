import assert from "node:assert/strict";
import test from "node:test";
import { accounts, keys } from "../harness/runtime.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { collectorOperations } from "../services/collector-operations.ts";
import { canonicalCatalog, settledCollectorCatalog } from "../services/community-application.ts";
import { RequestTiming } from "../services/request-timing.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { speechRepairFixture } from "./karaoke-admission-repair1-fixture.ts";

const guard = (signal: AbortSignal) => Object.assign(() => signal.throwIfAborted(), { signal });
const confirming = { code: "community_registration_confirming", status: 503 };
const stale = { code: "collector_selection_stale", status: 409 };

test("only the ordinary catalog may use an included registration or practice revision",
  { timeout: 120_000 }, async t => {
    const f = await web2FirstSongFixture({ authorizationVersion: 2, nativeOriginal: true });
    t.after(f.close);
    const { chain, application } = f;
    const { env, deployment } = application;
    const first = application.configuration();
    const check = guard(new AbortController().signal);
    await chain.holdSafe(BigInt(chain.enrolled.receipt.blockNumber) - 1n);
    const before = chain.rpcMethods.length;
    assert.throws(() => settledCollectorCatalog(env, first, hashText("other installation")), stale);
    const original = settledCollectorCatalog(env, first, hashJson(first));
    await assert.rejects(original.currentConfiguration(), { code: "collector_check_required" });
    await assert.rejects(original.currentConfiguration(guard(AbortSignal.abort())), { name: "AbortError" });
    assert.equal(chain.rpcMethods.length, before, "confirmation owns the first read");

    await assert.rejects(original.currentConfiguration(check), confirming);
    assert.deepEqual(await canonicalCatalog(env, first).currentConfiguration(), first);
    chain.releaseSafe();
    assert.deepEqual(await original.currentConfiguration(check), first);

    // Use the private Study installation from community-web2-private-study.test.ts.
    const budget = speechRepairFixture({ communityId: first.communityId });
    t.after(budget.close);
    const contract = (await chain.deployLearningResultsV5()).toLowerCase() as `0x${string}`;
    const profile = {
      schema: "pirate.study-private-runtime/5", version: 5, chainId: 6343, communityId: first.communityId,
      sourceChainId: 6343, contract, releaseHash: hashText("offline private runtime identity"),
      speechPolicyHash: hashJson(budget.policy),
    };
    Object.assign(env, budget.env, {
      STUDY_RUNTIME: "private-v5", STUDY_PRIVATE_V5_PROFILE: JSON.stringify(profile),
      KARAOKE_SERVICE_MODE: "internal", KARAOKE_OPERATOR_ADDRESS: accounts[2].address,
      KARAOKE_SIGNER_PRIVATE_KEY: keys[1], KARAOKE_PAYMENT_CHAIN_ID: "6343",
      KARAOKE_OPERATOR: { fetch: async () => assert.fail("unexpected operator request") },
      COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify({
        schema: "pirate.community-private-practice/1", communityId: first.communityId,
        installationId: first.installationId, deploymentDigest: hashJson(deployment),
        activities: { study: { kind: "private-v5", profileHash: hashJson(profile) }, karaoke: null, dance: null },
      }),
    });
    await chain.holdSafe();
    const second = await chain.publishPrivatePracticeRevision(contract);
    const practice = settledCollectorCatalog(env, second, hashJson(second));
    const claimed = collectorOperations(practice, check);
    await assert.rejects(claimed.currentConfiguration(), confirming);
    assert.deepEqual(await canonicalCatalog(env, second).currentConfiguration(), second);
    chain.releaseSafe();
    assert.deepEqual(await claimed.currentConfiguration(), second);
    await assert.rejects(original.currentConfiguration(check), stale);
    await chain.nextRevision();
    await assert.rejects(claimed.currentConfiguration(), stale);
    t.diagnostic(JSON.stringify({ safeReads: chain.blockTags.filter(tag => tag === "safe").length,
      practiceRevision: second.configurationRevision }));
  });

test("losing the lease cancels a guarded Directory request and preserves the reason",
  { timeout: 120_000 }, async t => {
    const f = await web2FirstSongFixture({ authorizationVersion: 2, nativeOriginal: true });
    t.after(f.close);
    const { env, deployment } = f.application;
    const config = f.application.configuration();
    const ports = settledCollectorCatalog(env, config, hashJson(config));
    const stop = new AbortController(), lost = new Error("lease lost");
    const send = globalThis.fetch;
    let cancelled = false;
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((input instanceof Request ? input.url : String(input)) === deployment.rpcUrl) {
        stop.abort(lost);
        cancelled = init?.signal?.reason === lost;
      }
      return send(input, init);
    });
    await assert.rejects(ports.currentConfiguration(guard(stop.signal)), error => error === lost);
    assert.equal(cancelled, true);
  });

test("lease diagnostics retain no samples while request timing still counts calls", async () => {
  const lease = new RequestTiming("disabled");
  for (let i = 0; i < 10_000; i++) lease.chainCall("eth_call", 1);
  assert.equal(await lease.measure("configuration", async () => 7), 7);
  assert.match(lease.header(), /^total;dur=[\d.]+$/);

  const request = new RequestTiming();
  request.chainCall("eth_call", 1);
  request.chainCall("eth_call", 2);
  assert.match(request.header(), /chain;dur=[\d.]+;desc="2 calls"/);
  assert.match(request.header(), /rpc_eth_call;dur=3\.0;desc="2 calls"/);
});
