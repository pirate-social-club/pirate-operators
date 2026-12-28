import { expect, type Page } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { MEDIA_VERSION } from "../../../../packages/community-media/contracts.ts";
import { catalogAudioPath, catalogPostId as postId, ownerAuthorId as authorId, policy, wav } from "../community-fixture.ts";
import { fixtureOwner } from "../account-fixture.ts";
import { openingAnswer } from "../capabilities-fixture.ts";

export const title = "Night crossing";
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

// A real AVC file with silent AAC. Generate it before opening the packed page.
export async function clip(page: Page, host: string) {
  await page.route(host + "/encode", route => route.fulfill({ contentType: "text/html", body: "<canvas width=360 height=640></canvas>" }));
  await page.goto(host + "/encode");
  await page.addScriptTag({ path: "node_modules/mediabunny/dist/bundles/mediabunny.cjs" });
  return Buffer.from(await page.evaluate(async () => {
    const mb = (window as Window & typeof globalThis & { Mediabunny: typeof import("mediabunny") }).Mediabunny;
    const ctx = document.querySelector("canvas")!.getContext("2d")!;
    const target = new mb.BufferTarget();
    const output = new mb.Output({ target, format: new mb.Mp4OutputFormat() });
    const video = new mb.CanvasSource(ctx.canvas, { codec: "avc", bitrate: 150000, latencyMode: "realtime" });
    const audio = new mb.EncodedAudioPacketSource("aac");
    output.addVideoTrack(video);
    output.addAudioTrack(audio);
    await output.start();
    const span = 1024 / 48000, decoderConfig = { codec: "mp4a.40.2", sampleRate: 48000,
      numberOfChannels: 1, description: Uint8Array.of(0x11, 0x88) };
    let j = 0;
    for (let i = 0; i < 120; i++) {
      ctx.fillStyle = "hsl(" + i + " 100% 50%)";
      ctx.fillRect(0, 0, 360, 640);
      await video.add(i / 30, 1 / 30);
      while (j * span < (i + 1) / 30)
        await audio.add(new mb.EncodedPacket(Uint8Array.of(0, 200, 0, 128, 35, 128), "key", j++ * span, span), { decoderConfig });
    }
    await output.finalize();
    return Array.from(new Uint8Array(target.buffer!));
  }));
}

