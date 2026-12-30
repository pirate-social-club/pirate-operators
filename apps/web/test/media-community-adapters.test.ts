// Prepared only: actual adapters/controller/source machines, explicit native
// protocol simulation. No provider, chain, Worker or browser is started.
import test from "node:test";
import { createHash } from "node:crypto";
import { readTrack } from "../src/media/track-read.ts";
import assert from "node:assert/strict";
import { createActor, waitFor } from "xstate";
import { createRoot } from "solid-js";
import {
  captureCommunityOwner,
  requireHost,
  fileHash,
  OWNER_RELEASE_POLICY,
  SINGLE_CURATED_RELEASE,
  type CommunityHostContext,
} from "../src/media/community-contracts.ts";
import { mediaClient } from "../src/media/client.ts";
import type { MediaAttemptStorage } from "../src/media/media-attempt.ts";
import { communityHttp } from "../src/media/community-http.ts";
import {
  CommunitySongController,
  type CommunitySongDraft,
  type SongReleaseInput,
  type UploadLeaseWait,
} from "../src/media/community-song-controller.ts";
import { createCommunityVideoPorts } from "../src/media/community-video-ports.ts";
import { createScopedBrowserStorage } from "../src/media/community-browser-storage.ts";
import { createSongObservationMachine } from "../src/media/reference/src/features/posts/song-submission/song-observation-machine.ts";
import { createPostComposerController } from "../src/media/reference/src/features/posts/post-composer/controller.ts";
const community = "0x" + "1".repeat(64),
  author = "0x" + "2".repeat(64),
  postId = "0x" + "3".repeat(64);
const catalogPolicy = "pirate-owner-catalog/2026-11-13/1";
const submissionId = "11111111-1111-4111-8111-111111111111",
  jobId = "publication:" + submissionId;
const unavailableStorage: MediaAttemptStorage = {
  exclusive: async () => {
    throw new Error("Held media path must not access storage");
  },
  load: async () => {
    throw new Error("Held media path must not access storage");
  },
  save: async () => {
    throw new Error("Held media path must not access storage");
  },
  remove: async () => {
    throw new Error("Held media path must not access storage");
  },
};
function context(): CommunityHostContext {
  return {
    community: {
      id: community,
      name: "Fixture",
      origin: "https://fixture.invalid",
    },
    language: "en",
    owner: {
      accountId: "22222222-2222-4222-8222-222222222222",
      authorId: author,
      communityId: community,
      generation: "fixture-generation-1",
    },
    session: {
      authenticated: true,
      authorId: author,
      mossAddress: "moss-fixture",
      csrf: "csrf-fixture",
      creator: null,
      pendingConnection: null,
      publicResults: "off",
      publisher: true,
    },
    capabilities: {
      schema: "pirate.community-capabilities/1",
      upload: true,
      publication: true,
      signIn: true,
      creatorConnection: false,
      policyVersion: OWNER_RELEASE_POLICY,
    },
    feed: {
      schema: "pirate.community-feed/1",
      communityId: community,
      posts: [],
    },
  };
}
function memory() {
  let value: CommunitySongDraft | null = null,
    tail: Promise<unknown> = Promise.resolve();
  return {
    value: () => value,
    store: {
      exclusive<T>(work: () => Promise<T>) {
        const next = tail.then(work);
        tail = next.catch(() => {});
        return next;
      },
      load: async () => value,
      save: async (next: CommunitySongDraft) => {
        value = next;
      },
      remove: async () => {
        value = null;
      },
    },
  };
}
function input(): SongReleaseInput {
  return {
    title: "Fixture song",
    lyrics: "Fixture lyrics",
    language: "en",
    file: new File(["master"], "master.mp3", { type: "audio/mpeg" }),
    instrumental: new File(["instrumental"], "instrumental.mp3", {
      type: "audio/mpeg",
    }),
    vocals: new File(["vocals"], "vocals.mp3", { type: "audio/mpeg" }),
  };
}
function server() {
  let reserved = false,
    master = false,
    sealed = false,
    phase = "admission",
    foreign = false,
    uploadId = submissionId,
    listed = true,
    clearing = false;
  const stems: Record<
    string,
    { slot: string; state: string; sha256: string; byteLength: number }
  > = {};
  const calls: {
    method: string;
    path: string;
    body?: string;
    key: string | null;
  }[] = [];
  const transport: typeof fetch = async (url, init) => {
    const path = String(url),
      method = init?.method ?? "GET",
      headers = new Headers(init?.headers);
    assert.equal(init?.credentials, "same-origin");
    if (method !== "GET")
      assert.equal(headers.get("x-csrf-token"), "csrf-fixture");
    calls.push({
      method,
      path,
      body: typeof init?.body === "string" ? init.body : undefined,
      key: headers.get("idempotency-key"),
    });
    if (path === "/api/uploads" && method === "POST") {
      reserved = true;
      return Response.json({ submissionId: uploadId, postId, state: "reserved" });
    }
    if (path === "/api/uploads")
      return Response.json({
        uploads: reserved && listed
          ? [
              {
                submissionId: uploadId,
                postId,
                title: "Fixture song",
                state: sealed
                  ? phase
                  : clearing
                    ? "uploading"
                    : master
                      ? "uploaded"
                      : "reserved",
                jobId: sealed ? jobId : null,
              },
            ]
          : [],
      });
    if (/^\/api\/uploads\/[^/]+$/.test(path)) {
      assert.equal(method, "GET");
      return reserved && path.endsWith("/" + uploadId)
        ? Response.json({
            submissionId: uploadId,
            postId,
            state: sealed ? "sealed" : master ? "uploaded" : "reserved",
          })
        : Response.json({ error: "submission_not_found" }, { status: 404 });
    }
    if (path.endsWith("/audio")) {
      assert.equal(method, "PUT");
      if (clearing)
        return Response.json({ error: "upload_in_progress" }, { status: 409 });
      master = true;
      return Response.json({ uploaded: true });
    }
    if (path.endsWith("/stems"))
      return Response.json({ stems: Object.values(stems) });
    if (path.includes("/stems/")) {
      const slot = path.split("/").at(-1)!;
      if (method === "POST") {
        const body = JSON.parse(String(init?.body));
        stems[slot] = { slot, ...body, state: "reserved" };
        return Response.json({ stem: stems[slot] });
      }
      stems[slot].state = "sealed";
      return Response.json({ sealed: true });
    }
    if (path.endsWith("/seal")) {
      sealed = true;
      return Response.json({ jobId, postId });
    }
    if (path.endsWith("/resume")) {
      phase = "admission";
      return Response.json({ resuming: true });
    }
    if (path.startsWith("/api/jobs/"))
      return Response.json({
        schema: "pirate.publication-job-view/1",
        jobId,
        submissionId: uploadId,
        postId: foreign ? "0x" + "9".repeat(64) : postId,
        phase,
        errorCode: phase === "uncertain" ? "external_result_uncertain" : null,
        resumable: phase === "uncertain",
      });
    if (path === "/api/feed")
      return Response.json({
        schema: "pirate.community-feed/1",
        communityId: community,
        posts:
          phase === "published"
            ? [
                {
                  manifest: {
                    schema: "pirate.community-post/3",
                    postId,
                    authorId: author,
                    title: "Fixture song",
                    language: "en",
                    rating: "general",
                  },
                  audioUrl: `/api/public/posts/${postId}/audio`,
                  postUrl: `/#song-${postId}`,
                  transactionHash: "0x" + "4".repeat(64),
                },
              ]
            : [],
      });
    if (path.endsWith("/proof"))
      return Response.json({
        schema: "pirate.community-publication-proof/1",
        transactionHash: "0x" + "4".repeat(64),
        post: {
          postId,
          communityId: community,
          authorId: author,
          revision: 5,
          media: [],
        },
      });
    throw new Error("Unexpected fixture request: " + method + " " + path);
  };
  return {
    transport,
    calls,
    phase(value: string) {
      phase = value;
    },
    foreign() {
      foreign = true;
    },
    /** Twenty newer uploads push this one off the list. */
    unlist() {
      listed = false;
    },
    /** A sweep has taken the upload over and is deleting its files. */
    clear() {
      clearing = true;
      for (const slot of Object.keys(stems)) delete stems[slot];
    },
    /** The upload is gone. The next reservation makes another one. */
    expire() {
      reserved = master = sealed = clearing = false;
      for (const slot of Object.keys(stems)) delete stems[slot];
      uploadId = "44444444-4444-4444-8444-444444444444";
    },
  };
}

