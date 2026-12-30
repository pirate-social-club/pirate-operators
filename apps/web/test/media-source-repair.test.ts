// Prepared, not run by the source actor. Default strip-only node --test;
// real media HTTP adapter and exact adopted machines, explicit memory services.
import { UnreadableCopy } from "../src/media/community-browser-storage.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createActor, waitFor, type ActorRefFrom } from "xstate";
import { mediaClient, MediaHttpError } from "../src/media/client.ts";
import {
  MediaAttemptController,
  MEDIA_ATTEMPT_VERSION,
  digestBytes,
  mediaMayStartOver,
  mediaNeedsStartOver,
  type MediaAttempt,
  type MediaAttemptPorts,
  type MediaAttemptStorage,
} from "../src/media/media-attempt.ts";
import { createMediaOwnerLifetime } from "../src/media/media-owner-lifetime.ts";
import type {
  MediaStatus,
  ReadyMedia,
} from "../../../packages/community-media/contracts.ts";
import {
  createVideoComposerMachine,
  type ComposerOperations,
} from "../src/media/reference/src/features/posts/video-submission/video-composer-machine.ts";
import { createTextSubmissionMachine } from "../src/media/reference/src/features/posts/text-submission/text-submission-machine.ts";
import {
  IdempotencyConflictError,
  TextSubmissionAuthenticationRequiredError,
} from "../src/media/reference/src/features/posts/post-composer/text-submission-transport.ts";
import type { PendingSubmissionEnvelopeV1 } from "../src/media/reference/src/features/posts/post-composer/pending-submission.ts";
import { createPendingSubmissionEnvelope } from "../src/media/reference/src/features/posts/post-composer/pending-submission.ts";
import type { TextContentSubmissionV1 } from "../src/media/reference/src/features/posts/post-composer/text-submission-contract.ts";

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const status = (
  state: MediaStatus["state"],
  extra: Partial<MediaStatus> = {},
): MediaStatus => ({
  id: "media-fixture",
  purpose: "public-feed",
  state,
  canRetry: false,
  expiresAt: 2000000000000,
  ...extra,
});
async function seed(
  pending: MediaAttempt["pending"] = null,
  state: MediaStatus["state"] = "uploading",
): Promise<MediaAttempt> {
  const file = new File(["fixture recording bytes"], "fixture.mp4", {
    type: "video/mp4",
  });
  const intent = {
    requestId: "request-fixture",
    songKey: "song-fixture",
    songRevision: 7,
    recordingSha256: await digestBytes(await file.arrayBuffer()),
    bytes: file.size,
    startSample: 48000,
    durationSamples: 480000,
    purpose: "public-feed" as const,
    publicConsent: true,
  };
  return {
    version: MEDIA_ATTEMPT_VERSION,
    accountId: "account-fixture",
    communityId: "community-fixture",
    file,
    rating: "general",
    song: {
      communityId: "community-fixture",
      songKey: intent.songKey,
      songRevision: 7,
      audioSha256: "a".repeat(64),
      durationSamples: 960000,
      title: "Fixture",
    },
    intent,
    intentDigest: await digestBytes(
      new TextEncoder().encode(JSON.stringify(intent)),
    ),
    status: pending === "reserve" ? null : status(state),
    pending,
  };
}
function ready(record: MediaAttempt): ReadyMedia {
  return {
    version: "pirate.community-media/1",
    id: "media-fixture",
    revision: 9,
    accountId: record.accountId,
    communityId: record.communityId,
    songKey: record.intent.songKey,
    songRevision: record.intent.songRevision,
    audioSha256: record.song.audioSha256,
    recordingSha256: record.intent.recordingSha256,
    startSample: record.intent.startSample,
    durationSamples: record.intent.durationSamples,
    mediaPolicyVersion: "fixture-policy/1",
    purpose: "public-feed",
    readyAt: 1900000000000,
    expiresAt: 2000000000000,
    rendition: {
      sha256: "b".repeat(64),
      bytes: 120,
      durationMs: 10000,
      width: 720,
      height: 1280,
      videoCodec: "h264",
      audioCodec: "aac",
    },
  };
}
function memory(
  record: MediaAttempt | null,
  onSave?: (record: MediaAttempt) => Promise<void> | void,
  afterSave?: (record: MediaAttempt) => void,
) {
  let value: MediaAttempt | null = record,
    revision = 0,
    lock: Promise<unknown> = Promise.resolve();
  const history: MediaAttempt[] = [];
  const storage: MediaAttemptStorage = {
    exclusive<T>(work: () => Promise<T>) {
      const next = lock.then(work);
      lock = next.catch(() => {});
      return next;
    },
    revision: () => revision,
    load: async () => value,
    save: async (next) => {
      await onSave?.(next);
      revision++;
      value = next;
      history.push(next);
      afterSave?.(next);
    },
    remove: async () => {
      revision++;
      value = null;
    },
  };
  return { storage, history, value: () => value };
}
function make(
  store: ReturnType<typeof memory>,
  wire: typeof fetch,
  extra: Partial<MediaAttemptPorts> = {},
) {
  return new MediaAttemptController({
    storage: store.storage,
    accountId: "account-fixture",
    communityId: "community-fixture",
    client: mediaClient(() => "csrf-fixture", wire),
    ...extra,
  });
}

test(
  "MediaHttpError loads under the unchanged strip-only Node entry and retains its fields",
  { timeout: 2000 },
  () => {
    const failure = new MediaHttpError(401, "media_authentication_required");
    assert.equal(failure.status, 401);
    assert.equal(failure.code, "media_authentication_required");
    assert.ok(failure instanceof Error);
    assert.equal(failure.name, "MediaHttpError");
  },
);

test(
  "interrupted-upload withdrawal persists DELETE intent and sends DELETE only",
  { timeout: 2000 },
  async () => {
    const store = memory(await seed("upload"));
    const order: string[] = [];
    const lane = make(store, async (url, init) => {
      order.push(`${init?.method ?? "GET"} ${url}`);
      assert.equal(store.value()?.pending, "withdraw");
      assert.equal(init?.method, "DELETE");
      assert.equal(init.body, undefined);
      return Response.json(status("withdrawn"));
    });
    await lane.withdraw();
    assert.deepEqual(order, ["DELETE /api/media/media-fixture?unless=held"]);
    assert.equal(store.history[0].pending, "withdraw");
    assert.equal(lane.playbackUrl, undefined);
    await lane.discard();
    assert.equal(store.value(), null);
  },
);

for (const late of ["failed", "ready"] as const)
  test(
    `withdrawal preempts ${late} late PUT without retransmission or stale ready callback`,
    { timeout: 2000 },
    async () => {
      const record = await seed("upload");
      const persisted = deferred<void>(),
        putEntered = deferred<void>(),
        put = deferred<Response>(),
        deleteEntered = deferred<void>(),
        deletion = deferred<Response>();
      const store = memory(record, undefined, (next) => {
        if (next.pending === "withdraw") persisted.resolve();
      });
      const order: string[] = [];
      let notified = 0,
        signal: AbortSignal | undefined;
      const lane = make(
        store,
        async (_url, init) => {
          const method = init?.method ?? "GET";
          order.push(method);
          if (method === "GET") return Response.json(status("uploading"));
          if (method === "PUT") {
            signal = init?.signal ?? undefined;
            putEntered.resolve();
            return put.promise;
          }
          assert.equal(method, "DELETE");
          assert.equal(store.value()?.pending, "withdraw");
          deleteEntered.resolve();
          return deletion.promise;
        },
        {
          onReady: () => {
            notified++;
          },
        },
      );
      const uploadOutcome = lane.restore().then(
        () => null,
        (error) => error,
      );
      await putEntered.promise;
      const closing = lane.withdraw();
      assert.equal(lane.playbackUrl, undefined);
      await persisted.promise;
      assert.equal(store.value()?.pending, "withdraw");
      assert.equal(signal?.aborted, true);
      if (late === "failed")
        put.reject(new TypeError("Late PUT failed after abort"));
      else
        put.resolve(
          Response.json(
            status("ready", {
              ready: ready(record),
              playbackUrl: "/api/media/media-fixture/playback",
            }),
          ),
        );
      await deleteEntered.promise;
      assert.ok(await uploadOutcome);
      assert.equal(notified, 0);
      assert.equal(store.value()?.pending, "withdraw");
      if (late === "ready")
        assert.ok(
          store.history.some(
            (next) =>
              next.status?.ready?.revision === 9 && next.pending === "withdraw",
          ),
        );
      assert.deepEqual(order, ["GET", "PUT", "DELETE"]);
      deletion.resolve(Response.json(status("withdrawn")));
      await closing;
      assert.equal(store.value()?.status?.state, "withdrawn");
    },
  );

