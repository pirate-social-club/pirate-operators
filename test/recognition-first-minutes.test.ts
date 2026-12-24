// The catalog entry of a new community's first song, asked of the packaged
// recognition Worker while its safe block is behind.
//
// Ways this can fail:
// - the service waits for the safe block with the registration, or with the
//   owner's first activation, which comes later;
// - it takes the newest block's word for a change the owner did not sign, or
//   for a contract that the operator did not pin;
// - spending on inclusion starts too, because both read the community alike;
// - the song is entered twice once the safe block has moved;
// - a song's audio, now read beside the first lookup, holds up or fails a song
//   that the provider already has.
import assert from "node:assert/strict";
import test from "node:test";
import type { Hex } from "viem";
import { hashText } from "../packages/community/common.ts";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";
import { web2Other } from "./fixtures/web2-first-song-chain.ts";

type Fixture = Awaited<ReturnType<typeof managedServicesFixture>>;
const service = async (t: { after(work: () => Promise<void>): void }) => {
  const f = await managedServicesFixture({ typedOwnerAuthorization: true });
  t.after(f.close);
  return f;
};
const registered = async (f: Fixture) =>
  (await f.chain.client.getTransactionReceipt({ hash: f.chain.original.transactionHash })).blockNumber;
const spending = (f: Fixture) => f.admissionGate().reservationCondition(f.registration.grant,
  { operationId: "first-minutes", requestHash: hashText("first-minutes"), asset: "pin_adds", requested: "1" });
const enter = async (f: Fixture) => {
  const intent = await f.acceptCanonicalIntent();
  await assert.rejects(f.recognitionClient().reserve(intent), { code: "recognition_catalog_pending" });
  const ready = await f.waitRecognitionReady(intent);
  assert.deepEqual([ready.state, ready.recordingState], ["ready", "ready"]);
  assert.equal(f.providerEffects().uploads, 1);
  return intent;
};

test("a song is entered before safe has the registration, spending is not, and later nothing is entered twice", { timeout: 240_000 }, async (t) => {
  const f = await service(t);
  await f.chain.holdSafe(await registered(f) - 1n);
  assert.equal((await f.prepare()).status, 200);
  assert.equal((await f.attach()).status, 200);
  const intent = await enter(f);
  await assert.rejects(spending(f), /managed_registration_not_safe/);
  assert.equal(f.pinAdds(), 0);
  f.chain.releaseSafe();
  assert.equal((await f.waitRecognitionReady(intent)).state, "ready");
  assert.equal(f.providerEffects().uploads, 1);
  assert.ok(await spending(f));
});

test("a song is entered before safe has the first activation, with exactly the pinned contract", { timeout: 240_000 }, async (t) => {
  const f = await service(t), { communityId } = f.registration.scope;
  assert.equal((await f.prepare()).status, 200);
  assert.equal((await f.attach()).status, 200);
  const [pinned, other] = [await f.chain.deployLearningResultsV5(), await f.chain.deployLearningResultsV5()];
  await f.setPrivatePracticeTargets({ [communityId]: other });
  await f.chain.holdSafe();
  await f.chain.publishPrivatePracticeRevision(pinned);
  const intent = await f.acceptCanonicalIntent();
  await assert.rejects(f.recognitionClient().reserve(intent));
  assert.deepEqual(f.providerEffects(), { uploads: 0, identifies: 0, deletes: 0 });
  await f.setPrivatePracticeTargets({ [communityId]: pinned });
  await assert.rejects(f.recognitionClient().reserve(intent), { code: "recognition_catalog_pending" });
  assert.equal((await f.waitRecognitionReady(intent)).state, "ready");
  assert.equal(f.providerEffects().uploads, 1);
});

test("an authority withdrawn in the newest block enters nothing", { timeout: 240_000 }, async (t) => {
  const f = await service(t);
  await f.chain.holdSafe(await registered(f) - 1n);
  assert.equal((await f.prepare()).status, 200);
  assert.equal((await f.attach()).status, 200);
  const intent = await f.acceptCanonicalIntent();
  await f.chain.nextRevision({ publisher: web2Other.address.toLowerCase() as Hex });
  await assert.rejects(f.recognitionClient().reserve(intent));
  assert.deepEqual(f.providerEffects(), { uploads: 0, identifies: 0, deletes: 0 });
});