for (const [policy, allowsDerivatives] of [
  [OWNER_RELEASE_POLICY, null],
  [catalogPolicy, false],
  [catalogPolicy, true],
] as const)
  test(
    `real reserve/master/stems/seal/job/feed/proof preserves ${policy} terms (${allowsDerivatives}) and confirms genuine publication`,
    { timeout: 4000 },
    async () => {
      const current = context();
      current.capabilities.policyVersion = policy;
      const owner = captureCommunityOwner(() => current),
        saved = memory(),
        api = server();
      const controller = new CommunitySongController({
        owner,
        store: saved.store,
        http: communityHttp(owner, api.transport),
      });
      const release = { ...input(), allowsDerivatives };
      await controller.prepare(release);
      const frozen = saved.value()!;
      const reserve = api.calls.find(
        (call) => call.path === "/api/uploads" && call.method === "POST",
      )!;
      assert.equal(reserve.key, frozen.requestId);
      assert.equal(JSON.parse(reserve.body!).rating, "general");
      const body = JSON.parse(reserve.body!);
      assert.equal(body.original, true);
      assert.equal(body.acceptedPolicy, policy);
      assert.deepEqual(
        body.terms,
        policy === catalogPolicy
          ? { revision: 1, allowsDerivatives }
          : undefined,
      );
      assert.equal(frozen.master, true);
      assert.deepEqual(frozen.stems, { instrumental: true, vocals: true });
      assert.equal((await controller.publish()).status, "processing");
      if (policy === catalogPolicy) {
        api.phase("catalog_reserve");
        assert.deepEqual(await controller.observe(), {
          status: "processing",
          submissionId,
          phase: "analysis",
        });
        api.phase("catalog_confirm");
        assert.deepEqual(await controller.observe(), {
          status: "processing",
          submissionId,
          phase: "publish",
        });
      }
      api.phase("uncertain");
      assert.equal((await controller.observe()).status, "reconciling");
      await controller.resume();
      assert.equal(
        api.calls.filter((call) => call.path.endsWith("/resume")).length,
        1,
      );
      api.phase("published");
      const published = await controller.observe();
      assert.deepEqual(published, {
        status: "published",
        submissionId,
        postId,
        postHref: `/#song-${postId}`,
      });
      assert.equal(saved.value()?.requestId, frozen.requestId);
      assert.equal(saved.value()?.bodyDigest, frozen.bodyDigest);
      await controller.close();
      assert.equal(saved.value(), null);
      owner.dispose();
    },
  );

