import type { TestContext } from "node:test";
import { sha256 } from "viem";
import { catalogObligation } from "../../packages/community/catalog-outbox.ts";
import { reserveStem, stemSlots, uploadStem } from "../../packages/community/stems.ts";
import { reserveOwnerSubmission, sealSubmission } from "../../packages/community/submissions.ts";
import { uploadAudio } from "../../packages/community/uploads.ts";
import { acceptedIntent } from "../../packages/recognition/intent.ts";
import { reservationFixture, reservationSigner, type ReservationFixture } from "../recognition-reservation-fixture.ts";

export async function song(t: TestContext, options?: Parameters<typeof reservationFixture>[0]) {
  const service = await reservationFixture(options);
  t.after(() => service.dispose());
  const first = await prepareSong(service.apps[0]!.f);
  const offline = t.mock.method(globalThis, "fetch", async () => { throw new Error("origin unreachable"); });
  return { ...first, service, offline };
}

// Bind only the synthetic account already in the fixture. No login or publishing.
export async function prepareSong(host: ReservationFixture["apps"][number]["f"]) {
  const { community: { db }, session } = host;
  await db.prepare("INSERT INTO credential_bindings VALUES(?,?,'moss',6343,?,?)")
    .bind(session.binding_id, session.account_id, session.wallet, Date.now()).run();
  const inputs = {
    currentConfiguration: host.current,
    signer: reservationSigner,
    chain: { client: host.posts.client, posts: host.posts.profile },
  };
  return { host, inputs, ...await sealSong(host) };
}

export async function sealSong(host: ReservationFixture["apps"][number]["f"], second = false, recording?: Uint8Array<ArrayBuffer>) {
  const { community: { db, media }, session, profile, authorization, managed, configuration } = host;
  const stem = new Uint8Array(managed.audio);
  if (second) for (let i = 4; i < stem.length; i += 417) stem[i] = 11;
  const audio = recording ?? stem;
  const { submission_id: id } = await reserveOwnerSubmission(db, session, profile, authorization, {
    title: second ? "Second sample" : "Offline sample", language: "en", lyrics: managed.lyrics,
    original: true, acceptedPolicy: authorization.policy.version, rating: "general",
    terms: { revision: 1, allowsDerivatives: false },
    audioSha256: sha256(audio), audioBytes: audio.length,
  }, second ? "recognition-mailbox-second" : "recognition-mailbox");
  const upload = (body: Uint8Array<ArrayBuffer>) => new Request(configuration.app.origin + "/fixture", {
    method: "PUT", body, headers: { "content-type": "audio/mpeg" },
  });
  await uploadAudio(db, media, session.account_id, id, upload(audio));
  for (const slot of stemSlots) {
    await reserveStem(db, session.account_id, id, slot, { sha256: sha256(stem), byteLength: stem.length });
    await uploadStem(db, media, session.account_id, id, slot, upload(stem));
  }
  const { jobId } = await sealSubmission(db, media, session, profile, id, Date.now(), authorization);
  const intent = acceptedIntent(JSON.parse((await catalogObligation(db, jobId)).intent_json));
  return { jobId, intent, audio };
}

export function fullRecording() {
  const maximum = 25 * 1024 * 1024;
  // Synthetic MPEG frames, padding the first few by one byte for an exact fit.
  const recording = new Uint8Array(maximum);
  for (let i = 0, offset = 0; offset < maximum; i++) {
    const pad = i < maximum % 417;
    recording.set([0xff, 0xfb, pad ? 0x92 : 0x90, 0, i >> 8, i], offset);
    offset += pad ? 418 : 417;
  }
  return recording;
}
