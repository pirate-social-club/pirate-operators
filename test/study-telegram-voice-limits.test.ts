// Behavioral integration checks for Study and Telegram real-file duration
// verification. Uses real checked-in samples, real ffmpeg-encoded recordings
// matching Chrome, Firefox, Safari and Telegram container formats, and crafted
// over-length or unreadable payloads.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import { Effect } from "effect";
import { makeStudyService, readStudyAudio } from "../services/study-spoken.ts";
import { selectionOf, type StudyLine } from "../packages/study/contracts.ts";
import { telegramApi } from "../services/telegram-api.ts";
import type { TelegramStudyWork } from "../packages/telegram/work.ts";
import { actor } from "./telegram-fixture.ts";
import { botFixture } from "./telegram-bot-fixture.ts";
import {
  fixtureMp4Aac,
  fixtureOggOpus,
  fixtureWebmOpus,
} from "./fixtures/study-audio.ts";

const execFileAsync = promisify(execFile);

const line: StudyLine = {
  chainId: 6343,
  postsContract: `0x${"2".repeat(40)}`,
  communityId: `0x${"a".repeat(64)}`,
  postId: `0x${"b".repeat(64)}`,
  lineId: `0x${"c".repeat(64)}`,
  lyricRevision: 1,
  lineVersion: 1,
  text: "Hold me close",
  language: "en",
  manifestDigest: `0x${"d".repeat(64)}`,
};
const owner = { accountId: "voice-limit-learner", communityId: line.communityId };

async function ffmpegSample(
  dir: string,
  name: string,
  args: string[],
): Promise<Uint8Array<ArrayBuffer>> {
  const out = join(dir, name);
  await execFileAsync("ffmpeg", ["-v", "error", "-y", ...args, out], {
    timeout: 30_000,
  });
  const buf = await readFile(out);
  const copy = new Uint8Array(new ArrayBuffer(buf.byteLength));
  copy.set(buf);
  return copy;
}

function studyRequest(
  body: Uint8Array,
  contentType: string,
  declaredDurationMs?: number,
) {
  const headers: Record<string, string> = { "content-type": contentType };
  if (declaredDurationMs !== undefined)
    headers["x-study-duration-ms"] = String(declaredDurationMs);
  return new Request("https://study.example/audio", {
    method: "PUT",
    headers,
    body: new Uint8Array(body),
  });
}

async function studyServiceFixture() {
  const mf = new Miniflare({
    modules: true,
    script:
      "export default {fetch(){return new Response('study voice limit fixture')}}",
    compatibilityDate: "2026-08-06",
    d1Databases: { DB: "study-voice-limits" },
  });
  const db = await mf.getD1Database("DB");
  const sql = await readFile(
    new URL("../packages/study/schema.sql", import.meta.url),
    "utf8",
  );
  await db.batch(
    sql
      .replace(/--[^\n]*/g, "")
      .split(";")
      .filter((s) => s.trim())
      .map((s) => db.prepare(s)),
  );
  let calls = 0;
  const service = makeStudyService({
    db,
    resolveLine: async () => line,
    now: () => 1793894400000,
    transcriber: {
      providerRetention: "stored",
      transcribe: async () => {
        calls++;
        return { text: line.text, language: "en" };
      },
    },
  });
  return { service, calls: () => calls, dispose: () => mf.dispose() };
}

