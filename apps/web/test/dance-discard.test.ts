// "Discard this dance": the one way out when a dance is in the way. The real
// recorder, controllers, client and command journal over simulated storage,
// camera, media server and network. Ways it can fail a member, written first:
//  1. The dance goes away here, and the server goes on with its video.
//  2. A dance that the server took is called gone, or its video is withdrawn.
//  3. Without an answer it goes away all the same, or nothing is said.
//  4. A dance whose offer, reference or song revision changed stays for ever.
//  5. The first answer is lost, and a second try fails.
//  6. It takes the camera or the take of a dance open in another tab.
//  7. The unsent recording stays on the phone.
//  8. It only half works: the other song is still blocked, or this one is.
import test from "node:test";
import assert from "node:assert/strict";
import type { MediaStatus } from "../../../packages/community-media/contracts.ts";
import { MediaHttpError } from "../src/media/client.ts";
import { createDancePreparationController } from "../src/dance/source/dance-preparation-controller.ts";
import { createDanceRecorder } from "../src/dance/source/dance-recorder.ts";
import { danceTargetKey } from "../src/dance/source/ports.ts";
import { consent, reviewFixture, scope, simulatedRecordingStorage } from "./dance-source-fixtures.ts";
import { simulatedTerminalJourney, terminalSignal as signal } from "./dance-terminal-recovery-fixtures.ts";

const key = danceTargetKey(scope);
function setup() {
  const x = simulatedTerminalJourney(),
    saved = simulatedRecordingStorage(),
    held = new Set<string>(),
    server = { state: "uploading" as MediaStatus["state"] | "gone", withdrawn: 0, answers: true, loseAnswer: false };
  const portsAt = (at: typeof scope) => {
    const ports = x.select(at);
    return {
      ...ports,
      media: {
        ...ports.media,
        withdraw: async (_capture: unknown, id: string): Promise<MediaStatus> => {
          if (!server.answers) throw new TypeError("Failed to fetch");
          if (server.state === "gone") throw new MediaHttpError(404, "media_not_found");
          server.state = "withdrawn";
          server.withdrawn++;
          if (server.loseAnswer) {
            server.loseAnswer = false;
            throw new TypeError("Failed to fetch");
          }
          return { id, purpose: "private-review", state: "withdrawn", canRetry: false, expiresAt: x.cA.expiresAtMs };
        },
      },
    };
  };
  const recorder = (at: typeof scope) =>
    createDanceRecorder({
      ...portsAt(at),
      storage: saved.storage,
      claimCapture: async (of) => {
        const name = danceTargetKey(of);
        if (held.has(name)) throw Error("dance_recording_busy");
        held.add(name);
        return { assertCurrent: () => {}, release: async () => { held.delete(name); } };
      },
    });
  const start = (at: typeof scope) =>
    createDancePreparationController(portsAt(at)).start(consent.termsHash, signal());
  const entry = () => x.f.journey.store.read(scope, () => {});
  /** A take of the first song whose video the server knows and nobody submitted. */
  const uploaded = async () => {
    await x.prepareTake();
    x.cB.expiresAtMs = x.cA.expiresAtMs + 60_000;
  };
  return { x, saved, held, server, recorder, start, entry, uploaded };
}

for (const state of ["uploading", "failed", "ready", "expired", "gone"] as const)
  for (const from of ["other", "same"] as const)
    test(`a dance whose video is ${state} can be discarded from the ${from} song`, async () => {
      const t = setup();
      await t.uploaded();
      t.server.state = state;
      const at = from === "other" ? t.x.scopeB : scope;
      await assert.rejects(t.start(at), /other_original_pending|response_unknown/);
      assert.equal(await t.recorder(at).discard(signal()), "discarded");
      assert.equal(t.server.withdrawn, state === "gone" ? 0 : 1);
      assert.equal((await t.entry()).capture, null);
      assert.equal((await t.start(at)).kind, "capture_ready");
      assert.equal(t.held.size, 0);
    });

test("a dance of a song that has changed since can be discarded", async () => {
  const t = setup();
  await t.uploaded();
  // The same song, one revision on: the old dance's own page cannot be opened.
  const changed = { ...scope, songRevision: scope.songRevision + 1 };
  await assert.rejects(t.start(changed), /other_original_pending/);
  assert.equal(await t.recorder(changed).discard(signal()), "discarded");
  assert.equal((await t.start(t.x.scopeB)).kind, "capture_ready");
});

