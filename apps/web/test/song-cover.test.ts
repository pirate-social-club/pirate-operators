// Ways a song's cover can go wrong before it is uploaded:
// 1. The picture inside an MP3 is missed, because taggers write it many ways.
// 2. Something that is not a picture is taken for one, or a damaged tag stops
//    the author from using an ordinary recording.
// 3. A file that cannot be a cover is uploaded, or refused without saying why.
// 4. A saved release uploads a different cover than the author left there.
// Redrawing needs a real browser: see live-e2e/song-cover.spec.ts.
import test from "node:test";
import assert from "node:assert/strict";
import {
  extractEmbeddedAudioArtworkBytes,
  extractEmbeddedAudioArtworkFile,
  extractEmbeddedAudioTitle,
  extractEmbeddedAudioTitleBytes,
} from "../src/media/reference/src/features/posts/post-composer/audio-artwork.ts";
import {
  CoverError,
  prepareCover,
  readSongFile,
  savedCover,
  validCover,
} from "../src/media/community-song-cover.ts";
import {
  captureCommunityOwner,
  OWNER_RELEASE_POLICY,
  type CommunityHostContext,
} from "../src/media/community-contracts.ts";
import { communityHttp } from "../src/media/community-http.ts";
import {
  CommunitySongController,
  type CommunitySongDraft,
} from "../src/media/community-song-controller.ts";