test(
  "lost reserve identity is reconciled with the same POST only before DELETE; deletion survives reload",
  { timeout: 2000 },
  async () => {
    const record = await seed("reserve"),
      store = memory(record);
    const order: string[] = [],
      bodies: string[] = [];
    let deleteAttempts = 0;
    const wire: typeof fetch = async (_url, init) => {
      order.push(init?.method ?? "GET");
      assert.equal(store.value()?.pending, "withdraw");
      if (init?.method === "POST") {
        bodies.push(String(init.body));
        return Response.json(status("uploading"));
      }
      assert.equal(init?.method, "DELETE");
      if (++deleteAttempts === 1)
        throw new TypeError("Lost DELETE acknowledgement");
      return Response.json(status("revoked"));
    };
    const lane = make(store, wire);
    await assert.rejects(lane.withdraw());
    assert.equal(store.value()?.pending, "withdraw");
    assert.equal(lane.playbackUrl, undefined);
    await assert.rejects(
      lane.begin({
        file: record.file,
        rating: "general",
        song: record.song,
        startSample: 48000,
        durationSamples: 480000,
        publicConsent: false,
      }),
    );
    assert.deepEqual(order, ["POST", "DELETE"]);
    assert.equal(bodies[0], JSON.stringify(record.intent));
    const reloaded = make(store, wire);
    await reloaded.restore();
    await reloaded.discard();
    assert.deepEqual(order, ["POST", "DELETE", "DELETE"]);
    assert.equal(store.value(), null);
  },
);

test(
  "withdrawal during canonical GET prevents its late uploading reply from starting PUT",
  { timeout: 2000 },
  async () => {
    const entered = deferred<void>(),
      response = deferred<Response>(),
      persisted = deferred<void>();
    const store = memory(await seed("upload"), undefined, (record) => {
      if (record.pending === "withdraw") persisted.resolve();
    });
    const order: string[] = [];
    const lane = make(store, async (_url, init) => {
      const method = init?.method ?? "GET";
      order.push(method);
      if (method === "GET") {
        entered.resolve();
        return response.promise;
      }
      assert.equal(method, "DELETE");
      return Response.json(status("withdrawn"));
    });
    const prior = lane.restore().then(
      () => null,
      (error) => error,
    );
    await entered.promise;
    const closing = lane.withdraw();
    await persisted.promise;
    response.resolve(Response.json(status("uploading")));
    assert.ok(await prior);
    await closing;
    assert.deepEqual(order, ["GET", "DELETE"]);
    assert.equal(store.value()?.status?.state, "withdrawn");
  },
);

test(
  "auth during identity-only withdrawal keeps the delete marker through reauthentication",
  { timeout: 2000 },
  async () => {
    const record = await seed("reserve"),
      store = memory(record);
    let held = true;
    const order: string[] = [],
      bodies: string[] = [];
    const wire: typeof fetch = async (_url, init) => {
      order.push(init?.method ?? "GET");
      if (init?.method === "POST") {
        bodies.push(String(init.body));
        if (held)
          return Response.json(
            { error: "media_authentication_required" },
            { status: 401 },
          );
        return Response.json(status("uploading"));
      }
      assert.equal(init?.method, "DELETE");
      return Response.json(status("withdrawn"));
    };
    await assert.rejects(make(store, wire).withdraw());
    assert.equal(store.value()?.pending, "withdraw");
    assert.equal(store.value()?.authenticationHold, true);
    held = false;
    const reloaded = make(store, wire);
    await reloaded.restore();
    await reloaded.discard();
    assert.deepEqual(order, ["POST", "POST", "DELETE"]);
    assert.equal(bodies[0], bodies[1]);
    assert.equal(store.value(), null);
  },
);

for (const authStatus of [401, 403])
  test(
    `lost reserve then ${authStatus} retains immutable envelope until same-account reconciliation`,
    { timeout: 2000 },
    async () => {
      const record = await seed("reserve"),
        store = memory(record);
      let attempt = 0,
        csrf = "old-session";
      const bodies: string[] = [],
        tokens: (string | null)[] = [];
      const client = mediaClient(
        () => csrf,
        async (_url, init) => {
          assert.equal(init?.method, "POST");
          bodies.push(String(init.body));
          tokens.push(new Headers(init.headers).get("x-csrf-token"));
          if (++attempt === 1)
            throw new TypeError("Reservation committed, acknowledgement lost");
          if (attempt === 2)
            return Response.json(
              { error: "media_authentication_required" },
              { status: authStatus },
            );
          return Response.json(status("uploading"));
        },
      );
      const lane = make(
        store,
        async () => {
          throw new Error("Unused transport");
        },
        { client },
      );
      await assert.rejects(lane.restore());
      await assert.rejects(lane.restore());
      assert.equal(store.value()?.pending, "reserve");
      assert.equal(store.value()?.authenticationHold, true);
      assert.equal(store.value()?.intentDigest, record.intentDigest);
      assert.equal(store.value()?.file, record.file);
      await assert.rejects(lane.discard());
      await assert.rejects(
        lane.begin({
          file: record.file,
          rating: "general",
          song: record.song,
          startSample: 48000,
          durationSamples: 480000,
          publicConsent: false,
        }),
      );
      assert.equal(attempt, 2);
      csrf = "reauthenticated-session";
      await lane.restore();
      assert.equal(store.value()?.pending, null);
      assert.equal(store.value()?.authenticationHold, undefined);
      assert.equal(store.value()?.status?.id, "media-fixture");
      assert.ok(bodies.every((body) => body === JSON.stringify(record.intent)));
      assert.deepEqual(tokens, [
        "old-session",
        "old-session",
        "reauthenticated-session",
      ]);
    },
  );

test(
  "only a first-dispatch definitive refusal allows discard; an uncertain prior dispatch does not",
  { timeout: 2000 },
  async () => {
    for (const previouslyDispatched of [false, true]) {
      const store = memory({
        ...(await seed("reserve")),
        commandDispatched: previouslyDispatched,
      });
      const lane = make(store, async () =>
        Response.json({ error: "media_invalid_intent" }, { status: 400 }),
      );
      await assert.rejects(lane.restore());
      if (previouslyDispatched) {
        assert.equal(store.value()?.pending, "reserve");
        await assert.rejects(lane.discard());
      } else {
        assert.equal(store.value()?.pending, null);
        await lane.discard();
        assert.equal(store.value(), null);
      }
    }
  },
);

// The host is full. Ways that can strand an author: the refusal reads as an
// unknown result, which only repeats; the video cannot be let go; it cannot be
// sent once there is room; or another 429 is taken for a refusal.
test("a full host settles the reservation; the video can be let go or sent again as it was", { timeout: 2000 }, async () => {
  for (const next of ["discard", "submit"] as const) {
    const store = memory({ ...(await seed("reserve")), commandDispatched: true, status: null }),
      requests: string[] = [];
    let full = true;
    const lane = make(store, async (_input, init) => {
      if (init?.method === "PUT") return Response.json(status("processing"));
      if (init?.body) requests.push(String(init.body));
      return full
        ? Response.json({ error: "media_capacity_full" }, { status: 429 })
        : Response.json(status("uploading"));
    });
    await assert.rejects(lane.restore());
    assert.equal(store.value()?.pending, null);
    assert.equal(mediaNeedsStartOver(store.value()), false);
    if (next === "discard") {
      await lane.startOver();
      assert.equal(store.value(), null);
      continue;
    }
    await assert.rejects(lane.submit());
    assert.equal(store.value()?.pending, null);
    full = false;
    assert.equal((await lane.submit())?.state, "processing");
    assert.equal(store.value()?.rejection, undefined);
    assert.equal(new Set(requests).size, 1);
  }
  const store = memory({ ...(await seed("reserve")), status: null });
  await assert.rejects(make(store, async () => Response.json({ error: "rate_limited" }, { status: 429 })).restore());
  assert.equal(store.value()?.pending, "reserve");
});

// A post the community or the song does not allow. Ways that can strand an
// author: it reads as a lost sign-in, which no sign-in ends; the video cannot be
// let go; or posting is allowed again and the same video cannot be sent. No byte
// leaves before a reservation is answered, so even one whose answer was lost
// has published nothing.
test("a refused post is settled, not a lost sign-in", { timeout: 2000 }, async () => {
  for (const [code, again] of [["media_public_posting_not_permitted", true], ["derivative_video_blocked", false]] as const)
    for (const commandDispatched of [false, true]) {
      const store = memory({ ...(await seed("reserve")), commandDispatched, status: null });
      let allowed = false;
      const lane = make(store, async (_input, init) =>
        init?.method === "PUT"
          ? Response.json(status("processing"))
          : allowed
            ? Response.json(status("uploading"))
            : Response.json({ error: code }, { status: 403 }),
      );
      await assert.rejects(lane.restore());
      assert.equal(store.value()?.authenticationHold, false);
      assert.equal(store.value()?.pending, null);
      assert.equal(store.value()?.rejection, code);
      assert.equal(mediaNeedsStartOver(store.value()), !again);
      if (again) {
        await assert.rejects(lane.submit());
        allowed = true;
        assert.equal((await lane.submit())?.state, "processing");
        continue;
      }
      await lane.startOver();
      assert.equal(store.value(), null);
    }
});

// A full host at the upload or at a retry. The page must show that reason and
// not an unknown result, and the same press must work once there is a place.
test("a place refused at the upload or a retry is named, and the video goes later", { timeout: 2000 }, async () => {
  for (const state of ["uploading", "failed"] as const) {
    const before = status(state, { canRetry: state === "failed" });
    const store = memory({ ...(await seed(null, state)), status: before });
    let full = true;
    const lane = make(store, async (_input, init) =>
      (init?.method ?? "GET") === "GET"
        ? Response.json(before)
        : full
          ? Response.json({ error: "media_capacity_full_community" }, { status: 429 })
          : Response.json(status("processing")));
    await assert.rejects(lane.submit(), /media_capacity_full_community|Too many videos/);
    assert.equal(store.value()?.pending, null);
    assert.equal(store.value()?.rejection, "media_capacity_full_community");
    assert.equal(mediaNeedsStartOver(store.value()), false);
    assert.equal(mediaMayStartOver(store.value()), true);
    full = false;
    assert.equal((await lane.submit())?.state, "processing");
  }
});

