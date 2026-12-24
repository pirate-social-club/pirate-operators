import assert from "node:assert/strict";
import test from "node:test";
import { videoAdmissionProblem as danceProblem } from "../src/dance/source/platform/capture-failure.ts";
import { videoAdmissionProblem as postProblem } from "../src/media/reference/src/features/posts/video-submission/capture-failure.ts";
import { inspectVideoFile } from "../src/media/reference/src/features/posts/video-submission/capture.ts";

const validFacts = {
  container: "video/quicktime",
  hasVideo: true,
  hasAudio: true,
  videoCodec: "avc",
  audioCodec: "aac",
  width: 1080,
  height: 1920,
  averageFrameRate: 30,
  durationSeconds: 10,
  maxDurationSeconds: 60,
};

for (const [label, check] of [
  ["post video", postProblem],
  ["dance video", danceProblem],
] as const) {
  test(`${label}: codec refusal says what to do without codec names`, () => {
    assert.equal(
      check({ ...validFacts, videoCodec: "hevc" }),
      "This video’s format isn’t supported. Record it here or choose another.",
    );
  });

  test(`${label}: size refusal names only 1080p`, () => {
    assert.equal(
      check({ ...validFacts, width: 2160, height: 3840 }),
      "Choose a 1080p video or smaller.",
    );
  });
}

test("post video: a screen that cannot record does not offer it", () => {
  assert.equal(
    postProblem({ ...validFacts, videoCodec: "hevc", canRecord: false }),
    "This video’s format isn’t supported. Choose another.",
  );
});

test("post video: a file that is too large is not called the wrong kind, and the other way round", async () => {
  const file = (type: string, size: number) =>
    Object.defineProperty(new File(["x"], "clip", { type }), "size", { value: size });
  const MB = 1024 * 1024;
  await assert.rejects(inspectVideoFile(file("video/mp4", 33 * MB)), /too large.*32 MB/);
  await assert.rejects(inspectVideoFile(file("image/png", 1)), /Choose an MP4 or MOV video\.$/);
});