for (const lost of ["reserve", "audio", "seal"] as const)
  test(
    `lost ${lost} acknowledgement retains exact identity and restore performs reads only`,
    { timeout: 4000 },
    async () => {
      const current = context();
      if (lost === "reserve")
        current.capabilities.policyVersion = catalogPolicy;
      const release = { ...input(), allowsDerivatives: false };
      const owner = captureCommunityOwner(() => current),
        saved = memory(),
        api = server();
      let lose = true;
      const transport: typeof fetch = async (url, init) => {
        const reply = await api.transport(url, init);
        const path = String(url),
          target =
            lost === "reserve"
              ? path === "/api/uploads" && init?.method === "POST"
              : path.endsWith("/" + lost);
        if (lose && target) {
          lose = false;
          throw new TypeError("Committed acknowledgement lost");
        }
        return reply;
      };
      const ports = {
        owner,
        store: saved.store,
        http: communityHttp(owner, transport),
      };
      let controller = new CommunitySongController(ports);
      if (lost === "seal") {
        await controller.prepare(release);
        await assert.rejects(controller.publish());
      } else await assert.rejects(controller.prepare(release));
      const original = saved.value()!,
        before = api.calls.length;
      controller = new CommunitySongController(ports);
      await controller.restore();
      assert.ok(api.calls.slice(before).every((call) => call.method === "GET"));
      if (lost === "seal") await controller.publish();
      else {
        await controller.prepare();
        await controller.publish();
      }
      assert.equal(saved.value()?.requestId, original.requestId);
      assert.equal(saved.value()?.bodyDigest, original.bodyDigest);
      if (lost === "reserve")
        assert.deepEqual(saved.value()?.body.terms, {
          revision: 1,
          allowsDerivatives: false,
        });
      const reservations = api.calls.filter(
        (call) => call.path === "/api/uploads" && call.method === "POST",
      );
      assert.ok(
        reservations.every(
          (call) =>
            call.body === reservations[0].body &&
            call.key === reservations[0].key,
        ),
      );
      if (lost === "audio")
        assert.equal(
          api.calls.filter((call) => call.path.endsWith("/audio")).length,
          1,
        );
      assert.equal(
        api.calls.filter((call) => call.path.endsWith("/seal")).length,
        1,
      );
      owner.dispose();
    },
  );

// An upload that was never sent for publishing is deleted after a week. A song
// saved in this browser must then be uploaded again, and only then:
// - a read that fails, or another refusal, forgets nothing;
// - a missing row on the list, which holds only the latest twenty, proves nothing;
// - a song that was sent for publishing is never forgotten.
type Answer = ((path: string) => Response | undefined) | undefined;
async function savedSong() {
  const current = context(),
    owner = captureCommunityOwner(() => current),
    saved = memory(),
    api = server();
  let fail: Answer;
  const open = (uploadWait?: UploadLeaseWait) =>
    new CommunitySongController({
      owner,
      store: saved.store,
      http: communityHttp(owner, async (url, init) => {
        const reply = fail?.(String(url));
        return reply ?? api.transport(url, init);
      }),
      uploadWait,
    });
  await open().prepare(input());
  return {
    owner,
    saved,
    api,
    open,
    answer(next: Answer) {
      fail = next;
    },
    sent: (path: string, method = "POST") =>
      api.calls.filter((call) => call.method === method && call.path.endsWith(path)),
  };
}
const itemPath = "/api/uploads/" + submissionId;

for (const reopened of [true, false])
  test(
    `a saved song whose upload has expired is uploaded once more and published once (${reopened ? "after a reload" : "in the open form"})`,
    { timeout: 4000 },
    async () => {
      const f = await savedSong(),
        first = f.saved.value()!;
      f.api.expire();
      const controller = f.open();
      if (reopened) {
        await controller.restore();
        const kept = f.saved.value()!;
        assert.equal(kept.submissionId, undefined);
        assert.equal(kept.postId, undefined);
        assert.equal(kept.master, false);
        assert.deepEqual(kept.stems, { instrumental: false, vocals: false });
        assert.equal(kept.requestId, first.requestId);
        assert.equal(kept.body.title, first.body.title);
        assert.equal(kept.files.audio, first.files.audio);
        assert.equal(f.sent("/api/uploads").length, 1, "a reload sends nothing");
      }
      assert.equal((await controller.publish()).status, "processing");
      const reservations = f.sent("/api/uploads");
      assert.equal(reservations.length, 2);
      assert.equal(reservations[1].key, first.requestId);
      assert.equal(reservations[1].body, reservations[0].body);
      assert.notEqual(f.saved.value()!.submissionId, first.submissionId);
      assert.equal(f.sent("/audio", "PUT").length, 2);
      assert.equal(f.sent("/seal").length, 1);
      f.api.phase("published");
      assert.equal((await controller.observe()).status, "published");
      f.owner.dispose();
    },
  );

for (const [name, reply] of [
  ["a server error", () => Response.json({ error: "internal_error" }, { status: 500 })],
  ["a lost session", () => Response.json({ error: "session_required" }, { status: 401 })],
  ["another 404", () => Response.json({ error: "not_found" }, { status: 404 })],
  [
    "a network error",
    () => {
      throw new TypeError("fixture network");
    },
  ],
] as const)
  test(`${name} on the read of a missing upload forgets nothing`, { timeout: 4000 }, async () => {
    const f = await savedSong(),
      before = f.saved.value();
    f.api.unlist();
    f.answer((path) => (path === itemPath ? reply() : undefined));
    await assert.rejects(f.open().restore());
    await assert.rejects(f.open().publish());
    assert.equal(f.saved.value(), before);
    assert.equal(f.sent("/api/uploads").length, 1);
    assert.equal(f.sent("/seal").length, 0);
    // The same upload goes on as soon as it can be read.
    f.answer(undefined);
    assert.equal((await f.open().publish()).status, "processing");
    assert.equal(f.sent("/api/uploads").length, 1);
    assert.equal(f.saved.value()!.submissionId, submissionId);
    f.owner.dispose();
  });

test("a song sent for publishing is never forgotten", { timeout: 4000 }, async () => {
  const f = await savedSong();
  await f.open().publish();
  assert.equal(f.saved.value()!.jobId, jobId);
  f.api.expire();
  const controller = f.open();
  await controller.restore();
  await controller.publish().catch(() => {});
  assert.equal(f.saved.value()!.jobId, jobId);
  assert.equal(f.saved.value()!.submissionId, submissionId);
  assert.equal(f.sent("/api/uploads").length, 1);
  assert.equal(f.sent("/seal").length, 1);
  f.owner.dispose();
});

test("an upload that is just being cleared away is tried again later, then replaced", { timeout: 4000 }, async () => {
  const f = await savedSong();
  f.api.clear();
  await assert.rejects(
    f.open({ budgetMs: 40, initialMs: 10, maxStepMs: 20 }).publish(),
    /upload_in_progress/,
  );
  assert.equal(f.saved.value()!.submissionId, submissionId);
  assert.equal(f.sent("/seal").length, 0);
  f.api.expire();
  assert.equal((await f.open().publish()).status, "processing");
  assert.equal(f.sent("/api/uploads").length, 2);
  assert.equal(f.sent("/seal").length, 1);
  f.owner.dispose();
});

