import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { sha256 } from "viem";
import { hashText } from "../packages/community/common.ts";
import { catalogObligation } from "../packages/community/catalog-outbox.ts";
import { reserveStem, stemSlots, uploadStem } from "../packages/community/stems.ts";
import { reserveOwnerSubmission, sealSubmission } from "../packages/community/submissions.ts";
import { uploadAudio } from "../packages/community/uploads.ts";
import { canonicalPath, type CanonicalWireRequest } from "../packages/recognition/canonical-protocol.ts";
import { canonicalCommunityClient } from "../packages/recognition/canonical-transport.ts";
import { isHostTimeout } from "../packages/recognition/failure-diagnostics.ts";
import { acceptedIntent, originalOperationId, reservationId } from "../packages/recognition/intent.ts";
import { communityCanonicalFetch } from "../services/community-canonical.ts";
import { recognitionMailbox } from "./fixtures/recognition-mailbox.ts";
import { rows } from "./recognition-reservation-helpers.ts";
import { reservationFixture, reservationSigner } from "./recognition-reservation-fixture.ts";

// Bind only the synthetic account already in the fixture. No login or publishing.
async function song(t: TestContext) {
  const service = await reservationFixture();
  t.after(() => service.dispose());
  const host = service.apps[0]!.f;
  const { community: { db, media }, session, profile, authorization, managed, configuration } = host;
  await db.prepare("INSERT INTO credential_bindings VALUES(?,?,'moss',6343,?,?)")
    .bind(session.binding_id, session.account_id, session.wallet, Date.now()).run();
  const audio = new Uint8Array(managed.audio);
  const { submission_id: id } = await reserveOwnerSubmission(db, session, profile, authorization, {
    title: "Offline sample", language: "en", lyrics: managed.lyrics,
    original: true, acceptedPolicy: authorization.policy.version, rating: "general",
    terms: { revision: 1, allowsDerivatives: false },
    audioSha256: sha256(audio), audioBytes: audio.length,
  }, "recognition-mailbox");
  const upload = () => new Request(configuration.app.origin + "/fixture", {
    method: "PUT", body: audio, headers: { "content-type": "audio/mpeg" },
  });
  await uploadAudio(db, media, session.account_id, id, upload());
  for (const slot of stemSlots) {
    await reserveStem(db, session.account_id, id, slot, { sha256: sha256(audio), byteLength: audio.length });
    await uploadStem(db, media, session.account_id, id, slot, upload());
  }
  const { jobId } = await sealSubmission(db, media, session, profile, id, Date.now(), authorization);
  const intent = acceptedIntent(JSON.parse((await catalogObligation(db, jobId)).intent_json));
  const inputs = {
    currentConfiguration: host.current,
    signer: reservationSigner,
    chain: { client: host.posts.client, posts: host.posts.profile },
  };
  const offline = t.mock.method(globalThis, "fetch", async () => { throw new Error("origin unreachable"); });
  return { host, service, inputs, jobId, intent, audio, offline };
}

test("default recognition needs the origin for both the snapshot and audio", async (t) => {
  const { inputs, jobId, intent, offline } = await song(t);
  const client = canonicalCommunityClient(inputs);
  await assert.rejects(client.read(jobId), /origin unreachable/);
  await assert.rejects(client.audio(intent), /origin unreachable/);
  const config = await inputs.currentConfiguration();
  assert.equal(offline.mock.callCount(), 2);
  for (const { arguments: [request] } of offline.mock.calls) {
    assert.ok(request instanceof Request);
    assert.equal(request.url, config.app.origin + canonicalPath);
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "manual");
  }
});

async function disconnected(t: TestContext) {
  const f = await song(t);
  const channel = Symbol("authenticated site");
  const mailbox = recognitionMailbox(f.host.configuration, channel);
  const client = canonicalCommunityClient({ ...f.inputs, transport: mailbox.transport });
  const handle = (request: Request) => communityCanonicalFetch(request, f.host.ports.catalog!);
  const collect = async () => {
    // The service signs and queues in memory before the next event loop turn.
    await setImmediate();
    assert.equal(mailbox.collect(Symbol("another site")), undefined);
    const question = mailbox.collect(channel);
    assert.ok(question);
    assert.equal(mailbox.collect(channel), undefined);
    return question;
  };
  async function deliver<T>(pending: Promise<T>, change?: (reply: Response) => Promise<Response>) {
    const question = await collect();
    const response = await handle(question.request);
    const reply = change ? await change(response) : response;
    assert.equal(question.answer(Symbol("another site"), reply), false);
    assert.equal(question.answer(channel, reply), true);
    assert.equal(question.answer(channel, reply), false);
    return pending;
  }
  return { ...f, client, channel, mailbox, collect, deliver, handle };
}