test("real recordings across WebM, streaming WebM, Ogg Opus, standard and fragmented MP4 AAC, and WAV are measured from file bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirate-voice-samples-"));
  try {
    // Exact ffmpeg recipes used by repository integration tests plus Safari fMP4 and live WebM.
    const ogg2s = await ffmpegSample(dir, "telegram-2s.ogg", [
      "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=2",
      "-ac", "1", "-c:a", "libopus", "-b:a", "24k",
    ]);
    const webm1s = await ffmpegSample(dir, "chrome-1s.webm", [
      "-f", "lavfi", "-i", "sine=frequency=550:sample_rate=48000:duration=1",
      "-ac", "1", "-c:a", "libopus", "-b:a", "48k",
    ]);
    const webmLive2s = await ffmpegSample(dir, "chrome-live-2s.webm", [
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
      "-ac", "1", "-c:a", "libopus", "-b:a", "32k", "-f", "webm", "-live", "1",
    ]);
    const mp4Std2s = await ffmpegSample(dir, "safari-std-2s.mp4", [
      "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=2",
      "-ac", "1", "-c:a", "aac", "-b:a", "48k", "-movflags", "+faststart",
    ]);
    const mp4Frag2s = await ffmpegSample(dir, "safari-frag-2s.mp4", [
      "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=2",
      "-ac", "1", "-c:a", "aac", "-b:a", "48k",
      "-movflags", "frag_keyframe+empty_moov+default_base_moof",
    ]);
    const repoMp4 = new Uint8Array(
      await readFile("apps/web/test/dance-fixtures/paper-neutral-avc-aac.mp4"),
    );
    const repoWav = new Uint8Array(
      await readFile("apps/web/.storybook/public/storybook/silence.wav"),
    );

    const cases: readonly [string, Uint8Array, string, number, number][] = [
      ["telegram/firefox ogg", ogg2s, "audio/ogg; codecs=opus", 1900, 2100],
      ["chrome/firefox webm 1s", webm1s, "audio/webm; codecs=opus", 1000, 1100],
      ["chrome streaming live webm", webmLive2s, "audio/webm", 1900, 2100],
      ["safari-format standard mp4", mp4Std2s, "audio/mp4", 1900, 2100],
      ["safari-format fragmented mp4", mp4Frag2s, "audio/mp4", 1900, 2100],
      ["repo mp4 fixture", repoMp4, "audio/mp4", 8300, 8600],
      ["repo wav fixture", repoWav, "audio/wav", 1000, 1000],
    ];
    for (const [label, bytes, contentType, minMs, maxMs] of cases) {
      // Even when the sender omits or falsifies x-study-duration-ms, the file's real length is used.
      for (const declared of [undefined, 10, 999_999]) {
        const read = await readStudyAudio(studyRequest(bytes, contentType, declared));
        assert.ok(
          read.durationMs >= minMs && read.durationMs <= maxMs,
          `${label} (declared=${declared}): got ${read.durationMs}ms, expected ${minMs}..${maxMs}ms`,
        );
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Study refuses over-length, under-length, spoofed-metadata and unreadable recordings before calling speech", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirate-voice-refuse-"));
  const f = await studyServiceFixture();
  try {
    const ogg65s = await ffmpegSample(dir, "long-65s.ogg", [
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "65",
      "-c:a", "libopus", "-b:a", "6k",
    ]);
    const webm65s = await ffmpegSample(dir, "long-65s.webm", [
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "65",
      "-c:a", "libopus", "-b:a", "6k",
    ]);
    const mp465s = await ffmpegSample(dir, "long-65s.mp4", [
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "65",
      "-c:a", "aac", "-b:a", "16k",
    ]);
    const oggShort = await ffmpegSample(dir, "short-500ms.ogg", [
      "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=0.5",
      "-ac", "1", "-c:a", "libopus", "-b:a", "24k",
    ]);
    const repoShortMp4 = new Uint8Array(
      await readFile("apps/web/test/dance-fixtures/capture-preroll-avc-aac.mp4"),
    );

    const tooLong: readonly [string, Uint8Array, string][] = [
      ["real 65s ogg", ogg65s, "audio/ogg"],
      ["real 65s webm", webm65s, "audio/webm"],
      ["real 65s mp4", mp465s, "audio/mp4"],
      [
        "ogg with spoofed 1s granule and 5m packets",
        fixtureOggOpus(300_000, 1, { spoofGranule: 48_000n }),
        "audio/ogg",
      ],
      [
        "concatenated ogg streams totaling 80s",
        (() => {
          const part = fixtureOggOpus(2_000, 1);
          const out = new Uint8Array(part.length * 40);
          for (let i = 0; i < 40; i++) out.set(part, i * part.length);
          return out;
        })(),
        "audio/ogg",
      ],
      [
        "webm with spoofed 1s header and zero-timestamp 5m packets",
        fixtureWebmOpus(300_000, 1, {
          headerDurationMs: 1_000,
          zeroTimestamps: true,
        }),
        "audio/webm",
      ],
      [
        "webm with EBML-laced 5m packets and 1s header",
        fixtureWebmOpus(300_000, 1, {
          headerDurationMs: 1_000,
          lacing: "ebml",
        }),
        "audio/webm",
      ],
      [
        "webm with huge codecDelay trying to hide 5m packets",
        fixtureWebmOpus(300_000, 1, {
          headerDurationMs: 1_000,
          zeroTimestamps: true,
          codecDelayNs: 299_000_000_000,
        }),
        "audio/webm",
      ],
      [
        "mp4 with spoofed mvhd/mdhd/stts delta hiding 85s of AAC frames",
        fixtureMp4Aac({
          frameCount: 4_000,
          sampleDelta: 1,
          sampleRate: 48_000,
          mvhdMs: 1_000,
          mdhdMs: 1_000,
        }),
        "audio/mp4",
      ],
      [
        "mp4 with 2s audio and 120s edit list",
        fixtureMp4Aac({
          frameCount: 100,
          sampleDelta: 1024,
          sampleRate: 48_000,
          mvhdMs: 2_133,
          mdhdMs: 2_133,
          elstMs: 120_000,
        }),
        "audio/mp4",
      ],
    ];

    let reqSeq = 0;
    for (const [label, bytes, type] of tooLong) {
      assert.ok(bytes.byteLength <= 524_288, `${label} must fit within 512 KiB`);
      const attempt = await f.service.open(
        owner,
        `voice-limit-long-${++reqSeq}-pad`,
        selectionOf(line),
      );
      await assert.rejects(
        Effect.runPromise(
          f.service.submit(owner, attempt.attemptId, studyRequest(bytes, type, 5_000)),
        ),
        /study_recording_too_long/,
        label,
      );
    }

    const tooShort: readonly [string, Uint8Array, string][] = [
      ["real 500ms ogg", oggShort, "audio/ogg"],
      ["real 121ms repo mp4", repoShortMp4, "audio/mp4"],
      ["500ms webm", fixtureWebmOpus(500, 1), "audio/webm"],
    ];
    for (const [label, bytes, type] of tooShort) {
      const attempt = await f.service.open(
        owner,
        `voice-limit-short-${++reqSeq}-pad`,
        selectionOf(line),
      );
      await assert.rejects(
        Effect.runPromise(
          f.service.submit(owner, attempt.attemptId, studyRequest(bytes, type, 5_000)),
        ),
        /study_recording_too_short/,
        label,
      );
    }

    const unreadable: readonly [string, Uint8Array, string][] = [
      ["webm magic stub only", new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 1]), "audio/webm"],
      ["ogg magic stub only", new Uint8Array([79, 103, 103, 83, 0, 0, 0, 0, 0, 0, 0, 1]), "audio/ogg"],
      ["mp4 ftyp stub only", new TextEncoder().encode("\x00\x00\x00\x10ftypisom\x00\x00\x02\x00"), "audio/mp4"],
      ["wav header stub only", new TextEncoder().encode("RIFF\x24\x00\x00\x00WAVEfmt "), "audio/wav"],
      ["truncated real ogg", oggShort.subarray(0, 40), "audio/ogg"],
    ];
    for (const [label, bytes, type] of unreadable) {
      const attempt = await f.service.open(
        owner,
        `voice-limit-bad-${++reqSeq}-pad`,
        selectionOf(line),
      );
      await assert.rejects(
        Effect.runPromise(
          f.service.submit(owner, attempt.attemptId, studyRequest(bytes, type, 5_000)),
        ),
        /invalid_study_audio/,
        label,
      );
    }

    assert.equal(f.calls(), 0);
  } finally {
    await f.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Telegram bot refuses over-length, spoofed and unreadable voice notes with the existing bad-recording message and zero speech units", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pirate-tg-voice-limits-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const validOgg = await ffmpegSample(dir, "valid-2s.ogg", [
    "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=2",
    "-ac", "1", "-c:a", "libopus", "-b:a", "24k",
  ]);
  const longOgg = await ffmpegSample(dir, "long-65s.ogg", [
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "65",
    "-c:a", "libopus", "-b:a", "6k",
  ]);
  const spoofedOgg = fixtureOggOpus(300_000, 1, { spoofGranule: 48_000n });
  const stubOgg = new Uint8Array([79, 103, 103, 83, 0, 0, 0, 0, 0, 0, 0, 1]);

  const f = await botFixture();
  t.after(f.dispose);
  let payload: Uint8Array = stubOgg;
  const token = `${actor.botId}:${"T".repeat(35)}`;
  f.files.read = telegramApi(
    {
      botId: actor.botId,
      botToken: token,
      communityOrigin: "https://community.example",
    },
    async (input) => {
      if (String(input).includes("/file/"))
        return new Response(new Uint8Array(payload));
      return Response.json({ ok: true, result: { file_path: "voice/answer.oga" } });
    },
  ).read as typeof f.files.read;

  await f.choose();
  const unitsUsed = () =>
    f.store
      .entries<number>("trial-quota:")
      .reduce((sum, row) => sum + row.value, 0);
  const badMessageCount = () =>
    f.sent.filter(
      ({ message }) =>
        message.kind === "text" &&
        message.text ===
          "I couldn’t open that recording. It didn’t count. Please record the line again.",
    ).length;

  for (const [index, bad] of [longOgg, spoofedOgg, stubOgg].entries()) {
    payload = bad;
    await f.answer();
    const jobs = f.store
      .entries<TelegramStudyWork>("speech-job:")
      .map((row) => row.value);
    assert.equal(jobs.length, index + 1);
    assert.ok(
      jobs.every(
        (job) =>
          job.state === "applied" &&
          job.failure === "telegram_recording_unreadable",
      ),
      JSON.stringify(jobs),
    );
    assert.equal(badMessageCount(), index + 1);
    assert.equal(unitsUsed(), 0);
    assert.equal(f.speechCalls(), 0);
  }

  // After those refusals, a real 2-second Telegram voice recording succeeds on the same lesson.
  payload = validOgg;
  await f.answer();
  assert.equal(f.speechCalls(), 1);
  assert.equal(unitsUsed(), 1);
  assert.equal(f.study.session(actor).view.progress.resolved, 1);
});