test("a refused retry keeps the failed video, and letting it go withdraws it from the host", { timeout: 2000 }, async () => {
  const failed = status("failed", { canRetry: true });
  const store = memory({ ...(await seed(null, "failed")), status: failed }),
    order: string[] = [];
  const lane = make(store, async (_input, init) => {
    order.push(init?.method ?? "GET");
    if (init?.method === "POST")
      return Response.json({ error: "media_public_posting_not_permitted" }, { status: 403 });
    return Response.json(init?.method === "DELETE" ? status("withdrawn") : failed);
  });
  await assert.rejects(lane.submit());
  assert.equal(store.value()?.authenticationHold, false);
  assert.equal(mediaNeedsStartOver(store.value()), false);
  await lane.startOver();
  assert.equal(store.value(), null);
  assert.deepEqual(order, ["GET", "POST", "DELETE"]);
});

test("a failure the same bytes would repeat asks for another video", async () => {
  const failed = (error: string) => status("failed", { canRetry: true, error });
  const record = await seed(null, "failed");
  assert.equal(mediaNeedsStartOver({ ...record, status: failed("media_video_invalid") }), true);
  assert.equal(mediaNeedsStartOver({ ...record, status: failed("media_render_timeout") }), false);
});

// The host has the whole video, by an answer just received. Forgetting the copy
// here must send nothing: a request to remove it would take down the post.
test("opening a new video lets go of the last one only when the host says now that it holds it", { timeout: 2000 }, async () => {
  const open = async (record: MediaAttempt, answer: () => Response) => {
    const store = memory(record);
    const lane = make(store, async (_url, init) => {
      assert.equal(init?.method ?? "GET", "GET");
      return answer();
    });
    return { store, lane, opened: await lane.openNew() };
  };
  const down = () => Response.json({ error: "media_service_unavailable" }, { status: 503 });
  const signedOut = () => Response.json({ error: "media_authentication_required" }, { status: 401 });
  for (const state of ["queued", "processing"] as const) {
    const { store, opened } = await open(await seed(null, "queued"), () => Response.json(status(state)));
    assert.deepEqual([store.value(), opened], [null, null]);
  }
  // The PUT reached the host but the page never received its reply.
  const lost = await seed("upload");
  const recovered = await open(lost, () => Response.json(status("processing", {
    steps: [{ key: "saving", state: "current", startedAt: 1000 }],
  })));
  assert.equal(recovered.opened?.file, lost.file);
  assert.equal(recovered.opened?.pending, null);
  assert.equal(recovered.store.value()?.file, lost.file);
  // Without an answer the copy stays, and the page is free for a new video.
  for (const answer of [down, signedOut]) {
    const { store, lane, opened } = await open(await seed(null, "queued"), answer);
    assert.deepEqual([opened, lane.current], [null, null]);
    assert.ok(store.value());
  }
  const held = await open({ ...(await seed(null, "queued")), authenticationHold: true }, down);
  assert.equal(held.opened, null);
  assert.ok(held.store.value());
  // Failed since: it comes back with its reason.
  const failed = await open(await seed(null, "queued"), () =>
    Response.json(status("failed", { canRetry: true, error: "media_render_timeout" })));
  assert.equal(failed.opened?.status?.state, "failed");
  assert.ok(failed.store.value());
  // One the host may not have is never let go.
  const unsent = memory(await seed("upload"));
  await assert.rejects(make(unsent, async () => down()).openNew());
  assert.ok(unsent.value());
});