test("the site supplies a sealed snapshot and the exact audio while its origin is unreachable", async (t) => {
  const { client, deliver, jobId, intent, audio, offline } = await disconnected(t);
  const snapshot = await deliver(client.read(jobId));
  assert.deepEqual(snapshot.intent, intent);
  assert.equal(snapshot.title, "Offline sample");
  assert.deepEqual(await deliver(client.audio(intent)), audio);
  assert.equal(offline.mock.callCount(), 0);
});

test("the channel refuses a changed destination, configuration or caller before collection", async (t) => {
  const { host, inputs, mailbox, jobId, channel, offline } = await disconnected(t);
  const config = host.configuration;
  for (const [current, code] of [
    [{ ...config, app: { ...config.app, origin: "https://other.example" } }, "mailbox_destination_changed"],
    [{ ...config, configurationRevision: config.configurationRevision + 1 }, "canonical_request_scope_changed"],
  ] as const) {
    const client = canonicalCommunityClient({ ...inputs, transport: mailbox.transport, currentConfiguration: async () => current });
    await assert.rejects(client.read(jobId), { code });
    assert.equal(mailbox.collect(channel), undefined);
  }
  const forbidden = canonicalCommunityClient({ ...inputs, signer: host.ports.managed.publisher, transport: mailbox.transport });
  await assert.rejects(forbidden.read(jobId), { code: "canonical_caller_forbidden" });
  assert.equal(mailbox.collect(channel), undefined);
  assert.equal(offline.mock.callCount(), 0);
});

function copyQuestion(request: Request, body: string) {
  return new Request(request.url, {
    method: request.method, redirect: request.redirect,
    headers: request.headers, signal: request.signal, body,
  });
}

test("the site still checks the signed body and the sealed source before releasing audio", async (t) => {
  const { client, collect, handle, channel, intent } = await disconnected(t);
  const pending = client.audio({ ...intent, audioSha256: hashText("different recording") });
  const question = await collect();
  const wire = await question.request.clone().json() as CanonicalWireRequest;
  const altered = copyQuestion(question.request, JSON.stringify({ ...wire, body: { source: intent } }));
  await assert.rejects(handle(altered), { code: "canonical_request_body_changed" });
  await assert.rejects(handle(question.request), { code: "recognition_private_source_changed" });
  assert.equal(question.answer(channel, new Response(null, { status: 403 })), true);
  await assert.rejects(pending, { code: "canonical_community_unavailable" });
});

test("a modified receipt, changed audio, replayed reply or changed closing authority cannot satisfy a question", async (t) => {
  const { client, deliver, jobId, intent, host } = await disconnected(t);
  const scope = { code: "canonical_response_scope_changed" };
  await assert.rejects(deliver(client.read(jobId), async (reply) => {
    const key = "x-pirate-canonical-receipt";
    const receipt = JSON.parse(reply.headers.get(key)!);
    reply.headers.set(key, JSON.stringify({ ...receipt, signature: "0x" }));
    return reply;
  }), { code: "canonical_signature_invalid" });
  await assert.rejects(deliver(client.audio(intent), async (reply) => {
    const bytes = new Uint8Array(await reply.arrayBuffer());
    bytes[0] ^= 1;
    return new Response(bytes, { headers: reply.headers });
  }), scope);
  let previous: Response;
  await deliver(client.read(jobId), async (reply) => { previous = reply.clone(); return reply; });
  await assert.rejects(deliver(client.read(jobId), async () => previous), scope);
  await assert.rejects(deliver(client.read(jobId), async (reply) => {
    host.changeConfiguration({ ...host.configuration, configurationRevision: host.configuration.configurationRevision + 1 });
    return reply;
  }), { code: "canonical_authority_changed" });
});

test("one outstanding question is retained until cancellation, then even its real answer is too late", async (t) => {
  const { client, jobId, intent, collect, handle, channel, deliver } = await disconnected(t);
  const caller = new AbortController();
  const pending = client.audio(intent, caller.signal);
  const question = await collect();
  await assert.rejects(client.read(jobId), { code: "mailbox_busy" });
  const reply = await handle(question.request);
  const reason = new Error("caller left");
  caller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.equal(question.request.signal.reason, reason);
  assert.equal(question.answer(channel, reply), false);
  assert.deepEqual((await deliver(client.read(jobId))).intent, intent);
});

test("the site and client reject a question or receipt at its signed expiry", async (t) => {
  const { client, collect, jobId, handle, channel } = await disconnected(t);
  const pending = client.read(jobId);
  const question = await collect();
  const copy = copyQuestion(question.request, await question.request.clone().text());
  const wire = await question.request.clone().json() as CanonicalWireRequest;
  assert.equal(wire.payload.expiresAt - wire.payload.issuedAt, 60);
  const reply = await handle(question.request);
  const now = t.mock.method(Date, "now", () => wire.payload.expiresAt * 1000);
  try {
    await assert.rejects(handle(copy), { code: "canonical_request_scope_changed" });
    assert.equal(question.answer(channel, reply), true);
    await assert.rejects(pending, { code: "canonical_response_scope_changed" });
  } finally {
    now.mock.restore();
  }
});

