// A song whose transaction was lost before the configuration changed.
//
// Ways this can fail:
// - its nonce stays taken, so nobody can post on the site any more;
// - it is posted all the same, or signed again without its author;
// - it is closed before a receipt proves that it was refused, or its fee stays held;
// - its author is told that it was posted before a receipt says so, or a song that
//   was posted ends as failed later and is offered for a second post;
// - its author is refused the same recording because of their own lost song;
// - it is sent without a valid permission, on the word of a node that lags
//   behind, twice by two workers, or again at once after a restart.
import assert from "node:assert/strict";
import test from "node:test";
import { communityQueue, communityScheduled } from "../services/community-application.ts";
import { firstSongRuntime } from "../services/first-song-runtime.ts";
import { freeOutdatedNonce } from "../services/outdated-publisher-nonce.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

test("a lost song ends after a new revision and its author can post it again", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  const { env, db } = f.application,
    owner = await f.login();
  f.chain.dropNextBroadcast();
  const lost = await f.publish(owner, { stopWhenPostUnconfirmed: true }),
    operation = async () =>
      (await db
        .prepare("SELECT operation_id,status,prepared_json,error_code FROM external_operations WHERE job_id=? AND step='publication'")
        .bind(lost.jobId)
        .first<{ operation_id: string; status: string; prepared_json: string; error_code: string | null }>())!,
    job = () =>
      db
        .prepare("SELECT phase,error_code FROM publication_jobs WHERE job_id=?")
        .bind(lost.jobId)
        .first<{ phase: string; error_code: string | null }>(),
    signed = await operation(),
    hash = JSON.parse(signed.prepared_json).replay.transactionHash;
  assert.equal(lost.job.phase, "uncertain");
  await assert.rejects(f.chain.client.getTransaction({ hash }), "the chain never saw it");
  await f.chain.nextRevision();

  const lines: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => { lines.push(String(line)); });
  const sent = f.chain.effects.broadcasts;
  for (let run = 0; run < 5 && (await job())?.phase !== "failed"; run++) {
    // Other work of the run may report its own errors.
    await communityScheduled(env).catch(() => {});
    await f.chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
  }
  assert.deepEqual(await job(), { phase: "failed", error_code: "publication_configuration_outdated" });
  assert.equal((await f.chain.client.getTransactionReceipt({ hash })).status, "reverted");
  assert.equal(f.chain.effects.broadcasts - sent, 1, "the same bytes, once");
  assert.equal((await operation()).prepared_json, signed.prepared_json);
  assert.equal(lines.filter((line) => line.includes("publication_bytes_resent")).length, 1);
  const fee = await db
    .prepare("SELECT status,actual FROM spending_reservations WHERE reservation_id=?")
    .bind(signed.operation_id + ":fee")
    .first<{ status: string; actual: string }>();
  assert.equal(fee?.status, "settled");
  assert.ok(BigInt(fee.actual) > 0n, "its real cost");

  const again = await f.publish(owner);
  assert.equal(again.job.phase, "published");
  assert.notEqual(again.jobId, lost.jobId);
});