// Every state a stored copy can have, what the host says of that video now, and
// what a member gets. The rule: no row is a dead end. Either New video opens at
// the song, or it shows the last video with a button that ends in "sent" or
// "gone". Each row is run against the controller below.
//
//   New video   "song": opens at the song; the copy is let go, or, where the row
//               says "stays", kept because the host gave no answer.
//               "kept": shows the last video.
//   Post        from a page that chose another video before it knew of this copy.
//               "posts": lets the copy go and posts. "waits": sends nothing and
//               says to open New video, which is the column before it.
//   Try again   "sent": the host has the video. "receiving": the host is still
//               taking it; it has it or expires it within an hour. "refused": it
//               cannot be sent, and Start over is there. "signed out": the copy
//               stays and the page asks to sign in. "-": not offered.
//   Start over  "gone": the copy is removed, and what the host had is withdrawn.
//               "kept": the host could not be asked, so the copy stays.
//               "-": not offered yet; Try again is.
//
// A finished recording the host never had is never left with Start over alone,
// unless the host refuses that very recording or its song.
//
// restore() asks and repeats as New video does, also through a sign-in hold, and
// never lets a copy go. No page calls it: New video is openNew().
// The rows are one tab. Two tabs over one copy have their own test below.
// Not a state of the video, so not in the table: a copy that cannot be read at
// all (its bytes or its version changed). It has its own test below.
type Column = "song" | "song, stays" | "kept";
type Row = readonly [
  copy: string,
  saved: Partial<MediaAttempt> | null,
  host: Partial<Record<"video" | "reserve" | "upload" | "retry" | "read", string>> & { session?: "other" },
  newVideo: Column,
  post: "posts" | "waits",
  tryAgain: "sent" | "receiving" | "refused" | "signed out" | "-",
  startOver: "gone" | "kept" | "-",
];
const COPIES: readonly Row[] = (() => {
  const none = null,
    lost = { status: null, pending: "reserve", commandDispatched: true } as const,
    hold = { authenticationHold: true } as const,
    at = (state: MediaStatus["state"], extra: Partial<MediaStatus> = {}) => ({ status: status(state, extra) }),
    again = at("failed", { canRetry: true }),
    deleting = { pending: "withdraw", commandDispatched: true } as const;
  return [
    ["none", none, {}, "song", "posts", "-", "-"],

    // Reserving. No byte is sent before the answer, so nothing can be posted.
    ["reserve not sent yet", { ...lost, commandDispatched: false }, {}, "kept", "waits", "sent", "-"],
    ["reserve, answer lost", lost, {}, "kept", "waits", "sent", "-"],
    ["reserve, answer lost, song withdrawn since", lost, { reserve: "410 media_unavailable" }, "kept", "waits", "refused", "gone"],
    ["reserve, answer lost, song changed since", lost, { reserve: "409 media_song_publication_required" }, "kept", "waits", "refused", "gone"],
    ["reserve, answer lost, not allowed", lost, { reserve: "403 derivative_video_blocked" }, "kept", "waits", "-", "gone"],
    // Each limit of the host: no room, unfinished videos, the community's, the
    // owner's stop, today's.
    ...["", "_unfinished", "_community", "_members_stopped", "_today"].flatMap((limit): Row[] => {
      const code = `media_capacity_full${limit}`;
      return [
        [`reserve, answer lost, ${code}`, lost, { reserve: `429 ${code}` }, "kept", "waits", "refused", "gone"],
        [`reserve refused, was ${code}`, { ...lost, pending: null, commandDispatched: false, rejection: code }, {}, "kept", "waits", "sent", "gone"],
        [`withdraw of a lost reserve, ${code}`, { status: null, ...deleting }, { reserve: `429 ${code}` }, "kept", "waits", "refused", "gone"],
      ];
    }),
    ["reserve, signed out then", { ...lost, ...hold }, {}, "kept", "waits", "sent", "gone"],
    ["reserve refused", { ...lost, pending: null, commandDispatched: false, rejection: "media_unavailable" }, {}, "kept", "waits", "-", "gone"],

    // Sending.
    ["uploading", at("uploading"), {}, "kept", "waits", "sent", "-"],
    ["uploading, signed out then", { ...at("uploading"), ...hold }, {}, "kept", "waits", "sent", "-"],
    ["uploading, stopped", { ...at("uploading"), stopped: true }, {}, "kept", "waits", "sent", "gone"],
    ["uploading, file refused", at("uploading"), { upload: "422 media_recording_mismatch" }, "kept", "waits", "refused", "-"],
    ["uploading, stopped, upload answer lost", { ...at("uploading"), pending: "upload", stopped: true }, {}, "kept", "waits", "sent", "gone"],
    ["uploading, file was refused", { ...at("uploading"), rejection: "media_recording_mismatch" }, { upload: "422 media_recording_mismatch" }, "kept", "waits", "refused", "-"],
    // The places or the room were taken while the file was on its way.
    ...["", "_community", "_members_stopped"].flatMap((limit): Row[] => [
      [`uploading, media_capacity_full${limit}`, at("uploading"), { upload: `429 media_capacity_full${limit}` }, "kept", "waits", "refused", "-"],
      [`uploading, was media_capacity_full${limit}`, { ...at("uploading"), rejection: `media_capacity_full${limit}` }, {}, "kept", "waits", "sent", "-"],
      [`retry, media_capacity_full${limit}`, again, { retry: `429 media_capacity_full${limit}` }, "kept", "waits", "refused", "gone"],
    ]),
    ["uploading, song changed since", at("uploading"), { upload: "409 media_song_revision_changed" }, "kept", "waits", "refused", "-"],
    // The host never had it: the same recording goes under a new reservation.
    ["uploading, hour over", at("uploading"), { video: "expired, never arrived" }, "kept", "waits", "sent", "gone"],
    ["uploading, hour over, song withdrawn since", at("uploading"), { video: "expired, never arrived", reserve: "410 media_unavailable" }, "kept", "waits", "refused", "gone"],
    ["uploading, hour over while sending", at("uploading"), { upload: "410 media_upload_expired" }, "kept", "waits", "refused", "-"],
    ["uploading, was refused after the hour", { ...at("uploading"), rejection: "media_upload_expired" }, { video: "expired, never arrived" }, "kept", "waits", "sent", "gone"],
    ["uploading, unknown to the host", at("uploading"), { video: "unknown" }, "kept", "waits", "sent", "gone"],
    ["upload, answer lost, hour over", { ...at("uploading"), pending: "upload" }, { video: "expired, never arrived" }, "kept", "waits", "sent", "gone"],
    // It did arrive, was posted, and its time is over: not sent a second time.
    ["upload, answer lost, expired since", { ...at("uploading"), pending: "upload" }, { video: "expired" }, "kept", "waits", "-", "gone"],
    ["upload, answer lost, song changed since", { ...at("uploading"), pending: "upload" }, { upload: "409 media_song_revision_changed" }, "kept", "waits", "-", "gone"],
    ["upload, answer lost, nothing arrived", { ...at("uploading"), pending: "upload" }, {}, "song", "waits", "-", "-"],
    ["upload, answer lost, host taking it", { ...at("uploading"), pending: "upload" }, { video: "receiving" }, "kept", "waits", "receiving", "-"],
    ["upload, answer lost, host has it", { ...at("uploading"), pending: "upload" }, { video: "queued" }, "song", "waits", "-", "-"],
    ["upload, answer lost, failed since", { ...at("uploading"), pending: "upload" }, { video: "failed, retry" }, "kept", "waits", "sent", "gone"],
    ["upload, signed out then", { ...at("uploading"), pending: "upload", ...hold }, {}, "kept", "waits", "sent", "gone"],
    ["receiving", at("receiving"), {}, "kept", "waits", "receiving", "-"],
    ["receiving, stopped", { ...at("receiving"), stopped: true }, {}, "kept", "waits", "receiving", "gone"],
    ["receiving, hour over", at("receiving"), { video: "expired, never arrived" }, "kept", "waits", "sent", "gone"],
    ["receiving, host has it", at("receiving"), { video: "processing" }, "song", "waits", "-", "-"],

    // The host had it when last asked. With or without a hold it is asked again.
    ...([["", {}], [", signed out then", hold]] as const).flatMap(([label, held]): Row[] => [
      ...(["queued", "processing", "ready"] as const).map((state): Row =>
        [`${state}${label}`, { ...at(state), ...held }, {}, "song", "posts", "-", "-"]),
      [`queued${label}, failed since`, { ...at("queued"), ...held }, { video: "failed, retry" }, "kept", "waits", "sent", "gone"],
      [`queued${label}, failed for good since`, { ...at("queued"), ...held }, { video: "failed" }, "kept", "waits", "-", "gone"],
      [`queued${label}, withdrawn since`, { ...at("queued"), ...held }, { video: "withdrawn" }, "kept", "waits", "-", "gone"],
      [`queued${label}, removed since`, { ...at("queued"), ...held }, { video: "revoked" }, "kept", "waits", "-", "gone"],
      [`queued${label}, expired since`, { ...at("queued"), ...held }, { video: "expired" }, "kept", "waits", "-", "gone"],
      [`queued${label}, unknown to the host`, { ...at("queued"), ...held }, { video: "unknown" }, "kept", "waits", "sent", "gone"],
      // Without an answer nothing is let go. The next New video or Post asks again.
      [`queued${label}, host down`, { ...at("queued"), ...held }, { read: "503 media_service_unavailable" }, "song, stays", "waits", "-", "-"],
      [`queued${label}, signed out`, { ...at("queued"), ...held }, { read: "401 media_authentication_required" }, "song, stays", "waits", "-", "-"],
    ]),

    // Failed.
    ["failed", again, {}, "kept", "waits", "sent", "gone"],
    ["failed, host has it again", again, { video: "queued" }, "song", "waits", "-", "-"],
    ["failed, withdrawn since", again, { video: "withdrawn" }, "kept", "waits", "-", "gone"],
    ["failed, unknown to the host", again, { video: "unknown" }, "kept", "waits", "sent", "gone"],
    ["failed, song changed since", again, { retry: "409 media_song_revision_changed" }, "kept", "waits", "refused", "gone"],
    ["failed, signed out then", { ...again, ...hold }, {}, "kept", "waits", "sent", "gone"],
    ["failed, the same file would fail again", at("failed", { canRetry: true, error: "media_video_invalid" }), {}, "kept", "waits", "-", "gone"],
    // The host's own fault never ends the tries: canRetry stays true for it.
    ["failed three times, the host's fault", at("failed", { canRetry: true, error: "media_song_audio_unavailable" }), {}, "kept", "waits", "sent", "gone"],
    ["failed, the host lost the file", at("failed", { canRetry: true, error: "media_source_missing" }), {}, "kept", "waits", "sent", "gone"],
    ["failed for good, the recording's fault", at("failed", { error: "media_video_too_short" }), {}, "kept", "waits", "-", "gone"],
    ["failed for good, signed out then", { ...at("failed", { error: "media_video_too_short" }), ...hold }, {}, "kept", "waits", "-", "gone"],
    ["retry, answer lost, still failed", { ...again, pending: "retry" }, {}, "kept", "waits", "sent", "gone"],
    ["retry, answer lost, host has it", { ...again, pending: "retry" }, { video: "queued" }, "song", "waits", "-", "-"],
    ["retry, signed out then", { ...again, pending: "retry", ...hold }, {}, "kept", "waits", "sent", "gone"],

    // Another account has signed in, in another tab. Nothing removes the copy.
    ["reserve, answer lost, other account", lost, { session: "other" }, "kept", "waits", "signed out", "kept"],
    ["uploading, other account", at("uploading"), { session: "other" }, "kept", "waits", "signed out", "-"],
    ["upload, answer lost, other account", { ...at("uploading"), pending: "upload" }, { session: "other" }, "kept", "waits", "signed out", "kept"],
    ["queued, other account", at("queued"), { session: "other" }, "song, stays", "waits", "-", "-"],
    ["failed, other account", again, { session: "other" }, "kept", "waits", "signed out", "kept"],
    ["withdraw, answer lost, other account", { ...at("processing"), ...deleting }, { session: "other" }, "kept", "waits", "-", "kept"],
    ["never arrived, other account", at("expired", { posted: false }), { session: "other" }, "kept", "waits", "signed out", "-"],

    // Being withdrawn. New video finishes it; Start over then drops the copy.
    ["withdraw, answer lost", { ...at("failed"), ...deleting }, {}, "kept", "waits", "-", "gone"],
    ["withdraw, signed out then", { ...at("failed"), ...deleting, ...hold }, {}, "kept", "waits", "-", "gone"],
    // Finished in another tab before the withdrawal arrived: it stays posted.
    ["withdraw, answer lost, host has it", { ...at("uploading"), ...deleting }, { video: "processing" }, "song", "waits", "-", "-"],
    ["withdraw, unknown to the host", { ...at("processing"), ...deleting }, { video: "unknown" }, "kept", "waits", "sent", "gone"],
    ["withdraw of a lost reserve", { status: null, ...deleting }, {}, "kept", "waits", "-", "gone"],
    ["withdraw of a lost reserve, song withdrawn since", { status: null, ...deleting }, { reserve: "410 media_unavailable" }, "kept", "waits", "-", "gone"],

    // Over.
    ["settings changed before it was posted", at("queued"), { video: "expired, never arrived" }, "kept", "waits", "sent", "gone"],
    ["never arrived", at("expired", { posted: false }), {}, "kept", "waits", "sent", "gone"],
    ...(["withdrawn", "revoked", "expired"] as const).flatMap((state): Row[] => [
      [state, at(state), {}, "kept", "waits", "-", "gone"],
      [`${state}, signed out then`, { ...at(state), ...hold }, {}, "kept", "waits", "-", "gone"],
    ]),
  ];
})();
test("no state of a stored copy is a dead end", { timeout: 20_000 }, async (t) => {
  const refused = (answer: string) =>
    Response.json({ error: answer.slice(4) }, { status: Number(answer.slice(0, 3)) });
  for (const [copy, saved, says, newVideo, post, tryAgain, startOver] of COPIES)
    await t.test(copy, async () => {
      const page = async () => {
        const base = await seed();
        const store = memory(saved && { ...base, ...saved });
        // The host's own video. Without a row's word it is as last answered.
        let video: string | undefined =
          says.video ??
          (saved?.status
            ? saved.status.state +
              (saved.status.canRetry ? ", retry" : "") +
              (saved.status.posted === false ? ", never arrived" : "")
            : undefined);
        const error = saved?.status?.error;
        const answer = () => {
          const [state, note] = video!.split(", ");
          return Response.json(status(state as MediaStatus["state"], {
            canRetry: note === "retry",
            ...(note === "never arrived" ? { posted: false } : {}),
            ...(state === "failed" && error ? { error } : {}),
          }));
        };
        const lane = make(store, async (url, init) => {
          const path = String(url), method = init?.method ?? "GET";
          if (path.includes("/capability"))
            return Response.json({
              version: "pirate.community-media/1",
              publicPosting: { allowed: true, reason: "fixture" },
              privateReview: { allowed: false, reason: "fixture" },
            });
          // As the host does: a write fails on its session, a read on its account.
          if (says.session === "other")
            return refused(
              method === "POST" || method === "PUT"
                ? "403 invalid_csrf"
                : new Headers(init?.headers).get("x-media-account") === "account-fixture"
                  ? "409 media_account_changed"
                  : "404 media_not_found",
            );
          if (method === "POST" && !path.endsWith("/retry")) {
            if (says.reserve) return refused(says.reserve);
            const { requestId } = JSON.parse(String(init!.body)) as MediaAttempt["intent"];
            // The same request answers as before; only a new one starts again.
            if (!video || (requestId !== base.intent.requestId && (["expired, never arrived", "unknown"].includes(video) || error === "media_source_missing")))
              video = "uploading";
            return answer();
          }
          if (method === "GET" && says.read) return refused(says.read);
          if (!video || video === "unknown") return refused("404 media_not_found");
          if (method === "PUT") {
            if (says.upload) return refused(says.upload);
            video = "queued";
          }
          if (method === "POST") {
            if (says.retry) return refused(says.retry);
            video = "queued";
          }
          if (method === "DELETE") {
            assert.match(path, /\?unless=held$/);
            if (["queued", "processing", "ready"].includes(video)) return refused("409 media_already_held");
            if (!["revoked", "expired"].includes(video)) video = "withdrawn";
          }
          return answer();
        });
        return { base, store, lane };
      };
      const open = async () => {
        const opened = await page();
        await opened.lane.openNew().catch((error) => {
          // The page shows the kept video, or it would have no way on.
          assert.ok(opened.lane.current, String(error));
        });
        return opened;
      };
      const shown = await open();
      const kept = shown.lane.current;
      assert.equal(
        kept ? "kept" : saved && shown.store.value() ? "song, stays" : "song",
        newVideo,
        "New video",
      );

      const other = await page(), before = other.store.value();
      const posted = await other.lane
        .begin({
          file: new File(["another recording"], "mine.mp4", { type: "video/mp4" }),
          rating: "general",
          song: other.base.song,
          startSample: 48000,
          durationSamples: 480000,
          publicConsent: true,
        })
        .then(() => "posts", (error: Error) => {
          assert.match(error.message, /^Your last video isn’t finished\. Open New video/);
          assert.equal(other.store.value(), before);
          return "waits";
        });
      assert.equal(posted, post, "Post");

      // The buttons the page has for a kept video, each pressed on its own.
      const again = await open();
      let outcome = "-";
      if (again.lane.current && !mediaNeedsStartOver(again.lane.current)) {
        await again.lane.submit().catch(() => {});
        const now = again.lane.current;
        outcome = ["queued", "processing", "ready"].includes(now?.status?.state ?? "") && !now?.pending
          ? "sent"
          : now?.authenticationHold
            ? "signed out"
          : now?.status?.state === "receiving"
            ? "receiving"
            : mediaNeedsStartOver(now) || mediaMayStartOver(now)
              ? "refused"
              : "stuck";
        // What a refusal leaves can be let go.
        if (outcome === "refused") {
          await again.lane.startOver();
          assert.equal(again.store.value(), null);
        }
      }
      assert.equal(outcome, tryAgain, "Try again");

      const over = await open();
      let ended = "-";
      if (mediaNeedsStartOver(over.lane.current) || mediaMayStartOver(over.lane.current)) {
        await over.lane.startOver().catch(() => {});
        ended = over.store.value() ? "kept" : "gone";
      }
      assert.equal(ended, startOver, "Start over");
      if (newVideo === "kept") assert.ok(tryAgain !== "-" || startOver !== "-", "a way on");
    });
});