const text = (value: string) => [...value].map((character) => character.charCodeAt(0));
const utf16 = (value: string) => [0xff, 0xfe, ...text(value).flatMap((code) => [code, 0]), 0, 0];
const uint32 = (value: number) => [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const synchsafe = (value: number) => [(value >> 21) & 127, (value >> 14) & 127, (value >> 7) & 127, value & 127];
/** More than 127 bytes, so every way of writing a length differs. */
const image = (signature: number[], fill = 7) => [...signature, ...Array<number>(300).fill(fill)];
const jpeg = image([0xff, 0xd8, 0xff, 0xe0]);
const png = image([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const webp = image([...text("RIFF"), 0, 0, 0, 0, ...text("WEBP")]);

type Frame = { id: string; body: number[]; flags?: [number, number]; size?: number[] };
const picture = (data: number[], { kind = 3, mime = "image/jpeg", description = [0], encoding = 0 } = {}): Frame => ({
  id: "APIC",
  body: [encoding, ...text(mime), 0, kind, ...description, ...data],
});
function tag(major: 2 | 3 | 4, frames: Frame[], { flags = 0, extended = [] as number[], padding = 32 } = {}) {
  let body = frames.flatMap(({ id, body: frame, flags: format = [0, 0], size }) => [
    ...text(id),
    ...(size ??
      (major === 2
        ? uint32(frame.length).slice(1)
        : major === 3
          ? uint32(frame.length)
          : synchsafe(frame.length))),
    ...(major === 2 ? [] : format),
    ...frame,
  ]);
  body = [...extended, ...body, ...Array<number>(padding).fill(0)];
  if (flags & 0x80 && major < 4) body = unsynchronise(body);
  return new Uint8Array([...text("ID3"), major, 0, flags, ...synchsafe(body.length), ...body, 0xff, 0xfb, 0x90, 0]);
}
const unsynchronise = (bytes: number[]) =>
  bytes.flatMap((byte, index) =>
    byte === 0xff && ((bytes[index + 1] ?? 0) >= 0xe0 || bytes[index + 1] === 0) ? [byte, 0] : [byte],
  );
const found = (bytes: Uint8Array) => {
  const artwork = extractEmbeddedAudioArtworkBytes(bytes);
  return artwork && { type: artwork.mimeType, data: [...artwork.data] };
};
const isJpeg = { type: "image/jpeg", data: jpeg };

test("the cover is found however a tagger wrote it", () => {
  for (const [name, bytes] of Object.entries({
    "v2.3": tag(3, [picture(jpeg)]),
    "v2.4": tag(4, [picture(jpeg)]),
    "v2.2": tag(2, [{ id: "PIC", body: [0, ...text("JPG"), 3, ...text("cover"), 0, ...jpeg] }]),
    "after other frames": tag(3, [{ id: "TIT2", body: [0, ...text("Song")] }, picture(jpeg)]),
    "with a description": tag(3, [picture(jpeg, { description: [...text("Front"), 0] })]),
    "with a UTF-16 description": tag(3, [picture(jpeg, { encoding: 1, description: utf16("Frönt") })]),
    "with no MIME type": tag(3, [picture(jpeg, { mime: "" })]),
    "with a made-up MIME type": tag(3, [picture(jpeg, { mime: "JPG" })]),
    "with the wrong MIME type": tag(3, [picture(jpeg, { mime: "image/png" })]),
    "unsynchronised, v2.3": tag(3, [picture(jpeg)], { flags: 0x80 }),
    "unsynchronised, v2.4": tag(4, [{ ...picture(unsynchronise(jpeg)), flags: [0, 0x02] }]),
    "with a data length, v2.4": tag(4, [
      { ...picture(jpeg), flags: [0, 0x01], body: [...synchsafe(jpeg.length), ...picture(jpeg).body] },
    ]),
    "in a group, v2.3": tag(3, [{ ...picture(jpeg), flags: [0, 0x20], body: [1, ...picture(jpeg).body] }]),
    "with eight-bit lengths, v2.4": tag(4, [
      { ...picture(jpeg), size: uint32(picture(jpeg).body.length) },
      { id: "TIT2", body: [0, ...text("Song")] },
    ]),
    "after an extended header, v2.3": tag(3, [picture(jpeg)], { flags: 0x40, extended: [0, 0, 0, 6, 0, 0, 0, 0, 0, 0] }),
    "after an extended header, v2.4": tag(4, [picture(jpeg)], { flags: 0x40, extended: [0, 0, 0, 6, 1, 0] }),
    "with no padding": tag(3, [picture(jpeg)], { padding: 0 }),
    "among several, as the front cover": tag(3, [picture(png, { kind: 4 }), picture(jpeg, { kind: 3 })]),
    "among several, as the first usable one": tag(3, [
      picture(text("http://example.test/cover.jpg"), { mime: "-->" }),
      picture(jpeg, { kind: 0 }),
      picture(png, { kind: 4 }),
    ]),
  }))
    assert.deepEqual(found(bytes), isJpeg, name);
  assert.deepEqual(found(tag(3, [picture(png)])), { type: "image/png", data: png });
  assert.deepEqual(found(tag(3, [picture(webp)])), { type: "image/webp", data: webp });
});

test("what is not a cover is an ordinary recording without one", () => {
  const whole = tag(3, [picture(jpeg)]);
  for (const [name, bytes] of Object.entries({
    "no tag": new Uint8Array([0xff, 0xfb, 0x90, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    "an empty file": new Uint8Array(),
    "a tag and nothing else": new Uint8Array(text("ID3")),
    "no picture": tag(3, [{ id: "TIT2", body: [0, ...text("Song")] }]),
    "a link": tag(3, [picture(text("http://example.test/cover.jpg"), { mime: "-->" })]),
    "a page called a picture": tag(3, [picture(text("<svg onload=alert(1)>"), { mime: "image/svg+xml" })]),
    "a GIF": tag(3, [picture(text("GIF89a"), { mime: "image/gif" })]),
    "a compressed frame": tag(3, [{ ...picture(jpeg), flags: [0, 0x80] }]),
    "an encrypted frame": tag(4, [{ ...picture(jpeg), flags: [0, 0x04] }]),
    "a compressed v2.2 tag": tag(2, [{ id: "PIC", body: [0, ...text("JPG"), 3, 0, ...jpeg] }], { flags: 0x40 }),
    "a frame longer than its tag": tag(3, [{ ...picture(jpeg), size: uint32(0x7fffffff) }]),
    "an unfinished description": tag(3, [{ id: "APIC", body: [0, ...text("image/jpeg"), 0, 3, ...text("cover")] }]),
    "an empty picture": tag(3, [{ id: "APIC", body: [0] }]),
    "an unknown version": new Uint8Array(tag(3, [picture(jpeg)]).map((byte, index) => (index === 3 ? 9 : byte))),
  }))
    assert.equal(found(bytes), null, name);
  // Cut anywhere, it never throws and never invents a picture.
  for (let length = 0; length < whole.length; length++) {
    const artwork = found(whole.subarray(0, length));
    if (artwork) assert.deepEqual(artwork, isJpeg);
    extractEmbeddedAudioTitleBytes(whole.subarray(0, length));
  }
});

test("a recording is read once for its title and cover, and only its tag", async () => {
  const bytes = tag(4, [{ id: "TIT2", body: [3, ...new TextEncoder().encode("Noćas")] }, { id: "TPE1", body: [0, ...text("Low Tide Trio")] }, picture(png)]);
  const file = new File([bytes, new Uint8Array(1 << 20)], "take 3.final.mp3", { type: "audio/mpeg" });
  let read = 0;
  const slice = file.slice.bind(file);
  Object.defineProperties(file, {
    slice: { value: (start: number, end: number) => ((read += end - start), slice(start, end)) },
    arrayBuffer: { value: () => assert.fail("the whole recording was read") },
  });
  assert.equal(await extractEmbeddedAudioTitle(file), "Noćas");
  const artwork = await extractEmbeddedAudioArtworkFile(file);
  assert.deepEqual([artwork?.name, artwork?.type, artwork?.size], ["take 3.final-cover.png", "image/png", png.length]);
  assert.ok(read < 4096, `${read} bytes`);
  // This browser cannot draw a picture: the recording is still usable.
  assert.deepEqual(await readSongFile(file), { title: "Noćas", artist: "Low Tide Trio", cover: null });
  const plain = new File([new Uint8Array([0xff, 0xfb])], "Low Tide.mp3");
  assert.deepEqual(await readSongFile(plain), { title: "Low Tide", artist: "", cover: null });
});

test("a chosen picture is redrawn, or refused with the reason", async () => {
  const drawn = async () => new Blob([new Uint8Array(jpeg)], { type: "image/jpeg" });
  const file = (bytes: number[], name = "cover.png", type = "image/png") => new File([new Uint8Array(bytes)], name, { type });
  const ready = await prepareCover(file(png, "Harbor.night.png"), drawn);
  assert.deepEqual([ready.name, ready.type, ready.size], ["Harbor.night.jpg", "image/jpeg", jpeg.length]);
  // Whatever it says it is, the browser is told what it really is.
  let told = "";
  await prepareCover(file(webp, "cover.html", "text/html"), async (source) => ((told = source.type), drawn()));
  assert.equal(told, "image/webp");

  const refusal = async (source: File, draw: () => Promise<Blob | null> = drawn) => {
    const error = await prepareCover(source, draw).then(() => assert.fail("refused"), (e: unknown) => e);
    assert.ok(error instanceof CoverError);
    return error.message;
  };
  for (const bytes of [[], text("<svg/>"), text("GIF89a"), text("%PDF-1.7")])
    assert.equal(await refusal(file(bytes)), "Choose a JPEG, PNG or WebP image.");
  const big = new File([new Uint8Array(png), new Uint8Array(10 * 1024 * 1024)], "big.png");
  assert.equal(await refusal(big), "Choose an image up to 10 MB.");
  for (const draw of [
    async () => Promise.reject(new Error("not an image")),
    async () => null,
    async () => new Blob(),
    async () => new Blob([new Uint8Array(3 * 1024 * 1024)]),
  ])
    assert.equal(await refusal(file(png), draw), "That image didn’t work. Choose another.");
});

// The real release controller against a service that keeps what it accepts.
const community = "0x" + "1".repeat(64), author = "0x" + "2".repeat(64), postId = "0x" + "3".repeat(64);
const submissionId = "11111111-1111-4111-8111-111111111111", jobId = "publication:" + submissionId;
const cover = (fill: number) => new File([new Uint8Array(image([0xff, 0xd8, 0xff], fill))], `cover-${fill}.jpg`, { type: "image/jpeg" });
const hash = async (file: Blob) =>
  "0x" + Buffer.from(await crypto.subtle.digest("SHA-256", await file.arrayBuffer())).toString("hex");

function release(files: { cover?: File | null; artist?: string } = {}) {
  const mp3 = (name: string) => new File([name], name + ".mp3", { type: "audio/mpeg" });
  return { title: "Fixture song", lyrics: "Fixture lyrics", language: "en",
    file: mp3("master"), instrumental: mp3("instrumental"), vocals: mp3("vocals"), ...files };
}
function studio() {
  const current: CommunityHostContext = {
    community: { id: community, name: "Fixture", origin: "https://fixture.invalid" },
    language: "en",
    owner: { accountId: "22222222-2222-4222-8222-222222222222", authorId: author, communityId: community, generation: "1" },
    session: { authenticated: true, authorId: author, mossAddress: "moss", csrf: "csrf-fixture", creator: null,
      pendingConnection: null, publicResults: "off", publisher: true },
    capabilities: { schema: "pirate.community-capabilities/1", upload: true, publication: true, signIn: true,
      creatorConnection: false, policyVersion: OWNER_RELEASE_POLICY },
    feed: { schema: "pirate.community-feed/1", communityId: community, posts: [] },
  };
  const owner = captureCommunityOwner(() => current);
  let saved: CommunitySongDraft | null = null, reserved = false, master = false, sealed = false;
  const stems: Record<string, { slot: string; state: string; sha256: string; byteLength: number }> = {};
  const service = {
    /** What the community keeps. */
    cover: null as string | null,
    artist: undefined as string | undefined,
    calls: [] as string[],
    /** Answers a cover request instead of the service, after it is handled. */
    cover_reply: undefined as (() => Response) | undefined,
    refuse: undefined as (() => Response) | undefined,
  };
  const transport: typeof fetch = async (url, init) => {
    const path = String(url), method = init?.method ?? "GET";
    if (method !== "GET") service.calls.push(`${method} ${path.split("/").slice(4).join("/") || path}`);
    if (path === "/api/uploads/" + submissionId)
      return Response.json({ submissionId, postId, state: sealed ? "sealed" : master ? "uploaded" : "reserved",
        choices: { artist: service.artist ?? null, artwork: service.cover, revision: "fixture" } });
    if (path.endsWith("/artwork")) {
      assert.equal(new Headers(init?.headers).get("x-csrf-token"), "csrf-fixture");
      if (service.refuse) return service.refuse();
      if (method === "PUT") {
        assert.equal(new Headers(init?.headers).get("content-type"), "image/jpeg");
        service.cover = await hash(init!.body as Blob);
      } else service.cover = null;
      if (service.cover_reply) return service.cover_reply();
      return Response.json({ revision: "fixture", artwork: service.cover ? { sha256: service.cover, byteLength: 1 } : null });
    }
    if (path.endsWith("/artist")) {
      if (service.refuse) return service.refuse();
      service.artist = JSON.parse(String(init?.body)).artist;
      return Response.json({ revision: "fixture", artist: service.artist });
    }
    if (path === "/api/uploads" && method === "POST") {
      // The release itself does not mention a cover: the service refuses it.
      assert.equal(/cover|artwork|artist/i.test(String(init?.body)), false);
      reserved = true;
      return Response.json({ submissionId, postId, state: "reserved" });
    }
    if (path === "/api/uploads")
      return Response.json({ uploads: reserved
        ? [{ submissionId, postId, title: "Fixture song", state: master ? "uploaded" : "reserved", jobId: sealed ? jobId : null }]
        : [] });
    if (path.endsWith("/audio")) return (master = true), Response.json({ uploaded: true });
    if (path.endsWith("/stems")) return Response.json({ stems: Object.values(stems) });
    if (path.includes("/stems/")) {
      const slot = path.split("/").at(-1)!;
      if (method === "POST") return Response.json({ stem: (stems[slot] = { slot, state: "reserved", ...JSON.parse(String(init?.body)) }) });
      stems[slot]!.state = "sealed";
      return Response.json({ sealed: true });
    }
    if (path.endsWith("/seal")) return (sealed = true), Response.json({ jobId, postId });
    if (path.startsWith("/api/jobs/"))
      return Response.json({ schema: "pirate.publication-job-view/1", jobId, submissionId, postId, phase: "admission", errorCode: null, resumable: false });
    throw new Error("Unexpected fixture request: " + method + " " + path);
  };
  return {
    service,
    saved: () => saved,
    /** A new page: nothing survives but what was saved. */
    open: () =>
      new CommunitySongController({
        owner,
        http: communityHttp(owner, transport),
        store: {
          exclusive: (work) => work(),
          load: async () => saved,
          save: async (next) => { saved = structuredClone(next); },
          remove: async () => { saved = null; },
        },
      }),
  };
}
const covers = (calls: string[]) => calls.filter((call) => call.endsWith(" artwork")).map((call) => call.split(" ")[0]);

test("the cover is uploaded once, before the recordings, and kept through a reload", async () => {
  const s = studio(), first = cover(1);
  await s.open().prepare(release({ cover: first }));
  assert.equal(s.service.cover, await hash(first));
  assert.deepEqual(s.service.calls.slice(0, 3), ["POST /api/uploads", "PUT artwork", "PUT audio"]);
  assert.deepEqual([s.saved()?.cover?.stored, s.saved()?.pending], [true, null]);
  const reopened = s.open();
  await reopened.restore();
  await reopened.prepare(release({ cover: first }));
  await reopened.publish();
  assert.deepEqual(covers(s.service.calls), ["PUT"]);
  assert.equal(s.saved()?.jobId, jobId);
});

test("the artist is sent once, before the recordings, and again after a refusal", async () => {
  const s = studio();
  s.service.refuse = () => Response.json({ error: "down" }, { status: 503 });
  await assert.rejects(s.open().prepare(release({ artist: " The Tidewater " })));
  assert.deepEqual(s.saved()?.artist, { name: "The Tidewater", stored: false });
  s.service.refuse = undefined;
  // A new page has only what was saved.
  const reopened = s.open();
  await reopened.restore();
  await reopened.publish();
  assert.equal(s.service.artist, "The Tidewater");
  assert.deepEqual(s.service.calls.slice(0, 4), ["POST /api/uploads", "PUT artist", "PUT artist", "PUT audio"]);
  assert.equal(s.saved()?.jobId, jobId);

  const none = studio();
  await none.open().prepare(release({ artist: "  " }));
  assert.equal(none.service.calls.includes("PUT artist"), false);
});

test("a release without a cover makes no cover request", async () => {
  for (const none of [undefined, null]) {
    const s = studio(), controller = s.open();
    await controller.prepare(release({ cover: none }));
    await controller.publish();
    assert.deepEqual(covers(s.service.calls), []);
    assert.equal("cover" in s.saved()!, false);
  }
});

test("a cover whose upload was not answered is sent again before anything else", async () => {
  const s = studio(), first = cover(1);
  for (const reply of [
    () => { throw new TypeError("connection lost"); },
    () => new Response('{"artwork":', { status: 200 }),
    () => Response.json({ artwork: { sha256: "0x" + "9".repeat(64) } }),
    () => Response.json({ artwork: null }),
  ]) {
    s.service.cover_reply = reply;
    await assert.rejects(s.open().prepare(release({ cover: first })));
    assert.equal(s.saved()?.cover?.stored, false);
    assert.equal(s.service.calls.some((call) => call.endsWith(" audio")), false);
  }
  s.service.cover_reply = undefined;
  const reopened = s.open();
  await reopened.restore();
  await reopened.publish();
  assert.equal(s.service.cover, await hash(first));
  assert.equal(s.saved()?.jobId, jobId);
});

test("a refused cover can be replaced or taken away, and the release goes on", async () => {
  for (const next of [cover(2), null]) {
    const s = studio();
    s.service.refuse = () => Response.json({ error: "artwork_type_unsupported" }, { status: 415 });
    await assert.rejects(
      s.open().prepare(release({ cover: cover(1) })),
      /That image didn’t work\. Choose another\./,
    );
    const requestId = s.saved()?.requestId;
    s.service.refuse = undefined;
    const controller = s.open();
    await controller.prepare(release({ cover: next }));
    await controller.publish();
    assert.equal(s.service.cover, next && (await hash(next)));
    assert.equal(s.saved()?.requestId, requestId);
    assert.equal(s.saved()?.jobId, jobId);
  }
});

test("a cover that may have arrived is taken away at the community too", async () => {
  const s = studio();
  s.service.cover_reply = () => { throw new TypeError("connection lost"); };
  await assert.rejects(s.open().prepare(release({ cover: cover(1) })));
  s.service.cover_reply = undefined;
  assert.notEqual(s.service.cover, null);
  await s.open().prepare(release({ cover: null }));
  assert.equal(s.service.cover, null);
  assert.deepEqual(covers(s.service.calls), ["PUT", "DELETE"]);
});

test("a saved cover that changed on this device is not published", async () => {
  const s = studio();
  await s.open().prepare(release({ cover: cover(1) }));
  s.saved()!.cover!.file = cover(2);
  await assert.rejects(s.open().publish(), /Saved release cover changed/);
  const one = await savedCover(undefined, cover(1));
  assert.equal(await savedCover(one, cover(1)), one);
  assert.equal((await savedCover(one, cover(2)))?.stored, false);
  assert.deepEqual(await savedCover(one, null), { file: null, sha256: null, stored: false });
  assert.equal(await savedCover(undefined, null), undefined);
  assert.equal(validCover(undefined) && validCover(one), true);
  assert.equal(validCover({ file: {} as File, sha256: "0x", stored: true }), false);
});

test("a chosen picture that can no longer be read is refused with a reason", async () => {
  const gone = new File([new Uint8Array(jpeg)], "gone.jpg", { type: "image/jpeg" });
  gone.slice = () => ({ arrayBuffer: () => Promise.reject(new Error("NotReadableError")) }) as unknown as Blob;
  await assert.rejects(
    prepareCover(gone),
    (failure) => failure instanceof CoverError && failure.message === "That image didn’t work. Choose another.",
  );
});

test("Publish compares the prepared artist and artwork again after reopening", async () => {
  const s = studio(), input = release({ artist: "Fixture band", cover: cover(1) });
  await s.open().prepare(input);
  s.service.artist = undefined;
  s.service.cover = null;
  const page = s.open();
  await page.restore();
  await page.publish();
  assert.equal(s.service.artist, input.artist);
  assert.equal(s.service.cover, await hash(input.cover!));
  assert.equal(s.saved()?.jobId, jobId);
});

test("stale Prepare and Publish cannot change another tab's saved replacement", async () => {
  const s = studio(), first = s.open(), other = s.open();
  await first.prepare(release({ cover: cover(1) }));
  await other.restore();
  await other.prepare(release({ cover: cover(2) }));
  await assert.rejects(first.prepare(release({ cover: cover(3) })));
  await assert.rejects(first.publish());
  assert.equal(s.service.cover, await hash(cover(2)));
  assert.equal(s.saved()?.jobId, undefined);
});

test("a new remote cover survives both an old removal and a reopened Publish", async () => {
  const s = studio(), first = s.open();
  await first.prepare(release({ cover: cover(1) }));
  const newer = await hash(cover(2));
  s.service.cover = newer;
  await assert.rejects(first.prepare(release({ cover: null })));
  await assert.rejects(s.open().publish());
  assert.equal(s.service.cover, newer);
  assert.equal(s.saved()?.jobId, undefined);
});
