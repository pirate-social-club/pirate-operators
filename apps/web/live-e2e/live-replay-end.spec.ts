import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { origin, serveCommunity } from "./community-fixture.ts";

type Sound = "opus" | "aac";

/** `resumed` is the sound of the second part, which can come from another browser. */
async function replayFiles(page: Page, fractionalStart = false, resumed: Sound = "opus") {
  // Give WebCodecs a secure, empty document before loading the real watch page.
  await page.route(origin + "/encode", route => route.fulfill({ contentType: "text/html", body: "<canvas width=160 height=96></canvas>" }));
  await page.goto(origin + "/encode");
  await page.addScriptTag({ path: "node_modules/mediabunny/dist/bundles/mediabunny.cjs" });
  const encoded = await page.evaluate(async ({ fractionalStart, resumed }) => {
    const mb = (window as Window & typeof globalThis & { Mediabunny: typeof import("mediabunny") }).Mediabunny;
    const files: Record<string, number[]> = {};
    const ctx = document.querySelector("canvas")!.getContext("2d")!;
    async function section(id: number, seconds: number, packets: number, sound: Sound) {
      // This camera start falls between whole microseconds on the 57,600 Hz video clock.
      const epoch = fractionalStart ? 1_797_823_366.556 : 1_797_000_000 + id * 30;
      const audioStart = fractionalStart ? epoch + 0.030 : epoch;
      const output = new mb.Output({
        target: new mb.PathedTarget("master.m3u8", ({ path }) => new mb.BufferTarget({
          onFinalize(buffer) { files[path] = Array.from(new Uint8Array(buffer)); },
        })),
        format: new mb.HlsOutputFormat({
          segmentFormat: new mb.CmafOutputFormat({ minimumFragmentDuration: 1 }),
          targetDuration: 2, live: true,
          getPlaylistPath: () => "live.m3u8",
          getInitPath: () => `init-${id}.m4s`,
          getSegmentPath: ({ n }) => `segment-${id}-${n}.m4s`,
        }),
      });
      const video = new mb.CanvasSource(ctx.canvas, { codec: "avc", bitrate: 100_000, keyFrameInterval: 2, latencyMode: "realtime" });
      const audio = new mb.EncodedAudioPacketSource(sound);
      output.addVideoTrack(video, { isRelativeToUnixEpoch: true });
      output.addAudioTrack(audio, { isRelativeToUnixEpoch: true });
      await output.start();
      // One packet of silence: 20 ms of Opus, or 1,024 samples of AAC-LC.
      const { silence, span, decoderConfig } = sound === "opus"
        ? { silence: Uint8Array.of(0xf8, 0xff, 0xfe), span: 0.02,
            decoderConfig: { codec: "opus", sampleRate: 48000, numberOfChannels: 1 } }
        : { silence: Uint8Array.of(0x00, 0xc8, 0x00, 0x80, 0x23, 0x80), span: 1024 / 48000,
            decoderConfig: { codec: "mp4a.40.2", sampleRate: 48000, numberOfChannels: 1, description: Uint8Array.of(0x11, 0x88) } };
      let j = 0;
      for (let i = 0; i < seconds * 30; i++) {
        ctx.fillStyle = `hsl(${i} 100% 50%)`;
        ctx.fillRect(0, 0, 160, 96);
        await video.add(epoch + i / 30, 1 / 30);
        while (j < packets && j * span < (i + 1) / 30)
          await audio.add(new mb.EncodedPacket(silence, "key", audioStart + j++ * span, span), { decoderConfig });
      }
      await output.finalize();
      return new TextDecoder().decode(Uint8Array.from(files["live.m3u8"]!));
    }
    const first = await section(0, 4, 198, "opus");
    if (fractionalStart) return files;
    const last = await section(1, 6.5, resumed === "opus" ? 325 : 304, resumed);
    const joined = first.replace("#EXT-X-ENDLIST", "#EXT-X-DISCONTINUITY\n") + last.slice(last.indexOf("#EXT-X-MAP"));
    files["live.m3u8"] = Array.from(new TextEncoder().encode(joined));
    return files;
  }, { fractionalStart, resumed });
  return new Map(Object.entries(encoded).map(([path, body]) => [path, Buffer.from(body)]));
}

test("replay presents the opening keyframe when the camera starts between clock ticks", async ({ page }) => {
  const files = await replayFiles(page, true);
  const { liveStore } = await serveCommunity(page);
  const id = randomUUID(), postId = "0x" + "a".repeat(64), now = Date.now();
  liveStore.broadcasts.set(id, {
    id, postId, setupId: randomUUID(), title: "Opening frame", state: "ended",
    startedAtMs: now - 4_000, endedAtMs: now, replayUntilMs: now + 60_000, files,
  });
  liveStore.broadcastsByPost.set(postId, id);
  await page.addInitScript(() => {
    document.addEventListener("loadstart", event => {
      const video = event.target;
      if (!(video instanceof HTMLVideoElement)) return;
      video.requestVideoFrameCallback((_, frame) => {
        video.dataset.firstPicture ??= String(frame.mediaTime);
      });
    }, true);
  });
  await page.goto(origin + "/posts/fixture-live-aaaaaaaa/");
  const video = page.locator('[aria-label="Watch replay"] video');
  await expect(video).toHaveAttribute("data-first-picture", /.+/);
  const first = Number(await video.getAttribute("data-first-picture"));
  await test.info().attach("first-picture", { body: JSON.stringify({ first }), contentType: "application/json" });
  expect(first).toBeLessThan(1 / 30);
});

for (const resumed of ["opus", "aac"] as const) test(`replay ends naturally when Opus stops 40 ms before a discontinuity and ${resumed} follows`, async ({ page }) => {
  const files = await replayFiles(page, false, resumed);
  const { liveStore } = await serveCommunity(page);
  const id = randomUUID(), postId = "0x" + "a".repeat(64), now = Date.now();
  liveStore.broadcasts.set(id, {
    id, postId, setupId: randomUUID(), title: "Resumed replay", state: "ended",
    startedAtMs: now - 40_000, endedAtMs: now, replayUntilMs: now + 60_000, files,
  });
  liveStore.broadcastsByPost.set(postId, id);
  await page.goto(origin + "/posts/fixture-live-aaaaaaaa/");
  const result = await page.locator('[aria-label="Watch replay"] video').evaluate(async (video: HTMLVideoElement) => {
    const frames = new Set<number>();
    let gap = 0, lastFrame = 0;
    const observe: VideoFrameRequestCallback = (_, frame) => {
      lastFrame = frame.mediaTime;
      frames.add(Math.floor(lastFrame));
      if (video.buffered.length === 2) gap = video.buffered.start(1) - video.buffered.end(0);
      video.requestVideoFrameCallback(observe);
    };
    video.requestVideoFrameCallback(observe);
    const trusted = await new Promise<boolean>(resolve => {
      video.addEventListener("ended", event => resolve(event.isTrusted), { once: true });
      setTimeout(() => resolve(false), 18_000);
    });
    return { gap, lastFrame, frames: [...frames], time: video.currentTime, ended: video.ended, trusted };
  });
  await test.info().attach("playback", { body: JSON.stringify(result), contentType: "application/json" });
  expect(result.gap).toBeCloseTo(0.04, 2);
  expect(result.lastFrame).toBeGreaterThan(10.35);
  expect(result.frames).toEqual(expect.arrayContaining([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
  expect(result.time).toBeCloseTo(10.5, 1);
  expect(result, JSON.stringify(result)).toMatchObject({ ended: true, trusted: true });
});
