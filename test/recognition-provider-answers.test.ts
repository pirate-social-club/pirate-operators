// One test for each row of packages/recognition/provider-answers.ts. The store,
// the claim, the journal, the enrollment step, the provider's own adapter and
// the allowance are the actual ones, over SQLite and on a simulated clock. Only
// the provider's network and the song's community are simulated.
//
// How this could go wrong:
//  1. a song ends because the service itself fails, or after a stop in between
//  2. the service is repaired and the song does not go on by itself
//  3. a file that is never right holds up everybody for ever
//  4. looks count although the provider did not answer properly
//  5. waiting uses up the allowance that all songs share
//  6. an upload that is sent again leaves two files, and the song ends for it
//  7. one community's ended permission or missing server holds up the others
//  8. the provider gives numbers back as text, and no file is recognized
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { sha256 } from "viem";
import { acrCatalog } from "../packages/recognition/catalog-provider.ts";
import { recognitionEffectBudget } from "../packages/recognition/effect-budget.ts";
import { acceptedIntent, reservationId } from "../packages/recognition/intent.ts";
import { ofCommunity } from "../packages/recognition/provider-answers.ts";
import { RecognitionStore } from "../packages/recognition/store.ts";
import { catalogVerification, savedVerification } from "../packages/recognition/verification.ts";
import { advanceEnrollment } from "../packages/recognition/worker.ts";

type Row = Record<string, unknown>;
type Answer = () => Response;
type When<T> = (minute: number) => T | undefined;
const HOUR = 60, NAMESPACE = hashText("namespace"), RECORDING = hashText("recording");
const AUDIO = new TextEncoder().encode("simulated audio"), OPERATOR_ACCESS = "simulated-catalog-token";
const status = (code: number): Answer => () => new Response("<html></html>", { status: code, headers: { "content-type": "text/html" } });
const code = (value: number): Answer => () => Response.json({ status: { code: value } });
const lost: Answer = () => { throw new Error("simulated_lost_answer"); };

/** One song at the gate, looked at once a minute as the cron does. Each option
 * may answer for the provider at that minute; without one it works. */
