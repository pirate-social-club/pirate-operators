// The launch composer accepts MP3 only. These tests pin files that are not MP3 with
// their correct length and SHA-256, so only a format check can refuse them.
//
// Ways this can fail, written before the code:
//  1. A pinned file that is not MP3 is labelled as MP3, and the release refuses it
//     only after all four approvals.
//  2. Only the mix is checked, and a stem in another format passes.
//  3. The command checks the format but the drive does not, or the other way round.
//  4. A file that only starts like an MP3 passes, or a file past the release's
//     one-hour limit does.
//  5. A wrong format is reported as a wrong pin, or a parser message reaches an event.
//  6. An ordinary MP3 with tags is refused, or its bytes change.
//
// The plan check, signature, command, probe and drive are the real ones. The bytes
// are synthetic. The joined and loopback runs in wizard-operator-launch.test.ts use
// valid synthetic MP3 bytes from the same fixture.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { runLaunchDrive, verifiedFiles } from "../harness/wizard-operator-launch-drive.ts";
import { readLaunchPlan } from "../harness/wizard-operator-launch-plan.ts";
import { parseLaunchInput, runOperatorLaunch } from "../harness/wizard-operator-launch.ts";
import { KEYS, ORIGIN, temporaryDirectory } from "./fixtures/wizard-operator-host.ts";
import {
  AUDIO,
  audioFiles,
  bundleFor,
  planBody,
  privateText,
  savedPlan,
  sha256,
  SITE,
  SONG,
  TRACKS,
  type Row,
} from "./fixtures/wizard-operator-launch.ts";

type Track = (typeof TRACKS)[number];

/** Complete frames of 72 ms each, one frame past an hour. */
function overAnHour() {
  const bytes = Buffer.alloc(50_001 * 72);
  for (let at = 0; at < bytes.length; at += 72) bytes.set([0xff, 0xe3, 0x18, 0], at);
  return bytes;
}
const NOT_ACCEPTED: Record<string, Buffer> = {
  "a WAV file": Buffer.concat([Buffer.from("RIFF\x24\x08\0\0WAVEfmt \x10\0\0\0", "latin1"), Buffer.alloc(2_048)]),
  "an MP4 file": Buffer.concat([Buffer.from("\0\0\0\x18ftypM4A ", "latin1"), Buffer.alloc(2_048)]),
  "an MP3 cut inside its last frame": AUDIO.mix.subarray(0, -1),
  "an MP3 followed by other data": Buffer.concat([AUDIO.mix, Buffer.from("other data")]),
  "an MP3 of more than an hour": overAnHour(),
};

/** A reviewed plan that pins exactly these bytes for one track, and the files themselves. */
async function pinned(t: TestContext, track: Track, bytes: Buffer) {
  const song = { ...SONG, files: { ...SONG.files, [track]: { bytes: bytes.byteLength, sha256: sha256(bytes) } } };
  const { path, approval } = await savedPlan(t, planBody({ song }));
  return { plan: await readLaunchPlan(path, approval), files: await audioFiles(t, { [track]: bytes }) };
}

test("a pinned file that is not a whole MP3 is refused for each track before a profile, window or question exists", async (t) => {
  for (const track of TRACKS) {
    for (const [label, bytes] of Object.entries(NOT_ACCEPTED)) {
      const { plan, files } = await pinned(t, track, bytes);
      const directory = await temporaryDirectory(t);
      const preflightBundle = await privateText(directory, "bundle.json", bundleFor(ORIGIN));
      const input = parseLaunchInput(JSON.stringify({ setup: { ...KEYS, handoffDirectory: directory }, files, preflightBundle,
        tester: "on_hold" }), plan);
      const events: Row[] = [];
      let started = 0;
      const unexpected = async (): Promise<never> => {
        started++;
        throw Error("nothing may start");
      };
      const code = await runOperatorLaunch({ origin: ORIGIN, plan, input, disposed: new Promise(() => {}),
        makeProfile: unexpected, launch: unexpected, emit: (event) => { events.push(event); } });
      assert.equal(code, 3, `${track}: ${label}`);
      assert.deepEqual(events, [{ event: "blocked", step: "startup", reason: "song_files_not_mp3" }], `${track}: ${label}`);
      assert.equal(started, 0);
      assert.deepEqual((await readdir(directory)).sort(), ["bundle.json", "preflight-bundle.json"], "no question may be recorded");
    }
  }
});

test("the drive refuses the same files for each track before it asks, reads the page or clicks", async (t) => {
  for (const track of TRACKS) {
    for (const [label, bytes] of Object.entries(NOT_ACCEPTED)) {
      const { plan, files } = await pinned(t, track, bytes);
      // Creating a locator is lazy. The stub has no methods to read or act on the page.
      const emitter = { on() {}, off() {} };
      const page = { ...emitter, context: () => emitter, locator: () => ({}) } as any;
      let asked = 0;
      const human = { ask: async () => {
        asked++;
        return { stop: true as const };
      } };
      const result = await runLaunchDrive({ origin: SITE, song: plan.song, page, human, files,
        evidenceDirectory: await temporaryDirectory(t) });
      assert.deepEqual([result.outcome, result.code, result.actions, asked],
        ["stopped", "file_not_mp3", { post: "not_attempted" }, 0], `${track}: ${label}`);
      const evidence = (await readFile(result.evidencePath, "utf8")).trim().split("\n").map((line) => JSON.parse(line).event);
      assert.deepEqual(evidence, ["stopped:file_not_mp3"]);
    }
  }
});

test("a pinned MP3 with ordinary tags is accepted for each track and keeps its exact bytes", async (t) => {
  for (const track of TRACKS) {
    // An ID3v2 tag with ten bytes of content, the frames, and an ID3v1 tag.
    const tagged = Buffer.concat([Buffer.from("ID3\x04\0\0\0\0\0\x0a", "latin1"), Buffer.alloc(10), AUDIO[track],
      Buffer.from("TAG".padEnd(128, "\0"), "latin1")]);
    for (const bytes of [AUDIO[track], tagged]) {
      const { plan, files } = await pinned(t, track, bytes);
      const { name, mimeType, buffer } = (await verifiedFiles(plan.song, files))[track];
      assert.deepEqual([name, mimeType], [`launch-${track}.mp3`, "audio/mpeg"]);
      assert(buffer.equals(bytes));
    }
  }
});