test(
  "owner/route generation change after ignored PUT abort persists late receipt without next command or stale notification",
  { timeout: 4000 },
  async () => {
    let current = context();
    const owner = captureCommunityOwner(() => current),
      saved = memory(),
      api = server();
    let release!: () => void, entered!: () => void;
    const pause = new Promise<void>((resolve) => {
        release = resolve;
      }),
      start = new Promise<void>((resolve) => {
        entered = resolve;
      });
    let notifications = 0;
    const controller = new CommunitySongController({
      owner,
      store: saved.store,
      http: communityHttp(owner, async (url, init) => {
        const result = await api.transport(url, init);
        if (String(url).endsWith("/audio")) {
          entered();
          await pause;
        }
        return result;
      }),
      onChange: () => {
        notifications++;
      },
    });
    const outcome = controller.prepare(input()).then(
      () => null,
      (error) => error,
    );
    await start;
    current = {
      ...current,
      owner: { ...current.owner, generation: "next-route" },
    };
    owner.dispose();
    const before = notifications;
    release();
    assert.ok(await outcome);
    assert.equal(saved.value()?.master, true);
    assert.equal(notifications, before);
    assert.equal(
      api.calls.some((call) => call.path.includes("/stems/")),
      false,
    );
  },
);

test(
  "capabilities, curated policy, catalog permissions and account aliases deny before reservation",
  { timeout: 4000 },
  async () => {
    for (const policy of [OWNER_RELEASE_POLICY, catalogPolicy])
      for (const kind of [
        "publisher",
        "upload",
        "publication",
        "unknown-policy",
        "curated",
        ...(policy === catalogPolicy ? ["terms" as const] : []),
        "length",
      ] as const) {
        const current = context(),
          value = { ...input(), allowsDerivatives: false as boolean | null },
          saved = memory();
        current.capabilities.policyVersion = policy;
        let calls = 0;
        if (kind === "publisher") current.session.publisher = false;
        if (kind === "upload") current.capabilities.upload = false;
        if (kind === "publication") current.capabilities.publication = false;
        if (kind === "unknown-policy")
          current.capabilities.policyVersion = "unsupported-policy";
        if (kind === "terms") value.allowsDerivatives = null;
        if (kind === "curated")
          current.capabilities.policyVersion = SINGLE_CURATED_RELEASE;
        if (kind === "length") value.title = "x".repeat(201);
        const owner = captureCommunityOwner(() => current),
          controller = new CommunitySongController({
            owner,
            store: saved.store,
            http: communityHttp(owner, async () => {
              calls++;
              throw new Error("Denied before network");
            }),
          });
        await assert.rejects(controller.prepare(value));
        assert.equal(calls, 0);
        assert.equal(saved.value(), null);
        owner.dispose();
      }
    const bad = context();
    bad.owner.accountId = bad.session.authorId;
    assert.throws(() => requireHost(bad));
  },
);

test(
  "foreign job receipt is never adopted; original copied observer sees actual controller job transitions",
  { timeout: 4000 },
  async () => {
    const current = context(),
      owner = captureCommunityOwner(() => current),
      saved = memory(),
      api = server();
    const controller = new CommunitySongController({
      owner,
      store: saved.store,
      http: communityHttp(owner, api.transport),
    });
    await controller.prepare(input());
    const view = await controller.publish();
    const actor = createActor(
      createSongObservationMachine(controller.source(), 100000),
      { input: { view } },
    ).start();
    try {
      api.phase("published");
      actor.send({ type: "CHECK" });
      await waitFor(actor, (snap) => snap.context.view.status === "published", {
        timeout: 1000,
      });
      assert.equal(actor.getSnapshot().context.view.status, "published");
      api.foreign();
      await assert.rejects(controller.observe());
      assert.equal(saved.value()?.postId, postId);
      assert.equal(saved.value()?.jobId, jobId);
    } finally {
      actor.stop();
      owner.dispose();
    }
  },
);

test(
  "actual copied composer controller carries real file/stem/title edits without a persona substitute",
  { timeout: 4000 },
  async () => {
    const values = input();
    let song = {
      title: values.title,
      primaryAudioUpload: values.file,
      instrumentalAudioUpload: values.instrumental,
      vocalAudioUpload: values.vocals,
    };
    let dispose!: () => void;
    const controller = createRoot((cleanup) => {
      dispose = cleanup;
      return createPostComposerController(
        {
          mode: "song",
          availableCapabilities: ["song"],
          canCreateSongPost: true,
          get song() {
            return song;
          },
          onSongChange: (next) => {
            song = next as typeof song;
          },
          lyricsValue: values.lyrics,
        },
        { isMobile: () => false },
      );
    });
    try {
      controller.song.update((previous) => ({
        ...previous,
        title: "Edited fixture",
      }));
      assert.equal(controller.song.state.title, "Edited fixture");
      assert.equal(controller.song.state.primaryAudioUpload, values.file);
      assert.equal(controller.royaltySplit.state.allocations.length, 1);
      assert.equal(
        controller.royaltySplit.state.allocations[0].recipientId,
        undefined,
      );
    } finally {
      dispose();
    }
  },
);

test(
  "video ports preserve public denial and refuse missing canonical timing rather than guessing revisions",
  { timeout: 4000 },
  async () => {
    const current = context(),
      owner = captureCommunityOwner(() => current);
    const ports = createCommunityVideoPorts({
      owner,
      http: communityHttp(owner, async () => {
        throw new Error("No invented producer");
      }),
      media: mediaClient(
        () => current.session.csrf,
        async () => {
          throw new Error("Denied public policy must not call media API");
        },
      ),
      storage: unavailableStorage,
    }).ports;
    await assert.rejects(
      ports.songPreflight({
        path: { communityId: community },
        body: { song_post_id: postId },
      }),
      /No invented producer|The published song is unavailable/,
    );
    await assert.rejects(
      ports.resolveSong(
        {
          songPostId: postId,
          audioRevision: 1,
          clipStartSamples: 0,
          clipDurationSamples: 480000,
          selectedFrom: { kind: "library" },
        },
        new AbortController().signal,
      ),
      /No invented producer|The published song is unavailable/,
    );
    owner.dispose();
  },
);

