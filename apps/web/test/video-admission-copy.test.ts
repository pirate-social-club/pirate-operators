import assert from "node:assert/strict";
import test from "node:test";
import { videoAdmissionProblem as danceProblem } from "../src/dance/source/platform/capture-failure.ts";
import { videoAdmissionProblem as postProblem } from "../src/media/reference/src/features/posts/video-submission/capture-failure.ts";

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
  test(`${label}: codec refusal never says 'recorded on a phone' and gives terse guidance`, () => {
    const hevc = check({ ...validFacts, videoCodec: "hevc" });
    assert.equal(hevc, "Unsupported video format. Use an H.264 MP4 or MOV.");
    assert.doesNotMatch(hevc ?? "", /recorded on a phone/i);
  });

  test(`${label}: size refusal never says 'recorded on a phone' and gives terse guidance`, () => {
    const fourK = check({ ...validFacts, width: 2160, height: 3840 });
    assert.equal(fourK, "Video is too large. Choose 1080p or smaller (up to 1920 px).");
    assert.doesNotMatch(fourK ?? "", /recorded on a phone/i);
  });
}
