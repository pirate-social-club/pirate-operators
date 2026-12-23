// Offline, on a simulated clock: the real recognition store, claim, journal and
// enrollment step over SQLite. The Console and the paid lookup are simulated.
// The queue and the minute cron follow the Worker's own rules: a run that is
// not finished asks quickCheckAttempt for the next look, and the cron advances
// the recording once a minute whatever the queue does.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { acceptedIntent, reservationId } from "../packages/recognition/intent.ts";
import { RecognitionStore } from "../packages/recognition/store.ts";
import { savedVerification, verificationFromReceipt } from "../packages/recognition/verification.ts";
import { quickCheckDelay } from "../packages/recognition/wake.ts";
import { advanceEnrollment } from "../packages/recognition/worker.ts";

const hash = (name: string) => hashText(name);
const NAMESPACE = hash("namespace"), RECORDING = hash("recording"), MATCH = "match-1";

const answer = (code: number, acrid?: string) => {
  const body = JSON.stringify({
    status: { code, msg: "simulated" },
    ...(acrid ? { metadata: { custom_files: [{ acrid }] } } : {}),
  });
  return { status: 200, contentType: "application/json", requestId: null, body, bodySha256: hashText(body) };
};

/** `reply` decides each paid lookup from the seconds since the first run;
 * null is a send whose answer was lost. */
async function song(t: TestContext, reply: (seconds: number) => ReturnType<typeof answer> | null,
  options: { listed?: (seconds: number) => boolean; stopped?: (seconds: number) => boolean } = {}) {
  const db = openSqliteD1(":memory:");
  t.after(() => db.close());
  await db.exec(readFileSync(new URL("../packages/recognition/schema.sql", import.meta.url), "utf8"));
  const intent = acceptedIntent({
    schema: "pirate.recognition-accepted-intent/1", namespace: NAMESPACE, profileSha256: hash("profile"),
    communityId: hash("community"), communityOrigin: "https://community.example", configurationRevision: 1,
    jobId: "publication:sub", submissionId: "sub", inputHash: hash("input"), authoritySha256: hash("authority"),
    ownerAuthorizationSha256: hash("owner"), creatorKey: `eip155:6343:0x${"11".repeat(20)}`, postId: hash("post"),
    publicationRevision: 1, audioSha256: hash("audio"), audioBytes: 10, audioObjectKey: "staging/audio",
    audioRevision: 1, audioEtag: "etag", metadataSha256: hash("metadata"), termsRevision: 1,
    termsSha256: hash("terms"), allowsDerivatives: false, acceptedAt: 0,
  });
  await db
    .prepare(
      `INSERT INTO shared_recognition_recordings(recording_id,namespace,creator_key,audio_sha256,audio_bytes,state,provider_file_id,provider_match_id)
       VALUES(?,?,?,?,10,'processing','1',?)`,
    )
    .bind(RECORDING, NAMESPACE, intent.creatorKey, intent.audioSha256, MATCH)
    .run();
  await db
    .prepare(
      `INSERT INTO shared_recognition_reservations(reservation_id,namespace,community_id,job_id,intent_json,intent_sha256,state,recording_id)
       VALUES(?,?,?,?,?,?,'enrollment_pending',?)`,
    )
    .bind(reservationId(intent), NAMESPACE, intent.communityId, intent.jobId, canonical(intent), hashJson(intent), RECORDING)
    .run();

  const start = 1_000_000_000;
  let now = start;
  const store = new RecognitionStore(db as unknown as D1Database, NAMESPACE, () => now);
  const seconds = () => (now - start) / 1000;
  const paid: number[] = [];
  const charged = new Set<string>();
  let unansweredCharge: string | undefined;
  const deps: Parameters<typeof advanceEnrollment>[2] = {
    catalog: {
      find: async () => options.listed?.(seconds()) === false ? { outcome: "none" } : ({
        outcome: "exact",
        file: { recordingId: RECORDING, namespace: NAMESPACE, audioSha256: intent.audioSha256, fileId: "1", matchId: MATCH, state: "ready" },
      }),
      upload: async () => assert.fail("nothing is uploaded again"),
      remove: async () => assert.fail("nothing is removed"),
    },
    readAudio: async () => assert.fail("no audio is read"),
    authorizeSource: async () => {},
    // Every paid send must bring its own spending identity to the quota.
    authorizeEffect: async (effect, _recording, operationId) => {
      if (effect !== "verify") return;
      if (options.stopped?.(seconds())) throw new Error("simulated_stop_before_the_send");
      // Changed: only a repeat of a check without a usable answer goes on under its first charge.
      assert.ok(operationId && (unansweredCharge ? operationId === unansweredCharge : !charged.has(operationId)), "a paid lookup reused a charge");
      charged.add(operationId);
      unansweredCharge = operationId;
      return () => {};
    },
    async verify(recording, _source, _signal, dispatch) {
      await dispatch.before();
      await dispatch.commit();
      dispatch.handoff();
      paid.push(seconds());
      const receipt = reply(seconds());
      if (!receipt) throw new Error("simulated_lost_answer");
      await store.receipt(recording, "verify", receipt);
      // Changed: an answer that says nothing about the song costs no new charge.
      if (savedVerification(recording, receipt)) unansweredCharge = undefined;
      return verificationFromReceipt(recording, receipt);
    },
    recoverVerification: async (recording) => {
      const receipt = await store.verificationReceipt(recording);
      return receipt ? savedVerification(recording, receipt) : null;
    },
  };
  const state = async () => (await store.get(RECORDING))!.state;
  return {
    paid, charged, state, seconds,
    async until(limit: number) {
      const queue: { at: number; attempt?: number }[] = [{ at: start }];
      let cronAt = start + 60_000;
      while ((await state()) !== "ready") {
        queue.sort((a, b) => a.at - b.at);
        const byQueue = queue.length > 0 && queue[0]!.at <= cronAt;
        const at = byQueue ? queue[0]!.at : cronAt;
        if (at - start > limit * 1000) return;
        now = at;
        const wake = byQueue ? queue.shift()! : undefined;
        if (!byQueue) cronAt += 60_000;
        let result;
        try {
          result = await advanceEnrollment(store, RECORDING, deps, undefined, wake?.attempt);
        } catch {
          // The Worker redelivers after a minute; the run was already claimed.
          continue;
        }
        if (result !== "progress" && result !== "waiting") continue;
        const attempt = await store.quickCheckAttempt(RECORDING);
        const delay = attempt === null ? null : quickCheckDelay(attempt);
        if (attempt !== null && delay !== null) queue.push({ at: now + delay * 1000, attempt });
      }
    },
  };
}