test("full instrumental, HTTPS pick and fresh recording guide survive 30.72 s of progress each", async (t) => {
  // 20,000 silent MPEG-1 Layer III frames, 320 kbit/s at 48 kHz, no padding.
  const song = new Uint8Array(19_200_000);
  for (let i = 0; i < song.length; i += 960) song.set([0xff, 0xfb, 0xe4, 0], i);
  const sha256 = "0x" + createHash("sha256").update(song).digest("hex");
  const current = context(), api = server();
  api.phase("published");
  current.feed = await (await api.transport("/api/feed", { credentials: "same-origin" })).json();
  const owner = captureCommunityOwner(() => current);
  t.after(() => owner.dispose());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let proofs = 0, mixes = 0, elapsed = 0;
  function download() {
    let offset = 0;
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        // 320,000 bytes per 512 ms at 5,000,000 payload bits/s.
        t.mock.timers.tick(512);
        elapsed += 512;
        controller.enqueue(song.subarray(offset, offset + 320_000));
        offset += 320_000;
        if (offset === song.length) controller.close();
      },
    }, { highWaterMark: 0 }), { headers: { "content-type": "audio/mpeg" } });
  }
  const transport: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/proof")) {
      proofs++;
      return Response.json({
        schema: "pirate.community-publication-proof/1",
        transactionHash: current.feed.posts[0].transactionHash,
        post: { communityId: community, postId, authorId: author, revision: 5,
          media: [{ role: "audio", sha256, byteLength: song.length }] },
      });
    }
    assert.equal(String(url), `/api/public/posts/${postId}/audio`);
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    mixes++;
    return download();
  };
  const { ports } = createCommunityVideoPorts({
    owner, transport, http: communityHttp(owner, transport),
    media: mediaClient(() => current.session.csrf, transport), storage: unavailableStorage,
  });
  const pick = new AbortController();
  const stem = await readTrack("instrumental", pick.signal, async () => download());
  assert.equal(stem.type, "audio/mpeg");
  assert.equal(await fileHash(stem), sha256);
  assert.equal(elapsed, 30_720);
  const selected = await ports.readMobileSong!({ kind: "post", postId }, pick.signal);
  assert.equal((await selected.readBytes!(pick.signal)).size, song.length);
  assert.equal(elapsed, 61_440);
  pick.abort();
  const guide = await ports.prepareGuideSource(postId, new AbortController().signal);
  try {
    assert.equal(guide.blob!.size, song.length);
    assert.equal(elapsed, 92_160);
    assert.deepEqual([proofs, mixes], [2, 2]);
  } finally {
    guide.release();
  }
});

test(
  "real canonical proof/audio guide verifies digest/bytes and releases owned Blob URL; changed audio never becomes a guide",
  { timeout: 4000 },
  async () => {
    const current = context(),
      api = server(),
      owner = captureCommunityOwner(() => current),
      tx = "0x" + "4".repeat(64),
      bytes = new TextEncoder().encode("canonical guide fixture");
    api.phase("published");
    current.feed = await (
      await api.transport("/api/feed", { credentials: "same-origin" })
    ).json();
    let corrupt = false;
    const transport: typeof fetch = async (url) =>
      String(url).endsWith("/proof")
        ? Response.json({
            schema: "pirate.community-publication-proof/1",
            transactionHash: tx,
            post: {
              communityId: community,
              postId,
              authorId: author,
              revision: 5,
              media: [
                {
                  role: "audio",
                  sha256: await fileHash(new Blob([bytes])),
                  byteLength: bytes.byteLength,
                },
              ],
            },
          })
        : new Response(
            corrupt ? new Uint8Array(bytes.byteLength).fill(0) : bytes,
            { headers: { "content-type": "audio/mpeg" } },
          );
    const ports = createCommunityVideoPorts({
      owner,
      http: communityHttp(owner, transport),
      media: mediaClient(() => current.session.csrf, transport),
      storage: unavailableStorage,
      transport,
    }).ports;
    const guide = await ports.prepareGuideSource(
      postId,
      new AbortController().signal,
    );
    assert.equal(await guide.blob!.text(), "canonical guide fixture");
    assert.match(guide.url, /^blob:/);
    guide.release();
    guide.release();
    corrupt = true;
    await assert.rejects(
      ports.prepareGuideSource(postId, new AbortController().signal),
      /digest changed/,
    );
    owner.dispose();
  },
);

test(
  "missing Web Locks fails closed instead of degrading to an unsafe browser draft",
  { timeout: 2000 },
  () => {
    assert.throws(() =>
      createScopedBrowserStorage({
        accountId: "private-fixture",
        communityId: community,
        kind: "song",
        validate() {},
        platform: { indexedDB: {} as IDBFactory, locks: undefined as never },
      }),
    );
  },
);