test("the bytes of a lost song go out once, and only while that is proven and permitted", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const { env, db, deployment } = f.application;
  f.chain.dropNextBroadcast();
  const lost = await f.publish(await f.login(), { stopWhenPostUnconfirmed: true });
  assert.equal(lost.job.phase, "uncertain");
  await f.chain.nextRevision();

  const { posting } = firstSongRuntime(env, f.chain.current(), async () => f.chain.current(), deployment),
    { client, ownerGrant } = posting,
    now = Date.now(),
    before = f.chain.effects.broadcasts,
    sent = () => f.chain.effects.broadcasts - before,
    reservations = () =>
      db.prepare("SELECT count(*) AS n FROM transaction_guards WHERE guard_id LIKE 'outdated-resend:%'").first<number>("n"),
    /** The same node, with one kind of answer replaced. */
    answering = (method: string, answer: (...args: unknown[]) => unknown) => ({
      ...posting,
      client: new Proxy(client, {
        get: (target, name) => (name === method ? answer : Reflect.get(target, name)),
      }),
    });
  assert.ok(ownerGrant);

  await freeOutdatedNonce(posting, { clock: () => ownerGrant.expiresAt * 1000 });
  assert.equal(sent(), 0, "the permission has ended");

  type Read = Parameters<typeof client.readContract>[0];
  const revision = (present: (call: number) => bigint) => {
    let calls = 0;
    return answering("readContract", async (input) => {
      const value = await client.readContract(input as Read);
      return (input as Read).functionName === "getCommunity"
        ? { ...(value as object), configurationRevision: present(++calls) }
        : value;
    });
  };
  await freeOutdatedNonce(revision(() => 1n), { clock: () => now });
  assert.equal(sent(), 0, "the node still reports the earlier configuration");
  await freeOutdatedNonce(answering("getTransactionCount", async () => 1_000), { clock: () => now });
  assert.equal(sent(), 0, "the nonce is not the next one");
  await freeOutdatedNonce(answering("getTransaction", async () => ({})), { clock: () => now });
  assert.equal(sent(), 0, "the node still has it");
  await freeOutdatedNonce(
    answering("getBlock", async (input) => ({
      ...(await client.getBlock(input as Parameters<typeof client.getBlock>[0])),
      baseFeePerGas: 10n ** 18n,
    })),
    { clock: () => now },
  );
  assert.equal(sent(), 0, "the network fee is above what it may pay");
  assert.equal(await reservations(), 0);

  // The facts change between the reservation and the send, as after a restart.
  await freeOutdatedNonce(revision((call) => (call === 1 ? 2n : 1n)), { clock: () => now });
  assert.equal(sent(), 0, "decided again right before the send");
  assert.equal(await reservations(), 1);
  await freeOutdatedNonce(posting, { clock: () => now });
  assert.equal(sent(), 0, "this interval is used");

  const later = { clock: () => now + 300_000 };
  await Promise.all([freeOutdatedNonce(posting, later), freeOutdatedNonce(posting, later)]);
  assert.equal(sent(), 1, "two workers send it once");
  assert.equal(await reservations(), 1, "only the last two intervals are ever read");
  await freeOutdatedNonce(posting, { clock: () => now + 900_000 });
  assert.equal(sent(), 1);
  assert.equal(await reservations(), 0, "and none once nothing is sent again");
});