async function gate(t: TestContext, options: {
  upload?: When<Answer>; listing?: When<(files: Row[]) => Response>; check?: When<Answer>;
  /** What the community's own part of a send fails with. */
  community?: When<Error>;
  /** The run stops right after an upload's answer was saved. */
  stopAfterUploadAnswer?: boolean;
  /** The provider keeps this many files of an upload it does not acknowledge. */
  keeps?: number;
  /** The provider returns the marker's numbers as text. */
  asText?: boolean;
  /** The recording was deleted twice. The first deletion is a valid old marker. */
  repostAgain?: boolean;
  quotas?: { service: number; community: number };
} = {}) {
  const db = openSqliteD1(":memory:");
  t.after(() => db.close());
  await db.exec(readFileSync(new URL("../packages/recognition/schema.sql", import.meta.url), "utf8"));
  const d1 = db as unknown as D1Database, start = 1_800_000_000_000;
  let now = start, next = 1, stop = options.stopAfterUploadAnswer ?? false;
  const minute = () => (now - start) / 60_000, files: Row[] = [], sent = { uploads: [] as number[], checks: [] as number[] };
  const intent = acceptedIntent({
    schema: "pirate.recognition-accepted-intent/1", namespace: NAMESPACE, profileSha256: hashText("profile"),
    communityId: hashText("community"), communityOrigin: "https://community.example", configurationRevision: 1,
    jobId: "publication:sub", submissionId: "sub", inputHash: hashText("input"), authoritySha256: hashText("authority"),
    ownerAuthorizationSha256: hashText("owner"), creatorKey: `eip155:6343:0x${"11".repeat(20)}`, postId: hashText("post"),
    publicationRevision: 1, audioSha256: sha256(AUDIO), audioBytes: AUDIO.length, audioObjectKey: "staging/audio",
    audioRevision: 1, audioEtag: "etag", metadataSha256: hashText("metadata"), termsRevision: 1,
    termsSha256: hashText("terms"), allowsDerivatives: false, acceptedAt: 0,
  });
  await db.prepare("INSERT INTO shared_recognition_recordings(recording_id,namespace,creator_key,audio_sha256,audio_bytes,state) VALUES(?,?,?,?,?,'pending')")
    .bind(RECORDING, NAMESPACE, intent.creatorKey, intent.audioSha256, AUDIO.length).run();
  await db.prepare(`INSERT INTO shared_recognition_reservations(reservation_id,namespace,community_id,job_id,intent_json,intent_sha256,state,recording_id)
    VALUES(?,?,?,?,?,?,'enrollment_pending',?)`)
    .bind(reservationId(intent), NAMESPACE, intent.communityId, intent.jobId, canonical(intent), hashJson(intent), RECORDING).run();
  // An earlier song of the same audio has ended, so this one has a number.
  await db.prepare("INSERT INTO shared_recognition_events(recording_id,kind,evidence_json,created_at) VALUES(?,'deleted','{}',0)").bind(RECORDING).run();

  if (options.repostAgain)
    await db.prepare("INSERT INTO shared_recognition_events(recording_id,kind,evidence_json,created_at) VALUES(?,'deleted','{}',0)").bind(RECORDING).run();

  const store = new RecognitionStore(d1, NAMESPACE, () => now);
  const transport = { async request(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/v1/identify") {
      sent.checks.push(minute());
      const own = files.at(-1);
      return (options.check?.(minute()) ?? (() => Response.json({ status: { code: 0 }, metadata: { custom_files: [{ acrid: own!.acr_id }] } })))();
    }
    if (request.method === "POST") {
      sent.uploads.push(minute());
      const form = await request.formData(), answer = options.upload?.(minute());
      const marker = JSON.parse(String(form.get("user_defined"))) as Row;
      if (options.asText) for (const key of Object.keys(marker)) marker[key] = String(marker[key]);
      const keep = () => {
        const file: Row = { id: next, bucket_id: 123, title: String(form.get("title")), acr_id: `match-${next++}`, state: 1, user_defined: marker };
        files.push(file);
        return file;
      };
      if (!answer) return Response.json({ data: keep() });
      for (let n = 0; n < (options.keeps ?? 0); n++) keep();
      return answer();
    }
    assert.equal(request.method, "GET", "nothing is removed here");
    return options.listing?.(minute())?.(files) ?? Response.json({ data: files });
  } };
  const quota = recognitionEffectBudget(d1, NAMESPACE, options.quotas ?? { service: 2, community: 2 });
  const community = () => ofCommunity(() => {
    const error = options.community?.(minute());
    if (error) throw error;
  });
  const deps: Parameters<typeof advanceEnrollment>[2] = {
    catalog: acrCatalog({ namespace: NAMESPACE, origin: "https://api-v2.acrcloud.com", bucketId: "123", token: OPERATOR_ACCESS, transport,
      async received(kind, recording, receipt) {
        await store.receipt(recording, kind, receipt);
        if (kind === "upload" && stop) {
          stop = false;
          throw new Error("simulated_stop");
        }
      } }),
    readAudio: async () => AUDIO,
    authorizeUpload: async () => { await community(); return () => {}; },
    async authorizeEffect(effect, recording, operation, source) {
      await quota(effect, recording, operation, source?.communityId);
      if (effect !== "verify") return;
      await community();
      return () => {};
    },
    verify: catalogVerification({ credentials: { host: "identify-eu-west-1.acrcloud.com", accessKey: "fixture-key", accessSecret: "fixture-secret" }, transport,
      sample: async (p) => ({ bytes: AUDIO, sampleSha256: sha256(AUDIO), canonicalAudioSha256: p.audioSha256 }),
      received: (recording, receipt) => store.receipt(recording, "verify", receipt) }),
    recoverVerification: async (recording) => {
      const receipt = await store.verificationReceipt(recording);
      return receipt ? savedVerification(recording, receipt) : null;
    },
  };
  const state = async () => (await store.get(RECORDING))!.state;
  return {
    sent, files, state,
    /** Runs until this minute, or until the song is ready or has failed. */
    async until(end: number) {
      for (; minute() <= end && !["ready", "failed"].includes(await state()); now += 60_000)
        await advanceEnrollment(store, RECORDING, deps).catch(() => {});
      return minute();
    },
    charged: async () => (await db.prepare("SELECT count(DISTINCT operation_id) AS n FROM shared_recognition_quota_charges").first<{ n: number }>())!.n,
  };
}
type Gate = Awaited<ReturnType<typeof gate>>;
const during = <T,>(end: number, value: T): When<T> => (minute) => minute < end ? value : undefined;
/** Growing pauses, none above ten minutes and the minute of the cron. */
function paced(at: number[]) {
  const pauses = at.slice(1).map((minute, i) => minute - at[i]!);
  assert.ok(pauses.length > 10 && pauses[0]! >= 2.5 && pauses.every((p, i) => p <= 11 && (i === 0 || p >= pauses[i - 1]! - 1)), pauses.join(" "));
}
/** The service was at fault for five hours: nothing ended, and then it goes on. */
async function goesOn(s: Gate) {
  await s.until(5 * HOUR - 1);
  assert.ok(!["ready", "failed"].includes(await s.state()), await s.state());
  await s.until(5 * HOUR + 15);
  assert.equal(await s.state(), "ready");
  assert.equal(await s.charged(), 2, "one upload and one check, however often they were sent");
}
/** The file was never right: the song ends after its looks and its hour. */
async function ends(s: Gate, from = 0) {
  await s.until(from + 55);
  assert.notEqual(await s.state(), "failed");
  assert.ok(await s.until(from + 5 * HOUR) <= from + 70);
  assert.equal(await s.state(), "failed");
  assert.ok(await s.charged() <= 2);
}