test("a recording the host never had goes up under a new request, once, as it was", { timeout: 2000 }, async () => {
  const saved = await seed("upload"), store = memory(saved), reserved: MediaAttempt["intent"][] = [], sent: unknown[] = [];
  const lane = make(store, async (_url, init) => {
    if (init?.method === "POST") {
      reserved.push(JSON.parse(String(init.body)) as MediaAttempt["intent"]);
      return Response.json(status("uploading", { id: "media-next" }));
    }
    if (init?.method === "PUT") {
      sent.push(init.body);
      return Response.json(status("queued", { id: "media-next" }));
    }
    return Response.json(status("expired", { posted: false }));
  });
  assert.equal((await lane.openNew())?.file, saved.file);
  assert.deepEqual([reserved, sent], [[], []], "Nothing goes without a press");
  assert.equal((await lane.submit())?.state, "queued");
  assert.deepEqual(sent, [saved.file]);
  assert.equal(reserved.length, 1);
  assert.notEqual(reserved[0]!.requestId, saved.intent.requestId);
  assert.deepEqual({ ...reserved[0], requestId: saved.intent.requestId }, saved.intent);
  // The changed copy is still one that a later page can read.
  const later = make(store, async () => Response.json(status("processing", { id: "media-next" })));
  assert.equal(await later.openNew(), null);
  assert.equal(store.value(), null);
});

// Each look sent the whole file again, and a press on Start over could fall in it.
test("a song changed during a lost upload is refused once, not at every look", { timeout: 2000 }, async () => {
  let sent = 0;
  const lane = make(memory(await seed("upload")), async (_url, init) =>
    init?.method === "PUT"
      ? (sent++, Response.json({ error: "dance_song_revision_changed" }, { status: 409 }))
      : Response.json(status("uploading")));
  await assert.rejects(lane.restore());
  assert.equal(lane.current?.pending, null);
  assert.equal(mediaNeedsStartOver(lane.current), true);
  await lane.refresh();
  assert.equal(sent, 1);
});

// The page itself never deletes it: New video says so and offers Start over,
// which asks a second time. Post from another page says where to do that.
test("a copy that cannot be read goes only through dropUnreadable, and a readable one never does", { timeout: 2000 }, async (t) => {
  const good = await seed("upload");
  const damaged: [string, () => MediaAttempt][] = [
    ["other bytes", () => ({ ...good, file: new File(["changed recording bytes"], "fixture.mp4", { type: "video/mp4" }) })],
    ["another version", () => ({ ...good, version: "pirate.media-attempt/2" }) as unknown as MediaAttempt],
    ["half a record", () => ({ version: MEDIA_ATTEMPT_VERSION, file: good.file }) as unknown as MediaAttempt],
    ["a file that cannot be read", () => {
      const file = new File(["fixture recording bytes"], "fixture.mp4");
      file.arrayBuffer = async () => { throw new DOMException("gone", "NotReadableError"); };
      return { ...good, file };
    }],
  ];
  const silent: typeof fetch = async () => assert.fail("The host is not asked");
  for (const [name, copy] of damaged)
    await t.test(name, async () => {
      const store = memory(copy()), lane = make(store, silent);
      await assert.rejects(lane.openNew(), UnreadableCopy);
      await assert.rejects(
        lane.begin({
          file: new File(["another recording"], "mine.mp4", { type: "video/mp4" }),
          rating: "general", song: good.song, startSample: 48000, durationSamples: 480000, publicConsent: true,
        }),
        /can’t be opened\. Open New video in another tab/,
      );
      assert.ok(store.value(), "Nothing but the second press deletes it");
      await lane.dropUnreadable();
      assert.equal(store.value(), null);
      assert.equal(await lane.openNew(), null);
    });
  await t.test("identical damaged bytes saved again need a new confirmation", async () => {
    const copy = damaged[0][1](), store = memory(copy), lane = make(store, silent);
    await assert.rejects(lane.openNew(), UnreadableCopy);
    await store.storage.exclusive(() => store.storage.save(copy));
    await lane.dropUnreadable();
    assert.equal(await store.value()?.file.text(), "changed recording bytes");
    await assert.rejects(lane.openNew(), UnreadableCopy);
    await lane.dropUnreadable();
    assert.equal(store.value(), null);
  });
  // Another tab has put a good one there between the two presses.
  const store = memory(good);
  await make(store, silent).dropUnreadable();
  assert.equal(store.value(), good);
  // The storage itself did not answer: that is no reason to delete.
  store.storage.load = async () => { throw new Error("Browser storage is blocked by another version."); };
  await assert.rejects(make(store, silent).dropUnreadable(), /blocked/);
  assert.equal(store.value(), good);
});