for (const fate of ["posted late", "never claimed its nonce"] as const)
  test(`an outdated song that ${fate} comes to its proven end`, { timeout: 240_000 }, async (t) => {
    const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
    t.after(f.close);
    t.mock.method(console, "warn", () => {});
    const { env, db } = f.application;
    f.chain.dropNextBroadcast();
    const author = await f.login();
    const lost = await f.publish(author, { stopWhenPostUnconfirmed: true }),
      read = async () =>
        (await db
          .prepare(
            `SELECT e.operation_id,e.status,e.prepared_json,e.provider_id,j.phase,j.error_code,r.status AS fee,r.actual
             FROM external_operations e JOIN publication_jobs j ON j.job_id=e.job_id
             JOIN spending_reservations r ON r.reservation_id=e.operation_id||':fee' AND r.asset='post_fee_wei'
             WHERE e.job_id=? AND e.step='publication'`,
          )
          .bind(lost.jobId)
          .first<Record<string, string | null>>())!,
      { replay } = JSON.parse((await read()).prepared_json!),
      late = fate === "posted late";
    if (late) {
      await f.chain.client.sendRawTransaction({ serializedTransaction: replay.signedTransaction });
      await f.chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
    } else
      await db
        .prepare("DELETE FROM transaction_guards WHERE guard_id LIKE 'publisher:%' AND substr(guard_id,-66)=?")
        .bind(replay.transactionHash)
        .run();
    const told = async () => {
      const response = await f.application.fetch(`/api/jobs/${lost.jobId}`, { headers: { cookie: author.cookie } });
      assert.equal(response.status, 200, await response.clone().text());
      const { errorCode, resumable } = (await response.json()) as Record<string, unknown>;
      return [errorCode, resumable];
    };
    await f.chain.nextRevision();
    f.chain.unavailable(true);
    await assert.rejects(communityScheduled(env));
    f.chain.unavailable(false);
    assert.notEqual((await told())[0], "publication_outdated_posted", "a silent chain proves nothing");
    const sent = f.chain.effects.broadcasts;
    for (let run = 0; run < 5 && (await read()).fee !== "settled"; run++) {
      await communityScheduled(env).catch(() => {});
      await f.chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
    }
    const after = await read(),
      receipt = await f.chain.client.getTransactionReceipt({ hash: replay.transactionHash });
    assert.equal(receipt.status, late ? "success" : "reverted");
    assert.equal(f.chain.effects.broadcasts - sent, late ? 0 : 1);
    assert.equal(after.fee, "settled");
    assert.equal(after.actual, (receipt.gasUsed * receipt.effectiveGasPrice).toString());
    assert.equal(after.provider_id, replay.transactionHash);
    assert.equal(after.status, late ? "confirmed" : "failed");
    if (!late) {
      assert.deepEqual([after.phase, after.error_code], ["failed", "publication_configuration_outdated"]);
      assert.deepEqual(await told(), ["publication_configuration_outdated", false]);
      return;
    }
    // A song that was posted must never be offered for a second post, whatever
    // the worker, the schedule or its author's own request do afterwards.
    const posted = ["publication_outdated_posted", false];
    assert.deepEqual(await told(), posted);
    const woken: unknown[] = [];
    env.JOBS = { send: async (job: unknown) => void woken.push(job) } as unknown as typeof env.JOBS;
    for (let run = 0; run < 3; run++) {
      const resume = await author.write(`/api/jobs/${lost.jobId}/resume`, "POST", "{}", { "content-type": "application/json" });
      assert.equal(resume.status, 409);
      await communityQueue(
        { messages: [{ body: { jobId: lost.jobId }, ack() {}, retry() {} }] } as never,
        env,
      );
      await communityScheduled(env).catch(() => {});
      const now = await read();
      assert.notEqual(now.phase, "failed");
      assert.deepEqual([now.status, now.provider_id], ["confirmed", replay.transactionHash]);
      assert.deepEqual(await told(), posted);
    }
    assert.equal(f.chain.effects.broadcasts, sent);
    // Woken every minute, ten such songs would leave no turn to anybody else.
    assert.deepEqual(woken.filter((job) => (job as { jobId?: string }).jobId === lost.jobId), []);
  });

test("a posted song whose catalogue entry is open is explained after a new revision", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  const { env, db } = f.application,
    author = await f.login();
  f.chain.dropNextBroadcast();
  const { jobId } = await f.publish(author, { stopWhenPostUnconfirmed: true }),
    signed = await db
      .prepare("SELECT prepared_json FROM external_operations WHERE job_id=? AND step='publication'")
      .bind(jobId)
      .first<string>("prepared_json"),
    told = async () => {
      const response = await f.application.fetch(`/api/jobs/${jobId}`, { headers: { cookie: author.cookie } });
      assert.equal(response.status, 200, await response.clone().text());
      const { phase, errorCode } = (await response.json()) as Record<string, unknown>;
      return [phase, errorCode];
    };
  // It arrives after all, and the worker confirms it under its own configuration.
  await f.chain.client.sendRawTransaction({ serializedTransaction: JSON.parse(signed!).replay.signedTransaction });
  await f.chain.rpc("anvil_mine", ["0x40", "0x0"]);
  await author.write(`/api/jobs/${jobId}/resume`, "POST", "{}", { "content-type": "application/json" });
  await communityQueue({ messages: [{ body: { jobId }, ack() {}, retry() {} }] } as never, env);
  assert.deepEqual(await told(), ["catalog_confirm", "catalog_pending"]);
  await communityScheduled(env).catch(() => {});
  assert.deepEqual(await told(), ["catalog_confirm", "catalog_pending"], "nothing is outdated yet");

  await f.chain.nextRevision();
  for (let run = 0; run < 2; run++) {
    await communityScheduled(env).catch(() => {});
    assert.equal((await told())[1], "publication_outdated_posted");
  }
});