const service = [401, 402, 403, 404, 405, 429, 408, 418, 500, 503];
for (const answer of service) test(`upload ${answer}: the service fails, the song waits and is then uploaded`, async (t) => {
  const s = await gate(t, { upload: during(5 * HOUR, status(answer)) });
  await goesOn(s);
  paced(s.sent.uploads);
});
for (const [name, answer] of [["no answer", lost], ["a web page", status(200)]] as const)
  test(`upload with ${name}: the service fails, the song waits and is then uploaded`, async (t) => {
    await goesOn(await gate(t, { upload: during(5 * HOUR, answer) }));
  });
for (const answer of [401, 429, 503]) test(`upload ${answer}, and a stop before the state changed: the saved answer is enough`, async (t) => {
  await goesOn(await gate(t, { upload: during(5 * HOUR, status(answer)), stopAfterUploadAnswer: true }));
});
for (const answer of [400, 411, 413, 415, 422, 409]) for (const stopped of [false, true])
  test(`upload ${answer}${stopped ? " and a stop" : ""}: this file is not taken, and is not sent again`, async (t) => {
    const s = await gate(t, { upload: () => status(answer), stopAfterUploadAnswer: stopped });
    await s.until(3);
    assert.deepEqual([await s.state(), s.sent.uploads.length], ["failed", 1]);
  });
test("upload without an answer that was stored: the file is found and nothing is sent again", async (t) => {
  const s = await gate(t, { upload: () => lost, keeps: 1 });
  await s.until(5);
  assert.deepEqual([await s.state(), s.sent.uploads.length], ["ready", 1]);
});
test("upload sent twice that left two files: one of them is used", async (t) => {
  const s = await gate(t, { upload: () => lost, keeps: 2, check: () => () => Response.json({ status: { code: 0 }, metadata: {
    custom_files: ["match-1", "match-2"].map((acrid) => ({ acrid, user_defined: { recording_id: RECORDING } })) } }) });
  await s.until(5);
  assert.deepEqual([await s.state(), s.sent.uploads.length], ["ready", 1]);
});

for (const [name, answer] of [...[401, 403, 429, 503].map((n) => [String(n), status(n)] as const), ["code 3003", code(3003)], ["code 3001", code(3001)],
  ["an unknown code", code(9999)], ["a web page", status(200)], ["no answer", lost]] as const)
  test(`check with ${name}: the service fails, the song waits and is then checked`, async (t) => {
    const s = await gate(t, { check: during(5 * HOUR, answer) });
    await goesOn(s);
    paced(s.sent.checks);
  });
for (const [name, answer] of [["code 1001", code(1001)], ["code 2004", code(2004)],
  ["code 0 that names nothing", () => Response.json({ status: { code: 0 }, metadata: {} })],
  ["code 0 that names only video sound", () => Response.json({ status: { code: 0 }, metadata: { custom_files: [{ acrid: "video", user_defined: { content_type: "video_audio" } }] } })],
  ["only an older file heard", () => Response.json({ status: { code: 0 }, metadata: { custom_files: [{ acrid: "older", user_defined: { recording_id: RECORDING } }] } })]] as const)
  test(`check with ${name}: this file is not heard, and the song ends after its hour`, async (t) => ends(await gate(t, { check: () => answer })));
test("check that hears another song: the song ends at once", async (t) => {
  const s = await gate(t, { check: () => () => Response.json({ status: { code: 0 }, metadata: { custom_files: [{ acrid: "another" }] } }) });
  await s.until(3);
  assert.equal(await s.state(), "failed");
});

for (const [name, answer] of [...[401, 404, 429, 503].map((n) => [String(n), status(n)] as const), ["a web page", status(200)], ["no answer", lost]] as const)
  for (const [when, from] of [["before the upload", 0], ["after it", 1]] as const)
    test(`listing with ${name} ${when}: the service fails and the song waits`, async (t) => {
      await goesOn(await gate(t, { listing: (minute) => minute >= from && minute < 5 * HOUR ? () => answer() : undefined }));
    });