for (const code of [1001, 2004])
  test(`a song that is not searchable for eight seconds (${code}) is ready at ten, not at the next minute`, async (t) => {
    const s = await song(t, (seconds) => (seconds < 8 ? answer(code) : answer(0, MATCH)));
    await s.until(300);
    assert.equal(await s.state(), "ready");
    assert.deepEqual({ ready: s.seconds(), paid: s.paid }, { ready: 10, paid: [0, 5, 10] });
    assert.equal(s.charged.size, 3, "each paid lookup is charged once");
  });

test("quick verifications stop after five more and the minute cron goes on alone", async (t) => {
  const s = await song(t, () => answer(1001));
  await s.until(180);
  const quick = s.paid.filter((at) => at < 60);
  assert.equal(quick.length, 6);
  quick.slice(1).forEach((at, i) => assert.ok(at - quick[i]! >= 5 && at - quick[i]! <= 10));
  assert.deepEqual(s.paid.slice(6), [60, 120, 180], "one paid lookup a minute, as before");
});

// Changed: an unclear check used to stay so for good. It is now asked again
// once the earlier request is surely over, then with growing pauses up to an hour,
// twelve times in all. An hour after the last one the song ends.
test("a rejection is final, and a lost check is asked again with growing pauses under its first charge", async (t) => {
  const rejected = await song(t, () => answer(0, "someone-else"));
  await rejected.until(180);
  assert.deepEqual([rejected.paid, await rejected.state()], [[0], "failed"]);
  const lost = await song(t, () => null);
  await lost.until(9.5 * 3600);
  const minutes = lost.paid.map((at) => at / 60);
  assert.deepEqual([minutes, await lost.state()], [[0, 3, 7, 15, 31, 63, 123, 183, 243, 303, 363, 423, 483], "failed"]);
  assert.equal(lost.charged.size, 1);
  // The answer comes at the second repeat.
  const late = await song(t, (seconds) => (seconds < 300 ? null : answer(0, MATCH)));
  await late.until(3600);
  assert.deepEqual([late.paid, await late.state(), late.charged.size], [[0, 180, 420], "ready", 1]);
  // Inconclusive first, then unclear: the earlier answer earns nothing more.
  const both = await song(t, (seconds) => (seconds === 0 ? answer(1001) : null));
  await both.until(180);
  assert.deepEqual([both.paid, await both.state()], [[0, 5, 180], "verification_unknown"]);
});

test("an answer about our own access is repeated under the first charge, twelve times in all", async (t) => {
  const late = await song(t, (seconds) => (seconds < 300 ? answer(3003) : answer(0, MATCH)));
  await late.until(3600);
  assert.deepEqual([late.paid, await late.state(), late.charged.size], [[0, 180, 420], "ready", 1]);
  const never = await song(t, () => answer(3003));
  await never.until(9.5 * 3600);
  assert.deepEqual([never.paid.length, await never.state(), never.charged.size], [13, "failed", 1]);
});

test("a repeat that stops before it is sent leaves the check open, so its song still goes on or ends", async (t) => {
  const stopped = (seconds: number) => seconds >= 180 && seconds < 400;
  const back = await song(t, (seconds) => (seconds === 0 ? null : answer(0, MATCH)), { stopped });
  await back.until(300);
  assert.deepEqual([back.paid, await back.state()], [[0], "verification_unknown"]);
  await back.until(3600);
  assert.equal(await back.state(), "ready");
  // The file is gone after the stop.
  const gone = await song(t, () => null, { stopped, listed: (seconds) => seconds < 400 });
  await gone.until(2 * 3600);
  assert.deepEqual([gone.paid, await gone.state()], [[0], "failed"]);
});