for (const authStatus of [401, 403])
  test(
    `lost reservation plus auth ${authStatus} retains Files/body/key and explicit same-owner reauthentication replays only that envelope`,
    { timeout: 4000 },
    async () => {
      let current = context(),
        lose = true,
        denied = false;
      const saved = memory(),
        api = server(),
        owner = captureCommunityOwner(() => current);
      const keys: (string | null)[] = [],
        csrf: (string | null)[] = [];
      const transport: typeof fetch = async (url, init) => {
        const headers = new Headers(init?.headers);
        if (String(url) === "/api/uploads" && init?.method === "POST") {
          keys.push(headers.get("idempotency-key"));
          csrf.push(headers.get("x-csrf-token"));
          if (denied)
            return Response.json(
              { error: "authentication_required" },
              { status: authStatus },
            );
        }
        // The real adapter must read fresh csrf, while the captured request stays unchanged.
        const forwarded = { ...init, headers: new Headers(headers) };
        if (init?.method && init.method !== "GET")
          forwarded.headers.set("x-csrf-token", "csrf-fixture");
        const reply = await api.transport(url, forwarded);
        if (lose && String(url) === "/api/uploads" && init?.method === "POST") {
          lose = false;
          throw new TypeError("Lost committed reserve response");
        }
        return reply;
      };
      const ports = {
        owner,
        store: saved.store,
        http: communityHttp(owner, transport),
      };
      let controller = new CommunitySongController(ports);
      await assert.rejects(controller.prepare(input()));
      const original = saved.value()!;
      denied = true;
      controller = new CommunitySongController(ports);
      await controller.restore();
      await assert.rejects(controller.prepare(), /authentication_required/);
      assert.equal(saved.value()?.pending, "reserve");
      assert.equal(saved.value()?.requestId, original.requestId);
      assert.equal(saved.value()?.bodyDigest, original.bodyDigest);
      assert.equal(saved.value()?.files.audio, original.files.audio);
      const before = api.calls.length;
      current = {
        ...current,
        session: { ...current.session, csrf: "reconnected-csrf" },
      };
      denied = false;
      await controller.prepare();
      assert.equal(keys.length, 3);
      assert.ok(keys.every((key) => key === original.requestId));
      assert.deepEqual(csrf, [
        "csrf-fixture",
        "csrf-fixture",
        "reconnected-csrf",
      ]);
      assert.equal(
        api.calls
          .slice(before)
          .filter(
            (call) => call.method === "POST" && call.path === "/api/uploads",
          )[0].body,
        JSON.stringify(original.body),
      );
      assert.equal(saved.value()?.submissionId, submissionId);
      owner.dispose();
    },
  );

test(
  "same-owner pause retains ignored late master reply; explicit reload reads then continues only missing stems",
  { timeout: 4000 },
  async () => {
    const current = context(),
      owner = captureCommunityOwner(() => current),
      saved = memory(),
      api = server();
    let release!: () => void,
      entered!: () => void,
      changed = 0;
    const barrier = new Promise<void>((resolve) => {
        release = resolve;
      }),
      started = new Promise<void>((resolve) => {
        entered = resolve;
      });
    const ports = {
      owner,
      store: saved.store,
      http: communityHttp(owner, async (url, init) => {
        const reply = await api.transport(url, init);
        if (String(url).endsWith("/audio")) {
          entered();
          await barrier;
        }
        return reply;
      }),
      onChange: () => {
        changed++;
      },
    };
    let controller = new CommunitySongController(ports);
    const attempt = controller.prepare(input()).then(
      () => null,
      (error) => error,
    );
    await started;
    controller.pause();
    const notifications = changed;
    release();
    assert.ok(await attempt);
    assert.equal(changed, notifications);
    assert.equal(saved.value()?.master, true);
    const before = api.calls.length;
    controller = new CommunitySongController(ports);
    await controller.restore();
    assert.ok(api.calls.slice(before).every((call) => call.method === "GET"));
    await controller.prepare();
    assert.equal(
      api.calls.filter((call) => call.path.endsWith("/audio")).length,
      1,
    );
    assert.deepEqual(saved.value()?.stems, {
      instrumental: true,
      vocals: true,
    });
    owner.dispose();
  },
);

test(
  "canonical job alone is not publication; held/failed are nonretryable and unknown closure retains original record",
  { timeout: 4000 },
  async () => {
    const current = context(),
      owner = captureCommunityOwner(() => current),
      saved = memory(),
      api = server();
    let hideFeed = true;
    const controller = new CommunitySongController({
      owner,
      store: saved.store,
      http: communityHttp(owner, async (url, init) => {
        if (String(url) === "/api/feed" && hideFeed)
          return Response.json(current.feed);
        return api.transport(url, init);
      }),
    });
    await controller.prepare(input());
    await controller.publish();
    await assert.rejects(controller.close());
    assert.equal(saved.value()?.jobId, jobId);
    api.phase("published");
    assert.equal((await controller.observe()).status, "reconciling");
    hideFeed = false;
    assert.equal((await controller.observe()).status, "published");
    for (const phase of ["held", "failed"]) {
      api.phase(phase);
      assert.deepEqual(await controller.observe(), {
        status: "processing_failed",
        submissionId,
        reasonCode: phase,
        retryable: false,
        ...(phase === "held" ? { held: true } : {}),
      });
      await assert.rejects(controller.resume());
    }
    await controller.close();
    assert.equal(saved.value(), null);
    owner.dispose();
  },
);