// Drive only the canonical client's question timers. The handler retains its
// separate body deadline and both endpoints still check the wire timestamps.
function deadlines(t: TestContext) {
  const real = AbortSignal.timeout.bind(AbortSignal);
  const limits: number[] = [];
  let active: AbortController;
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    if (ms !== 10_000 && ms !== 30_000) return real(ms);
    limits.push(ms);
    active = new AbortController();
    return active.signal;
  });
  return { limits, expire: () => active.abort(new DOMException("expired", "TimeoutError")) };
}

test("a lost authorization answer gets one fresh question and keeps the same single owner reservation", async (t) => {
  const { client, intent, host, service, collect, handle, channel } = await disconnected(t);
  const clock = deadlines(t);
  const id = originalOperationId(reservationId(intent));
  const pending = client.authorize(intent, id);
  const first = await collect();
  const originalWire = await first.request.clone().json() as CanonicalWireRequest;
  const lost = await handle(first.request);
  const spending = () => rows(host.community.db, "spending_reservations");
  const original = await spending();
  assert.deepEqual(original.map(r => [r.asset, r.reservation_id, r.amount, r.status]),
    [["recognition_requests", id, "1", "reserved"]]);
  assert.deepEqual(clock.limits, [10_000]);
  clock.expire();
  const retry = await collect();
  assert.equal(first.answer(channel, lost), false);
  const retryWire = await retry.request.clone().json() as CanonicalWireRequest;
  assert.notEqual(retryWire.payload.nonce, originalWire.payload.nonce);
  assert.deepEqual(retryWire.body, originalWire.body);
  const answer = await handle(retry.request);
  assert.equal(retry.answer(channel, answer), true);
  assert.equal(retry.answer(channel, answer), false);
  assert.deepEqual(await pending, { validFrom: host.grant.validFrom, expiresAt: host.grant.expiresAt });
  assert.deepEqual(clock.limits, [10_000, 30_000]);
  assert.deepEqual(await spending(), original);
  const budgets = await rows(host.community.db, "spending_budgets");
  assert.deepEqual(budgets.filter(r => r.asset === "recognition_requests").map(r => [r.reserved, r.spent]), [["1", "0"]]);
  assert.deepEqual(await rows(service.db, "shared_recognition_quota_charges"), []);
  assert.deepEqual(await rows(service.db, "shared_recognition_original_calls"), []);
  assert.deepEqual(service.counts, { identifies: 0, uploads: 0, deletes: 0, lookups: 0 });
});

test("silence ends after two ordinary waits or one audio wait, including before collection", async (t) => {
  const { client, jobId, intent, collect, channel, mailbox } = await disconnected(t);
  const clock = deadlines(t);
  const read = client.read(jobId);
  await collect();
  clock.expire();
  await collect();
  clock.expire();
  await assert.rejects(read, isHostTimeout);
  assert.deepEqual(clock.limits, [10_000, 30_000]);
  const audio = client.audio(intent);
  await setImmediate();
  clock.expire();
  await assert.rejects(audio, isHostTimeout);
  assert.deepEqual(clock.limits, [10_000, 30_000, 30_000]);
  assert.equal(mailbox.collect(channel), undefined);
});

test("the existing byte ceilings still apply before any changed payload can be accepted", async (t) => {
  const { client, jobId, intent, deliver, inputs, mailbox } = await disconnected(t);
  const tooLarge = { code: "canonical_response_too_large" };
  const readPadded = (size: number) => canonicalCommunityClient({
    ...inputs,
    async transport(request) {
      const body = (await request.text()).padEnd(size, " ");
      assert.equal(new TextEncoder().encode(body).length, size);
      return mailbox.transport(copyQuestion(request, body));
    },
  }).read(jobId);
  assert.deepEqual((await deliver(readPadded(64 * 1024))).intent, intent);
  await assert.rejects(readPadded(64 * 1024 + 1), tooLarge);
  for (const [ask, limit] of [
    [() => client.read(jobId), 1024 * 1024],
    [() => client.audio(intent), 25 * 1024 * 1024],
  ] as const) {
    // At the ceiling the body reaches receipt verification. One more byte
    // must fail during the read, even with no Content-Length header.
    for (const extra of [0, 1]) {
      const padded = async (reply: Response) => new Response(new Uint8Array(limit + extra), { headers: reply.headers });
      await assert.rejects(deliver<unknown>(ask(), padded), extra ? tooLarge : { code: "canonical_response_scope_changed" });
    }
  }
});