// Two tabs show the same video and another one finishes it. This one keeps the
// request of its file, so the host answers with the video there is.
test("a video finished in another tab is posted once, whatever this tab presses", { timeout: 10_000 }, async (t) => {
  const intentOf = (record: MediaAttempt | null) => record!.intent.requestId;
  async function tabs(saved: MediaAttempt) {
    const store = memory(saved), videos = new Map<string, { id: string; state: string }>(), sent: string[] = [];
    if (saved.status) videos.set(saved.intent.requestId, { id: saved.status.id, state: saved.status.state });
    const wire: typeof fetch = async (url, init) => {
      const path = String(url), method = init?.method ?? "GET";
      const says = ({ id, state }: { id: string; state: string }) =>
        Response.json(status(state as MediaStatus["state"], {
          id, canRetry: state === "failed", ...(state === "expired" ? { posted: false } : {}),
        }));
      if (path.includes("/capability"))
        return Response.json({
          version: "pirate.community-media/1",
          publicPosting: { allowed: true, reason: "fixture" },
          privateReview: { allowed: false, reason: "fixture" },
        });
      if (method === "POST" && !path.endsWith("/retry")) {
        const { requestId } = JSON.parse(String(init!.body)) as MediaAttempt["intent"];
        if (!videos.has(requestId)) videos.set(requestId, { id: `media-${videos.size}`, state: "uploading" });
        return says(videos.get(requestId)!);
      }
      const video = [...videos.values()].find(({ id }) => path.split("/")[3]!.split("?")[0] === id)!;
      if (method === "PUT") {
        sent.push(video.id);
        video.state = "queued";
      } else if (method === "POST") video.state = "queued";
      else if (method === "DELETE") {
        if (video.state === "queued") return Response.json({ error: "media_already_held" }, { status: 409 });
        video.state = "withdrawn";
      }
      return says(video);
    };
    const first = make(store, wire), second = make(store, wire);
    // Both read the same copy; asking changes nothing before a press.
    await first.stop().catch(() => {});
    await first.restore({ reconcileHeld: false });
    return { store, videos, sent, first, second };
  }
  const base = await seed(), stopped = { ...base, stopped: true as const };
  const another = (lane: MediaAttemptController) =>
    lane.begin({
      file: new File(["another recording"], "b.mp4", { type: "video/mp4" }),
      rating: "general", song: base.song, startSample: 48000, durationSamples: 480000, publicConsent: true,
    });

  for (const press of ["submit", "refresh"] as const)
    for (const next of ["nothing", "another video"] as const)
      await t.test(`${press}, after ${next}`, async () => {
        const f = await tabs(stopped);
        await f.second.restore();
        await f.second.submit();
        assert.equal(await f.second.openNew(), null);
        if (next === "another video") {
          await another(f.second);
          await f.second.submit();
        }
        const before = [f.store.value(), f.videos.size, f.sent.length];
        assert.equal((await f.first[press]())?.state, "queued");
        assert.equal(intentOf(f.first.current), base.intent.requestId);
        assert.deepEqual([f.store.value(), f.videos.size, f.sent.length], before);
      });

  await t.test("sent again under a new request in both tabs", async () => {
    const f = await tabs({ ...base, status: status("expired", { posted: false }) });
    await f.second.restore();
    await f.second.submit();
    await f.second.openNew();
    assert.equal((await f.first.submit())?.state, "queued");
    assert.deepEqual([f.videos.size, f.sent.length], [2, 1]);
  });

  await t.test("withdrawn in the other tab: it is over here too, and nothing is stored again", async () => {
    const f = await tabs(stopped);
    await f.second.restore();
    await f.second.startOver();
    await f.first.submit().catch(() => {});
    assert.equal(f.first.current?.status?.state, "withdrawn");
    assert.deepEqual([f.store.value(), f.sent], [null, []]);
    await another(f.second);
    assert.equal(f.sent.length, 0);
  });

  await t.test("failed since: its copy is stored again before the retry, unless another needs the place", async () => {
    const f = await tabs(stopped);
    await f.second.restore();
    await f.second.submit();
    await f.second.openNew();
    f.videos.get(base.intent.requestId)!.state = "failed";
    await another(f.second);
    await assert.rejects(f.first.submit(), /^Error: Your last video isn’t finished|isn’t finished/);
    assert.notEqual(intentOf(f.store.value()), base.intent.requestId);
    await f.second.submit();
    assert.equal((await f.first.submit())?.state, "queued");
    assert.equal(intentOf(f.store.value()), base.intent.requestId);
    assert.deepEqual([f.videos.size, f.sent.length], [2, 2]);
  });
});

// Another tab's video is never taken for this one, also when this one is refused.
test("a refused post after another tab's leaves nothing of that tab's video to send again", { timeout: 2000 }, async () => {
  const other = await seed(null, "queued"), store = memory(other), seen: (MediaAttempt | null)[] = [];
  const lane = make(store, async (url) => {
    if (String(url).endsWith("/media-fixture")) return Response.json(status("processing"));
    assert.ok(String(url).includes("/capability"), "Nothing may be sent");
    return Response.json({
      version: "pirate.community-media/1",
      publicPosting: { allowed: false, reason: "derivative_video_blocked" },
      privateReview: { allowed: false, reason: "fixture_policy" },
    });
  }, { onChange: (record) => void seen.push(record) });
  await assert.rejects(
    lane.begin({
      file: new File(["another recording"], "mine.mp4", { type: "video/mp4" }),
      rating: "general",
      song: other.song,
      startSample: 48000,
      durationSamples: 480000,
      publicConsent: true,
    }),
    (error: unknown) => error instanceof MediaHttpError && error.code === "derivative_video_blocked",
  );
  assert.equal(lane.current, null);
  assert.ok(seen.every((record) => record === null));
  assert.equal(store.value()?.intent.requestId, other.intent.requestId);
  assert.equal(await store.value()?.file.text(), "fixture recording bytes");
});

test("a replacement keeps the last video until the new recording is saved", async (t) => {
  for (const failure of ["no consent", "wrong community", "bad segment", "failed save", "none"])
    await t.test(failure, async () => {
      const old = await seed(null, "queued");
      const writes: string[] = [];
      const store = memory(old, async (next) => {
        if (!writes.length) assert.equal(await store.value()?.file.text(), "fixture recording bytes");
        writes.push(await next.file.text());
        if (failure === "failed save") throw new Error("Storage full");
      });
      const sent: string[] = [];
      const lane = make(store, async (url, init) => {
        if (init?.method === "POST") {
          sent.push((await store.value()?.file.text())!);
          return Response.json(status("uploading", { id: "media-next" }));
        }
        if (String(url).includes("/capability")) return Response.json({
          version: "pirate.community-media/1",
          publicPosting: { allowed: true, reason: "fixture" },
          privateReview: { allowed: false, reason: "fixture" },
        });
        return Response.json(status("ready"));
      });
      const post = lane.begin({
        file: new File(["next recording"], "next.mp4", { type: "video/mp4" }),
        rating: "general",
        song: failure === "wrong community" ? { ...old.song, communityId: "another" } : old.song,
        startSample: 0,
        durationSamples: failure === "bad segment" ? 1 : 480000,
        publicConsent: failure !== "no consent",
      });
      if (failure === "none") {
        await post;
        assert.deepEqual(sent, ["next recording"]);
        assert.equal(lane.current?.status?.id, "media-next");
        return;
      }
      await assert.rejects(post, failure === "no consent" ? MediaHttpError :
        failure === "failed save" ? /Storage full/ : /segment is unavailable/);
      assert.equal(lane.current, null);
      assert.deepEqual(sent, []);
      assert.equal(store.value()?.intent.requestId, old.intent.requestId);
      assert.equal(await store.value()?.file.text(), "fixture recording bytes");
    });
});

// The account is not told that it may not post when the song or the community is why.
test("a video that cannot be posted now is refused with the host's own reason", { timeout: 2000 }, async () => {
  const other = await seed(null, "queued");
  for (const [reason, code] of [
    ["song_withdrawn", "song_withdrawn"],
    ["media_publishing_unavailable", "media_publishing_unavailable"],
    ["owner_decision_pending", "media_public_posting_not_permitted"],
  ] as const) {
    const lane = make(memory(null), async (url) => {
      assert.ok(String(url).includes("/capability"), "Nothing may be sent");
      return Response.json({
        version: "pirate.community-media/1",
        publicPosting: { allowed: false, reason },
        privateReview: { allowed: false, reason: "fixture_policy" },
      });
    });
    await assert.rejects(
      lane.begin({
        file: new File(["recording"], "mine.mp4", { type: "video/mp4" }),
        rating: "general",
        song: other.song,
        startSample: 48000,
        durationSamples: 480000,
        publicConsent: true,
      }),
      (error: unknown) =>
        error instanceof MediaHttpError && error.code === code && !/reconnect|didn’t work/i.test(error.message),
    );
  }
});

for (const obsolete of ["pause", "dispose", "account", "community"] as const)
  test(
    `late canonical ready is durable without ${obsolete} host notification`,
    { timeout: 2000 },
    async () => {
      const record = await seed(null, "processing"),
        store = memory(record),
        response = deferred<Response>(),
        entered = deferred<void>();
      let current = {
        accountId: record.accountId,
        communityId: record.communityId,
      };
      const lifetime = createMediaOwnerLifetime(
        record.accountId,
        record.communityId,
        () => current,
      );
      let readyCalls = 0,
        changes = 0;
      const lane = make(
        store,
        async () => {
          entered.resolve();
          return response.promise;
        },
        {
          isCurrentOwner: lifetime.current,
          onReady: () => {
            readyCalls++;
          },
          onChange: () => {
            changes++;
          },
        },
      );
      const outcome = lane.restore().then(
        () => null,
        (error) => error,
      );
      await entered.promise;
      const before = changes;
      if (obsolete === "pause") lane.pause();
      if (obsolete === "dispose") {
        lifetime.dispose();
        lane.dispose();
      }
      if (obsolete === "account")
        current = { ...current, accountId: "successor-account" };
      if (obsolete === "community")
        current = { ...current, communityId: "successor-community" };
      response.resolve(
        Response.json(
          status("ready", {
            ready: ready(record),
            playbackUrl: "/api/media/media-fixture/playback",
          }),
        ),
      );
      assert.ok(await outcome);
      assert.equal(store.value()?.status?.ready?.revision, 9);
      assert.equal(readyCalls, 0);
      assert.equal(changes, before);
      // Positive control: a new, current owner can reconcile that durable receipt.
      let resumed = 0;
      await make(
        store,
        async () => Response.json(status("ready", { ready: ready(record) })),
        {
          onReady: () => {
            resumed++;
          },
        },
      ).restore();
      assert.equal(resumed, 1);
      let foreignReads = 0;
      await assert.rejects(
        make(
          store,
          async () => {
            foreignReads++;
            return Response.json(status("ready"));
          },
          { accountId: "successor-account" },
        ).restore(),
      );
      assert.equal(foreignReads, 0);
    },
  );