test(
  "readMobileSong uses one live proof per mobile pick, protects feed/abort/owner boundaries, and keeps later proofs fresh",
  { timeout: 6000 },
  async () => {
    const bytes = new TextEncoder().encode("mobile single-proof guide bytes");
    const goodHash = await fileHash(new Blob([bytes]));
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const hadOwnDigest = Object.prototype.hasOwnProperty.call(
      crypto.subtle,
      "digest",
    );
    const origDigest = crypto.subtle.digest;
    const created: string[] = [];
    const revoked: string[] = [];
    let urlSeq = 0;
    let onCreateUrl: (() => void) | undefined;
    let onDigest: (() => Promise<void> | void) | undefined;
    URL.createObjectURL = () => {
      const next = `blob:mobile-test-${++urlSeq}`;
      created.push(next);
      onCreateUrl?.();
      return next;
    };
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
    };
    crypto.subtle.digest = async (...args) => {
      await onDigest?.();
      return origDigest.apply(crypto.subtle, args);
    };

    try {
      const makeFixture = (options?: {
        origin?: string;
        onProof?: () => Promise<void> | void;
        ignoreProofAbort?: boolean;
        onAudio?: () => Promise<void> | void;
        audioBytes?: () => Uint8Array<ArrayBuffer>;
        streamAudio?: (signal?: AbortSignal | null) => Response;
      }) => {
        const current = context();
        if (options?.origin) current.community = { ...current.community, origin: options.origin };
        const tx = "0x" + "7".repeat(64);
        current.feed = {
          schema: "pirate.community-feed/1",
          communityId: community,
          posts: [
            {
              schema: "pirate.community-post/1",
              transactionHash: tx,
              audioUrl: `/api/public/posts/${postId}/audio`,
              manifest: {
                schema: "pirate.community-post/1",
                postId,
                authorId: author,
                title: "Midnight Waves",
                lyrics: "lines",
                audio: { uri: "ipfs://audio", sha256: goodHash, byteLength: bytes.byteLength, mediaType: "audio/mpeg" },
              },
            },
          ],
        } as unknown as CommunityHostContext["feed"];
        const owner = captureCommunityOwner(() => current);
        const proofs: string[] = [];
        const audios: string[] = [];
        const transport: typeof fetch = async (url, init) => {
          const target = String(url);
          if (target.endsWith("/proof")) {
            proofs.push(target);
            await options?.onProof?.();
            if (!options?.ignoreProofAbort) init?.signal?.throwIfAborted();
            return Response.json({
              schema: "pirate.community-publication-proof/1",
              transactionHash: tx,
              post: {
                communityId: community,
                postId,
                authorId: author,
                revision: 5,
                media: [{ role: "audio", sha256: goodHash, byteLength: bytes.byteLength }],
              },
            });
          }
          if (target.endsWith("/audio")) {
            audios.push(target);
            await options?.onAudio?.();
            init?.signal?.throwIfAborted();
            if (options?.streamAudio) return options.streamAudio(init?.signal);
            const payload = options?.audioBytes ? options.audioBytes() : bytes;
            return new Response(payload, { headers: { "content-type": "audio/mpeg" } });
          }
          return new Response("not found", { status: 404 });
        };
        const { ports } = createCommunityVideoPorts({
          owner,
          http: communityHttp(owner, transport),
          media: mediaClient(() => current.session.csrf, transport),
          storage: unavailableStorage,
          transport,
        });
        return { current, owner, ports, proofs, audios };
      };

      // 1. Mobile HTTPS preview followed by Use: 1 proof + 1 audio per pick, waveform abort
      //    leaves playback URL usable, pick abort revokes once, and prepareGuideSource on the
      //    same owner still requests a fresh live proof.
      {
        const f = makeFixture();
        const previewAbort = new AbortController();
        const preview = await f.ports.readMobileSong!(
          { kind: "post", postId, communityId: community },
          previewAbort.signal,
        );
        assert.equal(f.proofs.length, 1);
        assert.equal(f.audios.length, 1);
        assert.equal(preview.title, "Midnight Waves");
        assert.match(preview.audioUrl, /^blob:mobile-test-/);

        // Cancelling waveform read alone rejects readBytes without revoking playback URL.
        const waveAbort = new AbortController();
        waveAbort.abort(new DOMException("cancel waveform", "AbortError"));
        await assert.rejects(preview.readBytes!(waveAbort.signal));
        assert.equal(revoked.length, 0);
        const readBlob = await preview.readBytes!(new AbortController().signal);
        assert.equal(await readBlob.text(), "mobile single-proof guide bytes");

        // Ending preview revokes preview URL exactly once.
        previewAbort.abort();
        previewAbort.abort();
        assert.deepEqual(revoked, [preview.audioUrl]);

        // Use starts a second separate read (1 fresh proof + 1 audio, total 2 proofs).
        const useAbort = new AbortController();
        const chosen = await f.ports.readMobileSong!(
          { kind: "post", postId, communityId: community },
          useAbort.signal,
        );
        assert.equal(f.proofs.length, 2);
        assert.equal(f.audios.length, 2);
        assert.notEqual(chosen.audioUrl, preview.audioUrl);

        // prepareGuideSource on the same live owner still requests a fresh proof and audio.
        const guide = await f.ports.prepareGuideSource(postId, new AbortController().signal);
        assert.equal(f.proofs.length, 3);
        assert.equal(f.audios.length, 3);
        assert.notEqual(guide.url, chosen.audioUrl);
        guide.release();
        assert.deepEqual(revoked, [preview.audioUrl, guide.url]);

        // Owner disposal revokes the active URL once even if pick signal is not aborted.
        f.owner.dispose();
        assert.deepEqual(revoked, [preview.audioUrl, guide.url, chosen.audioUrl]);
        useAbort.abort();
        assert.deepEqual(revoked, [preview.audioUrl, guide.url, chosen.audioUrl]);
      }

      // 2. Non-HTTPS origin returns direct URL with 1 proof, 0 audio fetches, 0 Blob URLs,
      //    and still rejects if aborted during proof even when transport ignores cancellation.
      {
        const beforeCreated = created.length;
        const f = makeFixture({ origin: "http://fixture.invalid" });
        const result = await f.ports.readMobileSong!(
          { kind: "post", postId },
          new AbortController().signal,
        );
        assert.equal(f.proofs.length, 1);
        assert.equal(f.audios.length, 0);
        assert.equal(result.audioUrl, `http://fixture.invalid/api/public/posts/${postId}/audio`);
        assert.equal(result.readBytes, undefined);
        assert.equal(created.length, beforeCreated);
        f.owner.dispose();

        const abortHttp = new AbortController();
        const fAbort = makeFixture({
          origin: "http://fixture.invalid",
          ignoreProofAbort: true,
          onProof: () => {
            abortHttp.abort(new DOMException("left http proof", "AbortError"));
          },
        });
        await assert.rejects(
          fAbort.ports.readMobileSong!({ kind: "post", postId }, abortHttp.signal),
          /left http proof/,
        );
        assert.equal(fAbort.audios.length, 0);
        assert.equal(created.length, beforeCreated);
        fAbort.owner.dispose();
      }

      // 3. Invalid request kind, mismatched communityId, or pre-aborted signal rejects before network.
      {
        const f = makeFixture();
        await assert.rejects(
          f.ports.readMobileSong!({ kind: "slug", slug: "midnight" }, new AbortController().signal),
          /canonical Post IDs only/,
        );
        await assert.rejects(
          f.ports.readMobileSong!(
            { kind: "post", postId, communityId: "0x" + "9".repeat(64) },
            new AbortController().signal,
          ),
          /scope changed/,
        );
        const alreadyAborted = new AbortController();
        alreadyAborted.abort(new DOMException("already cancelled", "AbortError"));
        await assert.rejects(
          f.ports.readMobileSong!({ kind: "post", postId }, alreadyAborted.signal),
          /already cancelled/,
        );
        assert.equal(f.proofs.length, 0);
        assert.equal(f.audios.length, 0);
        f.owner.dispose();
      }

      // 4. Corrupt bytes (digest mismatch) reject with zero Blob URL created.
      {
        const beforeCreated = created.length;
        const f = makeFixture({ audioBytes: () => new Uint8Array(bytes.byteLength).fill(1) });
        await assert.rejects(
          f.ports.readMobileSong!({ kind: "post", postId }, new AbortController().signal),
          /digest changed/,
        );
        assert.equal(created.length, beforeCreated);
        f.owner.dispose();
      }

      // 5. Abort during proof, during audio stream pull, and while SHA-256 digest is pending
      //    all reject with 0 Blob URLs allocated.
      {
        const beforeCreated = created.length;
        const abortProof = new AbortController();
        const fProof = makeFixture({
          onProof: () => { abortProof.abort(new DOMException("left proof", "AbortError")); },
        });
        await assert.rejects(fProof.ports.readMobileSong!({ kind: "post", postId }, abortProof.signal));
        assert.equal(fProof.audios.length, 0);
        fProof.owner.dispose();

        const abortStream = new AbortController();
        const fStream = makeFixture({
          streamAudio: () =>
            new Response(
              new ReadableStream({
                pull(controller) {
                  controller.enqueue(bytes.slice(0, 4));
                  abortStream.abort(new DOMException("left stream", "AbortError"));
                  controller.enqueue(bytes.slice(4));
                  controller.close();
                },
              }),
            ),
        });
        await assert.rejects(fStream.ports.readMobileSong!({ kind: "post", postId }, abortStream.signal));
        fStream.owner.dispose();

        const abortDigest = new AbortController();
        let digestEntered!: () => void;
        const waitDigestEntered = new Promise<void>((resolve) => {
          digestEntered = resolve;
        });
        let releaseDigest!: () => void;
        const waitReleaseDigest = new Promise<void>((resolve) => {
          releaseDigest = resolve;
        });
        onDigest = async () => {
          digestEntered();
          await waitReleaseDigest;
        };
        const fDigest = makeFixture();
        try {
          const pending = fDigest.ports.readMobileSong!({ kind: "post", postId }, abortDigest.signal);
          await waitDigestEntered;
          abortDigest.abort(new DOMException("left digest", "AbortError"));
          releaseDigest();
          await assert.rejects(pending, /left digest/);
        } finally {
          onDigest = undefined;
          fDigest.owner.dispose();
        }
        assert.equal(created.length, beforeCreated);
      }

      // 6. Feed identity change while proof is pending fails closed with 0 audio starts and 0 Blob URLs.
      for (const mutation of ["remove", "rename"] as const) {
        const beforeCreated = created.length;
        let target!: ReturnType<typeof makeFixture>;
        target = makeFixture({
          onProof: () => {
            if (mutation === "remove") {
              target.current.feed = { ...target.current.feed, posts: [] };
            } else {
              (target.current.feed.posts[0]!.manifest as { title: string }).title = "Renamed During Proof";
            }
          },
        });
        await assert.rejects(
          target.ports.readMobileSong!({ kind: "post", postId }, new AbortController().signal),
        );
        assert.equal(target.audios.length, 0, mutation);
        assert.equal(created.length, beforeCreated, mutation);
        target.owner.dispose();
      }

      // 7. Feed disappearance, duplication, in-place title mutation, and owner disposal mid-audio fail closed with 0 Blob URLs.
      for (const mutation of ["remove", "duplicate", "rename", "dispose"] as const) {
        const beforeCreated = created.length;
        let target!: ReturnType<typeof makeFixture>;
        target = makeFixture({
          onAudio: () => {
            if (mutation === "remove") {
              target.current.feed = { ...target.current.feed, posts: [] };
            } else if (mutation === "duplicate") {
              target.current.feed = {
                ...target.current.feed,
                posts: [target.current.feed.posts[0]!, target.current.feed.posts[0]!],
              };
            } else if (mutation === "rename") {
              (target.current.feed.posts[0]!.manifest as { title: string }).title = "Corrected Title";
            } else {
              target.owner.dispose();
            }
          },
        });
        await assert.rejects(
          target.ports.readMobileSong!({ kind: "post", postId }, new AbortController().signal),
        );
        assert.equal(created.length, beforeCreated, mutation);
        target.owner.dispose();
      }

      // 8. Post-createObjectURL handoff failure (owner disposal, feed removal, or abort) revokes the allocated Blob URL immediately.
      for (const fault of ["dispose", "remove", "abort"] as const) {
        const beforeCreated: number = created.length;
        const beforeRevoked: number = revoked.length;
        const f = makeFixture();
        const pickAbort = new AbortController();
        onCreateUrl = () => {
          if (fault === "dispose") {
            f.owner.dispose();
          } else if (fault === "remove") {
            f.current.feed = { ...f.current.feed, posts: [] };
          } else {
            pickAbort.abort(new DOMException("aborted at handoff", "AbortError"));
          }
        };
        try {
          await assert.rejects(
            f.ports.readMobileSong!({ kind: "post", postId }, pickAbort.signal),
          );
          assert.equal(created.length, beforeCreated + 1, fault);
          assert.deepEqual(revoked.slice(beforeRevoked), [created[beforeCreated]], fault);
        } finally {
          onCreateUrl = undefined;
          f.owner.dispose();
        }
        assert.deepEqual(revoked.slice(beforeRevoked), [created[beforeCreated]], fault);
      }
    } finally {
      onCreateUrl = undefined;
      onDigest = undefined;
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      if (hadOwnDigest) crypto.subtle.digest = origDigest;
      else delete (crypto.subtle as { digest?: unknown }).digest;
    }
  },
);