test("without an answer the dance stays, and a lost answer can be asked for again", async () => {
  const t = setup();
  await t.uploaded();
  const before = await t.entry();
  t.server.answers = false;
  await assert.rejects(t.recorder(t.x.scopeB).discard(signal()), /Failed to fetch/);
  assert.deepEqual(await t.entry(), before);
  await assert.rejects(t.start(t.x.scopeB), /other_original_pending/);
  // Dance itself is not there: that says nothing about this one.
  t.server.answers = true;
  t.x.transport.missing = "dance_route_not_found";
  await assert.rejects(t.recorder(t.x.scopeB).discard(signal()), /route_not_found/);
  assert.equal(t.server.withdrawn, 0);
  assert.deepEqual(await t.entry(), before);
  t.x.transport.missing = "dance_not_found";
  t.server.loseAnswer = true;
  await assert.rejects(t.recorder(t.x.scopeB).discard(signal()), /Failed to fetch/);
  assert.deepEqual(await t.entry(), before);
  assert.equal(await t.recorder(t.x.scopeB).discard(signal()), "discarded");
  assert.equal((await t.start(t.x.scopeB)).kind, "capture_ready");
});

for (const arrived of [true, false])
  test(`a dance whose submission was not answered and ${arrived ? "arrived is sent" : "never arrived is discarded"}`, async () => {
    const t = setup();
    await t.uploaded();
    t.server.state = "ready";
    t.x.transport.mode = "lost_before_acceptance";
    await assert.rejects(t.x.submit(t.x.select(scope)));
    if (arrived) t.x.reviews.set(t.x.cA.captureId, reviewFixture(t.x.cA));
    const posts = t.x.requests.filter(({ body }) => body).length;
    assert.equal(await t.recorder(t.x.scopeB).discard(signal()), arrived ? "sent" : "discarded");
    assert.equal(t.x.requests.filter(({ body }) => body).length, posts, "nothing is submitted by discarding");
    assert.equal(t.server.withdrawn, arrived ? 0 : 1);
    const entry = await t.entry();
    assert.equal(entry.capture?.captureId ?? null, arrived ? t.x.cA.captureId : null);
    assert.equal(entry.submission, arrived ? "accepted" : "none");
    assert.equal((await t.start(t.x.scopeB)).kind, "capture_ready");
  });

test("a dance that arrives while it is being withdrawn is called sent", async () => {
  const t = setup();
  await t.uploaded();
  const recorder = t.recorder(t.x.scopeB);
  const status = t.server;
  Object.defineProperty(status, "state", {
    get: () => "ready",
    set: () => { t.x.reviews.set(t.x.cA.captureId, reviewFixture(t.x.cA)); },
  });
  assert.equal(await recorder.discard(signal()), "sent");
  assert.equal((await t.entry()).capture?.captureId, t.x.cA.captureId);
});

for (const answer of ["accepted", "offer_closed", "lost_before_acceptance"] as const)
  test(`a camera whose reservation was not answered: ${answer}`, async () => {
    const t = setup();
    t.x.cB.expiresAtMs = t.x.cA.expiresAtMs;
    t.x.transport.captureMode = "lost_before_acceptance";
    await assert.rejects(t.start(scope));
    await assert.rejects(t.start(t.x.scopeB), /other_original_pending/);
    t.x.transport.captureMode = answer;
    // The simulated server answers for the song of the page that asks.
    t.x.captures.set(danceTargetKey(t.x.scopeB), t.x.cA);
    const discard = t.recorder(t.x.scopeB).discard(signal());
    if (answer === "lost_before_acceptance") {
      await assert.rejects(discard);
      assert.equal((await t.entry()).captureUnknown, true);
      return;
    }
    assert.equal(await discard, "discarded");
    assert.equal((await t.entry()).captureUnknown, false);
    t.x.transport.captureMode = "accepted";
    t.x.captures.set(danceTargetKey(t.x.scopeB), t.x.cB);
    assert.equal((await t.start(t.x.scopeB)).kind, "capture_ready");
  });

test("a dance open in another tab stays, and an unsent recording goes with its dance", async () => {
  const t = setup();
  await t.start(scope);
  t.x.cB.expiresAtMs = t.x.cA.expiresAtMs;
  t.saved.records.set(t.x.cA.captureId, {
    metadataJson: JSON.stringify({ expiresAtMs: t.x.cA.expiresAtMs }),
    blob: new Blob(["take"], { type: "video/mp4" }),
  });
  t.held.add(key);
  await assert.rejects(t.recorder(t.x.scopeB).discard(signal()), /open_elsewhere/);
  assert.equal(t.saved.records.size, 1);
  assert.equal((await t.entry()).capture?.captureId, t.x.cA.captureId);
  t.held.delete(key);
  assert.equal(await t.recorder(t.x.scopeB).discard(signal()), "discarded");
  assert.equal(t.saved.records.size, 0);
  assert.equal((await t.start(t.x.scopeB)).kind, "capture_ready");
  assert.equal(t.held.size, 0);
});