test(
  "pause while canonical receipt is saving fences callbacks after the durable save completes",
  { timeout: 2000 },
  async () => {
    const record = await seed(null, "processing"),
      saving = deferred<void>(),
      saved = deferred<void>();
    const store = memory(record, async (next) => {
      if (next.status?.ready) {
        saving.resolve();
        await saved.promise;
      }
    });
    let notified = 0;
    const lane = make(
      store,
      async () => Response.json(status("ready", { ready: ready(record) })),
      {
        onReady: () => {
          notified++;
        },
      },
    );
    const outcome = lane.restore().then(
      () => null,
      (error) => error,
    );
    await saving.promise;
    lane.pause();
    saved.resolve();
    assert.ok(await outcome);
    assert.equal(notified, 0);
    assert.equal(store.value()?.status?.ready?.revision, 9);
  },
);

test(
  "flow lifetime fences queued work and cannot resurrect after an observed owner switch",
  { timeout: 2000 },
  () => {
    let owner = {
      accountId: "account-fixture",
      communityId: "community-fixture",
    };
    const life = createMediaOwnerLifetime(
        owner.accountId,
        owner.communityId,
        () => owner,
      ),
      pending = life.capture();
    assert.equal(pending(), true);
    owner = { ...owner, communityId: "other-community" };
    assert.equal(pending(), false);
    owner = { ...owner, communityId: "community-fixture" };
    assert.equal(pending(), false);
    const fresh = createMediaOwnerLifetime(
        owner.accountId,
        owner.communityId,
        () => owner,
      ),
      queued = fresh.capture();
    assert.equal(queued(), true);
    fresh.dispose();
    assert.equal(queued(), false);
  },
);

test(
  "actual controller notification generation fences the flow queue when pause follows a canonical save",
  { timeout: 2000 },
  async () => {
    const record = await seed(null, "processing"),
      store = memory(record);
    const lifetime = createMediaOwnerLifetime(
      record.accountId,
      record.communityId,
      () => record,
    );
    let writes = 0,
      readyCalls = 0;
    let lane!: MediaAttemptController;
    lane = make(
      store,
      async () => Response.json(status("ready", { ready: ready(record) })),
      {
        onChange: (next, notificationCurrent) => {
          if (next?.status?.state !== "ready") return;
          lifetime.queue(notificationCurrent, () => {
            writes++;
          });
          lane.pause();
        },
        onReady: () => {
          readyCalls++;
        },
      },
    );
    await assert.rejects(lane.restore());
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    assert.equal(writes, 0);
    assert.equal(readyCalls, 0);
    assert.equal(store.value()?.status?.ready?.revision, 9);
    lifetime.queue(
      () => true,
      () => {
        writes++;
      },
    );
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    assert.equal(writes, 1);
  },
);

function videoOperations(lane: MediaAttemptController): ComposerOperations {
  const unavailable = async (): Promise<never> => {
    throw new Error("Device operation outside this retained-flow case");
  };
  return {
    restore: async () => ({
      record: await lane.restore(),
      released: false,
      resume: false,
    }),
    checkPlayback: unavailable,
    inspectFile: unavailable,
    prepareGuide: unavailable,
    startCapture: unavailable,
    startGuide: unavailable,
    finishCapture: unavailable,
    cancelCapture: unavailable,
    publish: async () => {
      await lane.submit();
      return { posted: false };
    },
    startOver: async () => {
      await lane.startOver();
    },
    dropUnreadable: () => lane.dropUnreadable(),
    refresh: async () => {
      await lane.refresh();
      return false;
    },
    canCapture: () => false,
    canPublish: (context) => Boolean(context.record),
    shouldRefresh: () => false,
    onPosted() {
      throw new Error("A media receipt is not publication");
    },
    onExit() {},
    onReset() {},
    syncPreview() {},
    closePreview() {},
    discardPrepared() {},
  };
}

for (const terminal of ["withdrawn", "revoked", "expired"] as const)
  test(
    `actual video chart Start over discards canonical ${terminal} without retransmitting or deleting again`,
    { timeout: 2000 },
    async () => {
      const store = memory(await seed(null, terminal));
      let actor:
        | ActorRefFrom<ReturnType<typeof createVideoComposerMachine>>
        | undefined;
      const order: string[] = [];
      const lane = make(
        store,
        async (_url, init) => {
          order.push(init?.method ?? "GET");
          return Response.json(status(terminal));
        },
        {
          onChange: (record) => actor?.send({ type: "RECORD_CHANGED", record }),
        },
      );
      actor = createActor(
        createVideoComposerMachine(videoOperations(lane), true),
      );
      actor.start();
      try {
        await waitFor(actor, (next) => next.matches("retained"), {
          timeout: 500,
        });
        assert.equal(
          mediaNeedsStartOver(actor.getSnapshot().context.record),
          true,
        );
        await assert.rejects(lane.submit());
        assert.deepEqual(order, ["GET"]);
        actor.send({ type: "START_OVER" });
        await waitFor(actor, (next) => next.matches("choosingSong"), {
          timeout: 500,
        });
        assert.equal(store.value(), null);
        assert.deepEqual(order, ["GET"]);
      } finally {
        actor.stop();
      }
    },
  );

test(
  "actual video chart exhausted failure requires remote closure; unknown/refused DELETE blocks discard and retries deletion only",
  { timeout: 2000 },
  async () => {
    const store = memory(await seed(null, "failed"));
    let deletes = 0;
    let actor:
      | ActorRefFrom<ReturnType<typeof createVideoComposerMachine>>
      | undefined;
    const order: string[] = [];
    const lane = make(
      store,
      async (_url, init) => {
        const method = init?.method ?? "GET";
        order.push(method);
        if (method === "GET") return Response.json(status("failed"));
        assert.equal(method, "DELETE");
        assert.equal(store.value()?.pending, "withdraw");
        if (++deletes === 1) throw new TypeError("Unconfirmed deletion");
        if (deletes === 2)
          return Response.json(
            { error: "media_authentication_required" },
            { status: 403 },
          );
        return Response.json(status("withdrawn"));
      },
      { onChange: (record) => actor?.send({ type: "RECORD_CHANGED", record }) },
    );
    actor = createActor(
      createVideoComposerMachine(videoOperations(lane), true),
    );
    actor.start();
    try {
      await waitFor(actor, (next) => next.matches("retained"), {
        timeout: 500,
      });
      assert.equal(
        mediaNeedsStartOver(actor.getSnapshot().context.record),
        true,
      );
      actor.send({ type: "START_OVER" });
      await waitFor(
        actor,
        (next) => next.matches("retained") && next.context.error !== "",
        { timeout: 500 },
      );
      assert.equal(store.value()?.pending, "withdraw");
      assert.equal(lane.playbackUrl, undefined);
      await assert.rejects(lane.discard());
      assert.equal(store.value()?.pending, "withdraw");
      assert.equal(store.value()?.authenticationHold, true);
      assert.equal(mediaNeedsStartOver(store.value()), true);
      actor.send({ type: "START_OVER" });
      await waitFor(actor, (next) => next.matches("choosingSong"), {
        timeout: 500,
      });
      assert.equal(store.value(), null);
      assert.deepEqual(order, ["GET", "DELETE", "DELETE", "DELETE"]);
    } finally {
      actor.stop();
    }
  },
);

test(
  "a new video is uploaded straight after its reservation; a lost upload reply is still asked about first",
  { timeout: 2000 },
  async () => {
    const fresh = await seed();
    const store = memory(fresh);
    await store.storage.remove();
    const order: string[] = [];
    let lose = true;
    const lane = make(store, async (url, init) => {
      const method = init?.method ?? "GET";
      order.push(method);
      if (String(url).includes("/capability"))
        return Response.json({
          version: "pirate.community-media/1",
          publicPosting: { allowed: true, reason: "fixture_policy" },
          privateReview: { allowed: false, reason: "fixture_policy" },
        });
      if (method === "PUT" && lose) {
        lose = false;
        throw new TypeError("lost reply");
      }
      return Response.json(status(method === "PUT" ? "queued" : "uploading"));
    });
    await lane.begin({
      file: fresh.file,
      rating: "general",
      song: fresh.song,
      startSample: 48000,
      durationSamples: 480000,
      publicConsent: true,
    });
    await assert.rejects(lane.submit());
    assert.deepEqual(order, ["GET", "POST", "PUT"]);
    // The state is no longer known, so it is read before anything is sent.
    assert.equal((await lane.submit())?.state, "queued");
    assert.deepEqual(order, ["GET", "POST", "PUT", "GET", "PUT"]);
  },
);

test(
  "positive retryable failure keeps the existing resume path and never becomes a publication receipt",
  { timeout: 2000 },
  async () => {
    const store = memory({
      ...(await seed(null, "failed")),
      status: status("failed", { canRetry: true }),
    });
    const order: string[] = [];
    const lane = make(store, async (_url, init) => {
      order.push(init?.method ?? "GET");
      return Response.json(
        init?.method === "POST"
          ? status("queued")
          : status("failed", { canRetry: true }),
      );
    });
    await lane.restore();
    assert.equal(mediaNeedsStartOver(lane.current), false);
    assert.equal((await lane.submit())?.state, "queued");
    assert.deepEqual(order, ["GET", "GET", "POST"]);
    assert.equal(lane.current?.intent.requestId, "request-fixture");
  },
);