const listed = (change: (file: Row) => Row) => (files: Row[]) => Response.json({ data: files.map(change) });
for (const [name, listing] of [
  ["without the file", () => Response.json({ data: [] })],
  ["with the file still processing", listed((file) => ({ ...file, state: 0 }))],
  ["with more than one page", () => Response.json({ data: [], next_page_url: "https://api-v2.acrcloud.com/next" })],
  ["with another file of that title", listed((file) => ({ ...file, id: 99, user_defined: {} }))],
  ["with the file under another match", listed((file) => ({ ...file, acr_id: "changed" }))],
] as const) for (const open of [false, true])
  test(`listing ${name}${open ? " while a check is open" : ""}: the song ends after its hour`, async (t) => {
    const from = open ? 2 : 1;
    await ends(await gate(t, { listing: (minute) => minute >= from ? listing : undefined, ...(open ? { check: () => lost } : {}) }), from);
  });
test("listing without a file that the provider says it took: the song ends after its hour", async (t) => {
  await ends(await gate(t, { stopAfterUploadAnswer: true, listing: () => () => Response.json({ data: [] }) }));
});
test("only looks at which the provider answers count, and a gap starts the hour again", async (t) => {
  // Fifty minutes without the file, then an outage, then again without it.
  const s = await gate(t, { listing: (minute) => minute < 1 ? undefined : minute > 50 && minute < 3 * HOUR ? () => status(503)() : () => Response.json({ data: [] }) });
  await s.until(3 * HOUR + 50);
  assert.equal(await s.state(), "processing");
  await s.until(4 * HOUR + 5);
  assert.equal(await s.state(), "failed");
});

for (const [name, check] of [["its upload", false], ["its first check", true], ["a repeated check", "repeated"]] as const) {
  const from = check === "repeated" ? 2 : check ? 1 : 0;
  const options = (until: number): Parameters<typeof gate>[1] => ({
    community: (minute) => minute >= from && minute < until ? new Error("simulated_community_unreachable") : undefined,
    ...(check === "repeated" ? { check: (minute: number) => minute < 2 ? lost : undefined } : {}),
  });
  test(`the song's own community stops ${name}: the song ends after its hour`, async (t) => {
    const s = await gate(t, options(Infinity));
    await ends(s, from + (check === "repeated" ? 2 : 0));
    assert.deepEqual([s.sent.uploads.length, s.sent.checks.length], [check ? 1 : 0, check === "repeated" ? 1 : 0]);
  });
  test(`the song's own community comes back before the hour is over, and ${name} is sent`, async (t) => {
    const s = await gate(t, options(from + 40));
    await s.until(from + 50);
    assert.equal(await s.state(), "ready");
  });
}

test("the community's own allowance is used up: its song ends after its hour", async (t) => {
  const s = await gate(t, { quotas: { service: 2, community: 1 } });
  await ends(s, 1);
  assert.deepEqual([s.sent.uploads.length, s.sent.checks.length], [1, 0]);
});
test("the allowance of the whole service is used up: no song ends", async (t) => {
  const s = await gate(t, { quotas: { service: 1, community: 1 } });
  await s.until(5 * HOUR);
  assert.equal(await s.state(), "processing");
});

test("a file is recognized by its enrollment number when the provider gives it back as text", async (t) => {
  const s = await gate(t, { upload: () => lost, keeps: 1, asText: true });
  await s.until(5);
  assert.deepEqual([await s.state(), s.sent.uploads.length], ["ready", 1]);
});

for (const enrollment of [0, "0"]) test(`an earlier enrollment (zero as ${typeof enrollment}) leaves the current upload absent`, async t => {
  const s = await gate(t, {
    upload: during(1, lost), keeps: 1,
    listing: () => listed(file => file.id === 1 ? { ...file, user_defined: { ...(file.user_defined as Row), enrollment } } : file),
  });
  await s.until(12);
  assert.deepEqual([await s.state(), s.sent.uploads, await s.charged()], ["ready", [0, 10], 2]);
});

test("a prior deletion of this recording leaves the current upload absent", async t => {
  const s = await gate(t, {
    repostAgain: true, upload: during(1, lost), keeps: 1,
    listing: () => listed(file => file.id === 1 ? { ...file, user_defined: { ...(file.user_defined as Row), enrollment: "1" } } : file),
  });
  await s.until(12);
  assert.deepEqual([await s.state(), s.sent.uploads, await s.charged()], ["ready", [0, 10], 2]);
});