export async function posting(page: Page, host: string, origin: string, canonicalOrigin: string, communityId: string, video: boolean) {
  const accountId = randomUUID(), id = randomUUID(), jobId = "publication:" + id;
  const authority = "0x" + "a".repeat(64), token = "1".repeat(64), songKey = "0x" + "b".repeat(64);
  const owner = fixtureOwner(communityId, accountId, authorId);
  const scope = JSON.stringify([host, communityId, canonicalOrigin, 2, authority]);
  await page.addInitScript(({ scope, token }) => {
    sessionStorage.setItem("pirate.named-member.scope", JSON.stringify({ scope, until: Date.now() + 3600000 }));
    sessionStorage.setItem("pirate.named-member.token", token);
  }, { scope, token });
  // Lose the first successful cover body after the browser saw its headers.
  await page.addInitScript(() => {
    const send = window.fetch.bind(window);
    let lost = false;
    window.fetch = async (input, options) => {
      const reply = await send(input, options);
      if (!lost && reply.ok && options?.method === "PUT" && reply.url.endsWith("/artwork")) {
        lost = true;
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"artwork":'));
            setTimeout(() => controller.error(new TypeError("connection lost")), 10);
          },
        }), { headers: reply.headers, status: reply.status });
      }
      return reply;
    };
  });
  const coverParts: string[] = [], audioParts: string[] = [];
  let revision = "initial", coverRequest = "";
  const calls: string[] = [], stems = new Map<string, { state: string }>();
  const transactionHash = "0x" + "5".repeat(64), durationSamples = 3800 * 48;
  const manifest = { schema: "pirate.community-post/3", postId, authorId, title, language: "en", rating: "general",
    declarationSource: "operator_declared", automatedContent: "deferred" };
  let audio: Buffer = Buffer.concat([wav(), Buffer.alloc(89600)]), cover: Buffer | undefined, movie: Buffer | undefined;
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.writeUInt32LE(audio.length - 44, 40);
  let artist = "", published = video, expectedAudio = "", uploaded = false, attempt = 0;
  const engagement = "posts/" + postId + "/engagement";
  const playbackUrl = "/api/media/" + id + "/playback";
  await page.route("**/*", async route => {
    const req = route.request(), method = req.method(), url = new URL(req.url()), path = url.pathname;
    const h = await req.allHeaders();
    if (url.origin !== origin) return route.fallback();
    const headers = { "access-control-allow-origin": host, "cache-control": "no-store" };
    const json = (json: object, status = 200) => route.fulfill({ headers, json, status });
    // This posting fixture has no discussion service.
    const noDiscussion = () => {
      expect(method).toBe("GET");
      expect(req.url()).toBe(origin + path);
      expect(req.postDataBuffer()).toBeNull();
      expect(h.origin).toBe(host);
      expect(h["x-csrf-token"]).toBeUndefined();
      expect(h["x-media-account"]).toBeUndefined();
      return json({}, 404);
    };
    expect(h.cookie || h.referer).toBeFalsy();
    if (!path.startsWith("/api/named/")) {
      expect(h.authorization).toBeUndefined();
      if (path === "/api/public/" + engagement) return noDiscussion();
      if (path === "/.well-known/pirate-client.json") return json({ schema: "pirate.community-client-config/1",
        communityId, canonicalOrigin, defaultLanguage: "en", publicVideo: video,
        memberAccess: { authority, generation: 2, origins: [host] } });
      if (path.startsWith("/api/capabilities")) {
        const full = { schema: "pirate.community-capabilities/1", policyVersion: policy, signIn: true,
          creatorConnection: false, membership: false, upload: true, publication: true,
          publicVideo: video, publicVideoPublishing: video };
        return json(path.endsWith("/opening") ? openingAnswer(full) : full);
      }
      const post = { manifest, transactionHash, audioUrl: catalogAudioPath, postUrl: "/#song-" + postId,
        lyricsText: "Across the water", artist, ...(cover && { artworkUrl: catalogAudioPath.replace("audio", "artwork") }) };
      if (path === "/api/feed") return json({ schema: "pirate.community-feed/1", communityId, posts: published ? [post] : [] });
      if (path === "/api/public/authors") return json({ schema: "pirate.community-profile-list/1", communityId, profiles: [owner.profile] });
      if (path.endsWith("/proof")) return json({ schema: "pirate.community-publication-proof/1", transactionHash,
        post: { ...manifest, communityId, revision: 1, media: [{ role: "audio", sha256: "0x" + digest(audio), byteLength: audio.length }] } });
      if (path === catalogAudioPath) return route.fulfill({ headers, body: audio, contentType: video ? "audio/wav" : "audio/mpeg" });
      if (cover && path.endsWith("/artwork")) return route.fulfill({ headers, body: cover, contentType: "image/jpeg" });
      if (path === "/api/media/feed") return json({ version: MEDIA_VERSION, cursor: null,
        items: movie ? [{ id, songKey, songRevision: 1, title, readyAt: Date.now(), playbackUrl, durationMs: 3800 }] : [] });
      if (movie && path === playbackUrl) return route.fulfill({ headers, body: movie, contentType: "video/mp4" });
      return route.fallback();
    }
    expect(h.origin).toBe(host);
    expect(h.authorization).toBe("Bearer " + token);
    expect(h["x-csrf-token"]).toBeUndefined();
    if (path === "/api/named/session") return json({ authenticated: true, csrf: "", communityId, generation: 2,
      expiresInMs: 3600000, expiresAt: Date.now() + 3600000, mossAddress: "0x" + "2".repeat(40), authorId,
      publisher: true, publicResults: "unavailable", creator: null, pendingConnection: null });
    expect(path).toMatch(/^\/api\/named\/actions\//);
    const action = path.slice("/api/named/actions/".length);
    calls.push(method + " " + action);
    console.log("Member action", method, action);
    if (action === engagement) return noDiscussion();
    if (action === "profile/owner") return json(owner);
    if (action === "notifications") {
      expect(method).toBe("GET");
      expect(url.search).toBe("");
      expect(h["x-media-account"]).toBeUndefined();
      return json({ schema: "pirate.community-notifications/1", communityId, viewerAuthorId: authorId, items: [] });
    }
    if (action === "uploads" && method === "GET") return json({ uploads: [] });
    if (action === "uploads") {
      expect(h["idempotency-key"]).toBeTruthy();
      expect(req.postDataJSON().title).toBe(title);
      expectedAudio = req.postDataJSON().audioSha256;
      return json({ submissionId: id, postId, state: "reserved" }, 201);
    }
    if (action === "uploads/" + id) return json({
      submissionId: id, postId, state: uploaded ? "uploaded" : "reserved",
      choices: { artist: artist || null, artwork: cover ? "0x" + digest(cover) : null,
        artworkMissing: false, artistRemoved: false, artworkRemoved: false, revision },
    });
    if (action.endsWith("/audio")) {
      const part = h["x-pirate-upload"];
      expect(part).toBeTruthy();
      audioParts.push(part!);
      expect(h["x-pirate-song-revision"]).toBeUndefined();
      attempt++;
      if (attempt === 1) return json({ error: "member_upload_busy" }, 429);
      if (attempt === 2) return json({ error: "service_busy" }, 503);
      if (attempt === 3) return route.abort("connectionreset");
      audio = req.postDataBuffer()!;
      expect("0x" + digest(audio)).toBe(expectedAudio);
      uploaded = true;
      return json({ uploaded: true });
    }
    if (action.endsWith("/artist")) {
      expect(h["x-pirate-song-revision"]).toBe(revision);
      artist = req.postDataJSON().artist;
      revision = randomUUID();
      return json({ artist, revision });
    }
    if (action.endsWith("/artwork")) {
      if (!coverParts.length) coverRequest = revision;
      expect(h["x-pirate-song-revision"]).toBe(coverRequest);
      coverParts.push(h["x-pirate-upload"]!);
      if (coverParts.length === 1) return json({ error: "media_capacity_full" }, 429);
      if (coverParts.length === 2) return json({ error: "temporary" }, 500);
      if (cover) expect(req.postDataBuffer()!.equals(cover)).toBe(true);
      else {
        cover = req.postDataBuffer()!;
        revision = randomUUID();
      }
      return json({ revision, artwork: { sha256: "0x" + digest(cover), byteLength: cover.length } });
    }
    if (action.endsWith("/stems")) return json({ stems: [...stems.values()] });
    if (action.includes("/stems/")) {
      const slot = action.split("/").at(-1)!;
      if (method === "POST") {
        stems.set(slot, { ...req.postDataJSON(), slot, state: "reserved" });
        return json({ stem: stems.get(slot) }, 201);
      }
      stems.get(slot)!.state = "sealed";
      return json({ sealed: true });
    }
    if (action.endsWith("/seal")) {
      expect(h["x-pirate-song-revision"]).toBe(revision);
      expect(uploaded).toBe(true);
      expect([...stems.values()].map(s => s.state)).toEqual(["sealed", "sealed"]);
      return json({ jobId, postId }, 202);
    }
    if (decodeURIComponent(action) === "jobs/" + jobId) {
      published = true;
      return json({ schema: "pirate.publication-job-view/1", jobId, submissionId: id, postId,
        phase: "published", errorCode: null, resumable: false });
    }
    if (action === "media/capability") return json({ publicPosting: { allowed: true, reason: "" }, privateReview: { allowed: true, reason: "" } });
    if (action === "media/songs/" + postId) return json({ version: "pirate.community-video-song-facts/1",
      communityId, postId, postRevision: 1, songKey, songRevision: 1, audioRevision: 1, audioSha256: digest(audio),
      durationSamples, title, audioUrl: catalogAudioPath });
    if (action.endsWith("/preflight")) {
      expect(h["x-pirate-song-revision"]).toBe("1");
      return json({ state: "ready", song_post_id: postId, audio_revision: 1, canonical_duration_samples: durationSamples,
        interval_policy: { min_clip_duration_samples: 144000, max_clip_duration_samples: 720000, policy_revision: 1, sample_rate_hz: 48000 },
        interval: req.postDataJSON().interval ? { accepted: true } : null });
    }
    if (action === "media" && method === "GET") return json({ version: MEDIA_VERSION, items: [], cursor: null });
    expect(h["x-media-account"]).toBe(accountId);
    if (action === "media/" + id + "/upload") {
      movie = req.postDataBuffer()!;
      expect(movie.length).toBeGreaterThan(1000);
    } else expect(["media", "media/" + id]).toContain(action);
    return json({ id, purpose: "public-feed", expiresAt: Date.now() + 3600000, state: movie ? "queued" : "uploading" });
  });
  return { calls, coverParts, audioParts, posted: () => video ? !!movie : published };
}