const createdAt = "2026-11-11T00:00:00Z";
const textEnvelope = () =>
  createPendingSubmissionEnvelope({
    sameOriginPath: "/api/fixture/text",
    pendingRequestId: "pending-fixture",
    createdAt,
    request: {
      path: { communityId: "community-fixture" },
      body: {
        idempotency_key: "immutable-key-fixture",
        persona_id: "fixture-profile",
        post_type: "text",
        authorship_mode: "human_direct",
        identity_mode: "public",
        visibility: "public",
        author_declared_rating: "general",
        title: "Fixture",
        body: "Original fixture body",
      },
    },
  });
const published = (id: string): TextContentSubmissionV1 => ({
  submission_id: `submission-${id}`,
  href: `/submissions/${id}`,
  surface: "text_post",
  status: "published",
  result: { decision: "allow", reason_code: null },
  published_resource: { kind: "post", post_id: id, href: `/posts/${id}` },
  review_ref: null,
  created_at: createdAt,
  updated_at: createdAt,
});
test(
  "actual text machine cannot publish a foreign conflict result through auth/retry and retains the original envelope",
  { timeout: 2000 },
  async () => {
    const envelope = await textEnvelope();
    let reads = 0,
      sends = 0;
    const seen: PendingSubmissionEnvelopeV1[] = [],
      observedPosts: (string | null)[] = [];
    const foreign = published("foreign-fixture"),
      own = published("original-fixture");
    const actor = createActor(
      createTextSubmissionMachine({
        read: async () => {
          reads++;
          return foreign;
        },
        dispatch: async (next) => {
          seen.push(next);
          if (++sends === 1 || sends === 3)
            throw new IdempotencyConflictError(foreign.submission_id);
          if (sends === 2)
            throw new TextSubmissionAuthenticationRequiredError();
          return own;
        },
      }),
      { input: { envelope } },
    );
    actor.subscribe((next) => observedPosts.push(next.context.postId));
    actor.start();
    try {
      await waitFor(actor, (next) => next.matches("waiting"), { timeout: 500 });
      assert.equal(actor.getSnapshot().context.submissionId, null);
      assert.equal(actor.getSnapshot().context.postId, null);
      actor.send({ type: "PAUSE" });
      actor.send({ type: "RESUME" });
      await waitFor(
        actor,
        (next) => next.matches("signInRequired") && next.context.attempts === 2,
        { timeout: 500 },
      );
      actor.send({ type: "RESUME" });
      await waitFor(
        actor,
        (next) => next.matches("waiting") && next.context.attempts === 3,
        { timeout: 500 },
      );
      assert.equal(actor.getSnapshot().context.postId, null);
      actor.send({ type: "RETRY" });
      await waitFor(actor, (next) => next.matches("published"), {
        timeout: 500,
      });
      assert.equal(reads, 0);
      assert.equal(actor.getSnapshot().context.postId, "original-fixture");
      assert.ok(!observedPosts.includes("foreign-fixture"));
      assert.ok(seen.every((next) => next === envelope));
      assert.equal(
        actor.getSnapshot().context.envelope.body_sha256,
        envelope.body_sha256,
      );
    } finally {
      actor.stop();
    }
  },
);

test(
  "composer control calls time out and retry once idempotently while file upload gets no short limit",
  { timeout: 5000 },
  async () => {
    const hangUntilAbort = (signal?: AbortSignal | null) =>
      new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    const record = await seed("reserve");
    const calls: string[] = [];
    const requestIds: string[] = [];
    let reserveAttempt = 0, statusAttempt = 0, abandonAttempt = 0;
    const client = mediaClient(
      () => "csrf-fixture",
      async (input, init) => {
        const path = String(input);
        const method = init?.method ?? "GET";
        calls.push(`${method} ${path}`);
        if (method === "POST" && path === "/api/media") {
          requestIds.push((JSON.parse(String(init?.body)) as { requestId: string }).requestId);
          if (++reserveAttempt === 1) return hangUntilAbort(init?.signal);
          return Response.json(status("uploading"));
        }
        if (method === "GET" && path === "/api/media/media-fixture") {
          if (++statusAttempt === 1) return hangUntilAbort(init?.signal);
          return Response.json(status("queued"));
        }
        if (method === "POST" && path === "/api/media/media-fixture/retry") {
          return hangUntilAbort(init?.signal);
        }
        if (method === "PUT" && path === "/api/media/media-fixture/upload") {
          // Longer than 2x timeoutMs: must NOT be aborted by the control timeout.
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 250);
            init?.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(init.signal?.reason);
            }, { once: true });
          });
          return Response.json(status("queued"));
        }
        if (method === "DELETE" && path === "/api/media/media-fixture?unless=held") {
          if (++abandonAttempt === 1) return hangUntilAbort(init?.signal);
          return Response.json(status("withdrawn"));
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
      { timeoutMs: 100 },
    );

    const reserved = await client.reserve(record.intent, record.accountId);
    assert.equal(reserved.state, "uploading");
    assert.deepEqual(requestIds, [record.intent.requestId, record.intent.requestId]);

    const checked = await client.status("media-fixture", record.accountId);
    assert.equal(checked.state, "queued");

    // Timed-out retry falls back to GET status instead of a blind second POST /retry.
    const retried = await client.retry("media-fixture", record.accountId);
    assert.equal(retried.state, "queued");

    // File upload outlives control timeout without abort or duplicate PUT.
    const uploaded = await client.upload("media-fixture", record.file, undefined, record.accountId);
    assert.equal(uploaded.state, "queued");

    const abandoned = await client.abandon("media-fixture", record.accountId);
    assert.equal(abandoned.state, "withdrawn");

    assert.deepEqual(calls, [
      "POST /api/media",
      "POST /api/media",
      "GET /api/media/media-fixture",
      "GET /api/media/media-fixture",
      "POST /api/media/media-fixture/retry",
      "GET /api/media/media-fixture",
      "PUT /api/media/media-fixture/upload",
      "DELETE /api/media/media-fixture?unless=held",
      "DELETE /api/media/media-fixture?unless=held",
    ]);

    // Public feed and linked reads are bounded by timeoutMs and do not double-fire in client.ts.
    const publicCalls: string[] = [];
    const publicClient = mediaClient(
      () => "",
      async (input, init) => {
        publicCalls.push(String(input));
        // A prefetched response may never settle, even after abort.
        return String(input) === "/api/media/feed" ? new Promise<Response>(() => {}) : hangUntilAbort(init?.signal);
      },
      { timeoutMs: 50 },
    );
    await assert.rejects(() => publicClient.feed(), { name: "TimeoutError" });
    await assert.rejects(() => publicClient.linked("video-1"), { name: "TimeoutError" });
    assert.deepEqual(publicCalls, [
      "/api/media/feed",
      "/api/media/feed?video=video-1",
    ]);
  },
);

test(
  "stop and withdraw immediately abort a hung reserve call without losing the recording or sending twice",
  { timeout: 2000 },
  async () => {
    const store = memory(await seed("reserve"));
    let reserveCalls = 0, deleteCalls = 0;
    const entered = deferred<void>();
    const lane = new MediaAttemptController({
      storage: store.storage,
      accountId: "account-fixture",
      communityId: "community-fixture",
      client: mediaClient(
        () => "csrf-fixture",
        async (input, init) => {
          const method = init?.method ?? "GET";
          if (method === "POST" && String(input) === "/api/media") {
            reserveCalls++;
            if (reserveCalls === 1) {
              entered.resolve();
              return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
              });
            }
            return Response.json(status("uploading"));
          }
          if (method === "DELETE") {
            deleteCalls++;
            return Response.json(status("withdrawn"));
          }
          throw new Error(`Unexpected ${method} ${input}`);
        },
        { timeoutMs: 60_000 },
      ),
    });

    const restoreTask = lane.restore().catch((error) => error);
    await entered.promise;
    // Withdraw aborts the hung reserve immediately (well before 60 s) and finishes cleanly.
    await lane.withdraw();
    await restoreTask;
    assert.equal(reserveCalls, 2);
    assert.equal(deleteCalls, 1);
    assert.equal(store.value()?.status?.state, "withdrawn");
    assert.ok(store.value()?.file instanceof File);
  },
);

test(
  "a legacy retained text ID without hash proof cannot trigger a foreign read",
  { timeout: 2000 },
  async () => {
    const envelope = await textEnvelope();
    const retainedEnvelope = {
      ...envelope,
      submission_id: "foreign-submission-fixture",
    };
    let reads = 0;
    const actor = createActor(
      createTextSubmissionMachine({
        read: async () => {
          reads++;
          return published("foreign-fixture");
        },
        dispatch: async (next) => {
          assert.equal(next, retainedEnvelope);
          return published("original-fixture");
        },
      }),
      { input: { envelope: retainedEnvelope } },
    ).start();
    try {
      await waitFor(actor, (next) => next.matches("published"), {
        timeout: 500,
      });
      assert.equal(reads, 0);
      assert.equal(actor.getSnapshot().context.postId, "original-fixture");
    } finally {
      actor.stop();
    }
  },
);
