// Integration tests for paid Live recovery across a storage outage.
// Real: D1 journal/leases, R2 versioned objects, Bee SDK feed/file signing, paid writer.
// Simulated: Bee HTTP node (with controllable 503 outage and slot tracking).
//
// Ways this can fail:
// - nextFeedPlaylist reads every waiting playlist from R2 on each round, stalling the worker;
// - 100+ waiting playlists starve pending media in actionableEvents;
// - a segment failed for ~70 minutes gives up before storage returns;
// - a crossed segment (committed before an older cumulative playlist) hides the playable playlist;
// - playlists are published out of order, incomplete, or twice into the same feed slot;
// - End during an outage seals an incomplete replay or loses the closing playlist on retry;
// - host leaving during an outage fails to close the replay once storage returns.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { keccak256, type Hex } from "viem";
import { CommunityError, hashJson } from "../packages/community/common.ts";
import { LIVE_BROADCAST_VERSION, type LiveBroadcastView } from "../packages/community/live.ts";
import { createSwarmLiveTransport } from "../services/community-live-swarm.ts";
import { paidWriterRecord } from "../services/community-live-writer.ts";
import { communityRuntime } from "./community-runtime.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const word = (label: string) => createHash("sha256").update(label).digest("hex");
const NODE = "https://storage-outage-bee.invalid";
const GATEWAY = "https://storage-outage-gateway.invalid";
const HOST = "0x" + "11".repeat(20);
const OWNER = "0x" + "22".repeat(20);
const FEED_KEY = word("public storage outage test key only");
const BATCH = "0x" + "78".repeat(32);

const slotHex = (n: number) => n.toString(16).padStart(16, "0");
const timeAt = (n: number) => new Date(1_800_000_000_000 + 2_000 * n).toISOString();
const manifest = (count: number, end = false) =>
  '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init.m4s"\n' +
  Array.from(
    { length: count },
    (_, i) => `#EXTINF:2,\n#EXT-X-PROGRAM-DATE-TIME:${timeAt(i + 1)}\nsegment-${i + 1}.m4s\n`,
  ).join("") +
  (end ? "#EXT-X-ENDLIST\n" : "");

function beeNode() {
  const files = new Map<string, Uint8Array>();
  const chunks = new Map<string, Uint8Array>();
  const slotWrites = new Map<string, string[]>();
  const feedPayloads: string[] = [];
  let offline = false;
  let rejectFile: ((digest: string) => boolean) | undefined;

  const missing = () => Response.json({ message: "not found", code: 404 }, { status: 404 });
  const handler: typeof fetch = async (resource, init) => {
    const request = new Request(resource, init);
    const url = new URL(request.url);
    if (url.origin !== NODE) throw new Error(`unexpected fetch: ${url.href}`);
    if (offline) return Response.json({ message: "storage unavailable", code: 503 }, { status: 503 });
    const [, kind, id = "", name = ""] = url.pathname.split("/");
    if (request.method === "POST") {
      const body = new Uint8Array(await request.arrayBuffer());
      const reference = sha(body);
      if (kind === "bzz") {
        if (rejectFile?.(reference)) {
          return Response.json({ message: "segment unavailable", code: 503 }, { status: 503 });
        }
        files.set(reference, body);
        return Response.json({ reference }, { status: 201 });
      }
      if (kind === "soc") {
        const sig = (url.searchParams.get("sig") ?? "").replace(/^0x/, "");
        const chunkKey = keccak256(`0x${name}${id}` as Hex).slice(2);
        const payloadText = new TextDecoder().decode(body.subarray(8));
        const seen = slotWrites.get(chunkKey) ?? [];
        seen.push(payloadText);
        slotWrites.set(chunkKey, seen);
        chunks.set(
          chunkKey,
          Buffer.concat([Buffer.from(name, "hex"), Buffer.from(sig, "hex"), Buffer.from(body)]),
        );
        feedPayloads.push(payloadText);
        return Response.json({ reference: chunkKey }, { status: 201 });
      }
      throw new Error(`unexpected POST: ${url.pathname}`);
    }
    if (kind === "feeds") {
      let next = 0;
      let latest: Uint8Array | undefined;
      for (; ; next++) {
        const at = keccak256(`0x${name}${slotHex(next)}` as Hex).slice(2);
        const chunk = chunks.get(keccak256(`0x${at}${id}` as Hex).slice(2));
        if (!chunk) break;
        latest = chunk;
      }
      if (!latest) return missing();
      return new Response(new Uint8Array(latest.subarray(105)), {
        headers: {
          "content-type": "application/octet-stream",
          "swarm-feed-index": slotHex(next - 1),
          "swarm-feed-index-next": slotHex(next),
        },
      });
    }
    const found = (kind === "bzz" ? files : chunks).get(id);
    return found ? new Response(new Uint8Array(found), { headers: { "content-type": "application/octet-stream" } }) : missing();
  };

  const resolvePlaylist = (payloadText: string): string => {
    if (payloadText.startsWith("#EXTM3U")) return payloadText;
    const parsed = JSON.parse(payloadText) as { reference: string };
    const stored = files.get(parsed.reference);
    assert.ok(stored, `playlist pointer ${parsed.reference} missing from storage`);
    return new TextDecoder().decode(stored);
  };

  return {
    handler,
    files,
    chunks,
    slotWrites,
    feedPayloads,
    resolvePlaylist,
    setOffline(value: boolean) {
      offline = value;
    },
    setRejectFile(fn: ((digest: string) => boolean) | undefined) {
      rejectFile = fn;
    },
  };
}

async function setupBroadcast(t: TestContext) {
  const { db, media, dispose } = await communityRuntime();
  const bee = beeNode();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(NODE)) return bee.handler(input, init);
    return originalFetch(input, init);
  };
  let playlistReads = 0;
  const countedMedia = new Proxy(media, {
    get(target, prop, receiver) {
      if (prop === "get") {
        return async (key: string) => {
          if (key.endsWith("/live.m3u8")) playlistReads++;
          return target.get(key);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const communityId = "0x" + word("community-" + crypto.randomUUID());
  const postId = "0x" + word("post-" + crypto.randomUUID());
  const id = crypto.randomUUID();
  const setupId = crypto.randomUUID();
  const accountId = crypto.randomUUID();
  const captureId = crypto.randomUUID();
  const at = Date.now();
  const claim = {
    order: hashJson("order"),
    tx: hashJson("tx"),
    batch: hashJson(BATCH),
    binding: hashJson("binding"),
  };
  const broadcast: LiveBroadcastView & {
    hostCapture: { id: string; lastAtMs: number };
    paidAdmission: unknown;
  } = {
    schema: LIVE_BROADCAST_VERSION,
    id,
    setupId,
    accountId,
    communityId,
    postId,
    slug: "storage-outage",
    postPath: "/posts/storage-outage/",
    title: "Storage outage",
    state: "live",
    startedAtMs: at,
    replayUntilMs: at + 72 * 3_600_000,
    playlistPath: "live.m3u8",
    mediaTransport: "swarm",
    createdAtMs: at,
    updatedAtMs: at,
    hostCapture: { id: captureId, lastAtMs: at },
    paidAdmission: {
      ...claim,
      writer: paidWriterRecord({ communityId, setupId, accountId, hostWallet: HOST }, OWNER, BATCH, claim),
    },
  };
  await db
    .prepare(
      `INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,admitted_at_ms,created_at_ms,updated_at_ms)
       VALUES(?,?,?,?,?,?,'live',?,?,?,?)`,
    )
    .bind(communityId, id, setupId, accountId, postId, broadcast.slug, JSON.stringify(broadcast), at, at, at)
    .run();

  const transports: ReturnType<typeof createSwarmLiveTransport>[] = [];
  const makeTransport = () => {
    const tr = createSwarmLiveTransport(
      db,
      countedMedia,
      {
        paidOwner: OWNER,
        hostWallet: HOST,
        nodeUrl: NODE,
        gatewayUrl: GATEWAY,
        feedPrivateKey: FEED_KEY,
      },
      { recoverOnStart: false },
    );
    transports.push(tr);
    return tr;
  };

  t.after(async () => {
    for (const tr of transports) tr.close();
    globalThis.fetch = originalFetch;
    await dispose();
  });

  const accept = (tr: ReturnType<typeof createSwarmLiveTransport>, path: string, text: string) =>
    tr.accept({
      broadcast,
      path,
      bytes: bytes(text),
      captureId,
      orderedCapture: true,
      contentType: path.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp4",
      captureCompletedAtMs: Date.now(),
      ...(path.startsWith("segment-") ? { segmentTiming: `2,${timeAt(Number(/\d+/.exec(path)?.[0] ?? 1))}` } : {}),
    });

  return {
    db,
    media,
    bee,
    broadcast,
    captureId,
    makeTransport,
    accept,
    get playlistReads() {
      return playlistReads;
    },
    resetPlaylistReads() {
      playlistReads = 0;
    },
  };
}

test("storage outage backlog: bounded playlist reads, 70-minute retry recovery, ordered complete playlists, no duplicate slots", async (t) => {
  const f = await setupBroadcast(t);
  const tr = f.makeTransport();
  await tr.status(f.broadcast);

  const before = 20;
  const missed = 120;
  const total = before + missed;
  const at = Date.now();
  const insert = `INSERT INTO live_swarm_publication_events(community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,attempts,
    ingest_sha256,capture_completed_at_ms,reference,feed_index,payload_sha256,error,confirmed_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;
  const rows: unknown[][] = [];
  let seq = 1;
  const seed = async (
    path: string,
    body: string,
    status: string,
    attempts: number,
    reference: string | null,
    feedIndex: string | null,
    payloadSha: string | null,
    error: string | null,
  ) => {
    const n = seq++;
    const kind = path === "live.m3u8" ? "playlist" : "media";
    const data = bytes(body);
    const digest = sha(data);
    await f.media.put(
      `live/${f.broadcast.communityId}/broadcast/${f.broadcast.id}/swarm-version/${String(n).padStart(8, "0")}/${path}`,
      data,
      { customMetadata: { ingestsha256: digest, orderedsegment: "1" } },
    );
    if (reference && kind === "media") f.bee.files.set(reference, data);
    rows.push([
      f.broadcast.communityId,
      f.broadcast.id,
      n,
      path,
      kind,
      status,
      data.byteLength,
      at,
      attempts,
      digest,
      at - 1_000_000 + n,
      reference,
      feedIndex,
      payloadSha,
      error,
      status === "confirmed" ? at : null,
    ]);
  };

  await seed("init.m4s", "init", "confirmed", 1, sha(bytes("init")), null, null, null);
  for (let n = 1; n <= total; n++) {
    const piece = `piece-${n}`;
    const stored = n <= before;
    // Simulate segments that have been retrying for ~70 minutes (140 rounds = 420 attempts).
    await seed(
      `segment-${n}.m4s`,
      piece,
      stored ? "confirmed" : "failed",
      stored ? 1 : 420,
      stored ? sha(bytes(piece)) : null,
      null,
      null,
      stored ? null : "HTTP 503 [retry_after=1]",
    );
    if (n === before) {
      await seed("live.m3u8", manifest(n), "confirmed", 1, word("prior-pl"), slotHex(0), word("prior-hash"), null);
    } else if (n > before) {
      await seed("live.m3u8", manifest(n), "pending", 0, null, null, null, null);
    }
  }
  for (let i = 0; i < rows.length; i += 60) {
    await f.db.batch(rows.slice(i, i + 60).map((row) => f.db.prepare(insert).bind(...row)));
  }
  await f.db
    .prepare("UPDATE live_swarm_publications SET next_sequence=? WHERE community_id=? AND broadcast_id=?")
    .bind(seq, f.broadcast.communityId, f.broadcast.id)
    .run();

  // While storage is still away, accepting a new piece and draining does not scan all 120 waiting playlists.
  f.bee.setOffline(true);
  f.resetPlaylistReads();
  const awayStart = performance.now();
  await f.accept(tr, `segment-${total + 1}.m4s`, `piece-${total + 1}`);
  await f.accept(tr, "live.m3u8", manifest(total + 1));
  assert.ok(performance.now() - awayStart < 2_000, "accept stalled while storage was away");
  await tr.drain(f.broadcast);
  // Only the first blocked waiting playlist (plus accept's checkCapturePlaylist read of the latest) should be read.
  assert.ok(
    f.playlistReads <= 10,
    `expected bounded playlist R2 reads during outage, got ${f.playlistReads} for ${missed} waiting playlists`,
  );
  assert.equal(f.bee.feedPayloads.length, 0, "no feed writes should occur while storage is away");

  // Storage returns: clear retry_after so recovery runs immediately without waiting 30 s.
  f.bee.setOffline(false);
  await f.db
    .prepare(
      `UPDATE live_swarm_publication_events SET error='HTTP 503 [retry_after=1]'
       WHERE community_id=? AND broadcast_id=? AND kind='media' AND status='failed'`,
    )
    .bind(f.broadcast.communityId, f.broadcast.id)
    .run();

  f.resetPlaylistReads();
  await tr.drain(f.broadcast);

  const status = await tr.status(f.broadcast);
  assert.equal(status.confirmedFiles, total + 2, "all missed segments (after 420 attempts) plus init and new piece must confirm");
  assert.equal(status.pendingFiles, 0);
  assert.equal(status.failedFiles, 0);
  assert.equal(status.pendingPlaylistUpdates, 0);
  assert.ok(f.bee.feedPayloads.length >= 1, "at least one playlist update must be published");

  // Verify every published playlist is complete, references stored files, and is strictly increasing in order.
  let previousCount = before;
  for (const payload of f.bee.feedPayloads) {
    const text = f.bee.resolvePlaylist(payload);
    const urls = [...text.matchAll(/\/bzz\/([0-9a-f]{64})\//g)].map((m) => m[1]!);
    // init.m4s + N segments
    assert.ok(urls.length > previousCount + 1, `playlist did not advance past ${previousCount} segments`);
    for (const ref of urls) {
      assert.ok(f.bee.files.has(ref), `published playlist references missing storage object ${ref}`);
    }
    previousCount = urls.length - 1;
  }
  assert.equal(previousCount, total + 1, "final published playlist must include every segment through the newest");

  // Verify no feed slot was written twice.
  for (const [slot, writes] of f.bee.slotWrites) {
    assert.equal(writes.length, 1, `feed slot ${slot} was written ${writes.length} times`);
  }
});

test("crossed segment before older cumulative playlist still publishes the playable playlist", async (t) => {
  const f = await setupBroadcast(t);
  const tr = f.makeTransport();

  await f.accept(tr, "init.m4s", "init");
  await f.accept(tr, "segment-1.m4s", "piece-1");
  await tr.drain(f.broadcast);

  // Segment 2 fails to upload, and commits BEFORE playlist(1) arrives.
  f.bee.setRejectFile((digest) => digest === sha(bytes("piece-2")));
  await f.accept(tr, "segment-2.m4s", "piece-2");
  await f.accept(tr, "live.m3u8", manifest(1));
  await f.accept(tr, "live.m3u8", manifest(2));
  await tr.drain(f.broadcast);

  assert.equal(f.bee.feedPayloads.length, 1, "playable playlist(1) must be published despite failed segment-2 ahead of it");
  const published = f.bee.resolvePlaylist(f.bee.feedPayloads[0]!);
  assert.equal([...published.matchAll(/#EXTINF:/g)].length, 1);

  // Once segment-2 succeeds, playlist(2) publishes into the next slot.
  f.bee.setRejectFile(undefined);
  await f.db
    .prepare(
      `UPDATE live_swarm_publication_events SET error='HTTP 503 [retry_after=1]'
       WHERE community_id=? AND broadcast_id=? AND path='segment-2.m4s'`,
    )
    .bind(f.broadcast.communityId, f.broadcast.id)
    .run();
  await tr.drain(f.broadcast);
  assert.equal(f.bee.feedPayloads.length, 2);
  assert.equal([...f.bee.resolvePlaylist(f.bee.feedPayloads[1]!).matchAll(/#EXTINF:/g)].length, 2);
});

test("End during a storage outage fails cleanly and finishes the replay once storage returns", async (t) => {
  const now = Date.now;
  let clockShift = 0;
  t.mock.method(Date, "now", () => now() + clockShift);

  const f = await setupBroadcast(t);
  const tr = f.makeTransport();

  await f.accept(tr, "init.m4s", "init");
  await f.accept(tr, "segment-1.m4s", "piece-1");
  await f.accept(tr, "live.m3u8", manifest(1));
  await tr.drain(f.broadcast);
  assert.equal(f.bee.feedPayloads.length, 1);

  // Storage goes away; host records segments 2 and 3, sends closing playlist, and presses End.
  f.bee.setOffline(true);
  await f.accept(tr, "segment-2.m4s", "piece-2");
  await f.accept(tr, "segment-3.m4s", "piece-3");
  await f.accept(tr, "live.m3u8", manifest(3, true));

  // Advance clock past FINALIZE_TIMEOUT_MS while finalize polls so the test stays fast.
  const firstEnd = tr.finalize(f.broadcast, f.captureId);
  const timer = setInterval(() => {
    clockShift += 5_000;
  }, 100);
  try {
    await assert.rejects(
      firstEnd,
      (error: unknown) => error instanceof CommunityError && error.code === "live_final_playlist_unconfirmed" && error.status === 503,
    );
  } finally {
    clearInterval(timer);
  }
  assert.equal((await tr.status(f.broadcast)).finalSequence, undefined, "failed End must not seal the replay");

  // Storage returns; host presses End again and gets a complete finished replay.
  f.bee.setOffline(false);
  await tr.finalize(f.broadcast, f.captureId);

  const status = await tr.status(f.broadcast);
  assert.ok(status.finalSequence !== undefined, "second End must seal the replay");
  const replayBytes = await tr.readPlaylist(f.broadcast);
  assert.ok(replayBytes, "replay playlist must be readable after second End");
  const replayText = new TextDecoder().decode(replayBytes);
  assert.ok(replayText.includes("#EXT-X-ENDLIST"));
  assert.equal([...replayText.matchAll(/#EXTINF:/g)].length, 3);
  for (const [slot, writes] of f.bee.slotWrites) {
    assert.equal(writes.length, 1, `feed slot ${slot} was written ${writes.length} times`);
  }
});

test("host leaving during a storage outage finishes the replay at the gap once storage returns", async (t) => {
  const f = await setupBroadcast(t);
  const tr = f.makeTransport();

  await f.accept(tr, "init.m4s", "init");
  await f.accept(tr, "segment-1.m4s", "piece-1");
  await f.accept(tr, "live.m3u8", manifest(1));
  await tr.drain(f.broadcast);
  assert.equal(f.bee.feedPayloads.length, 1);

  // Storage goes away; host sends segment 2 and playlist 2, then disconnects and grace expires.
  f.bee.setOffline(true);
  await f.accept(tr, "segment-2.m4s", "piece-2");
  await f.accept(tr, "live.m3u8", manifest(2));
  await tr.drain(f.broadcast);

  const expiredAt = Date.now() - 120_000;
  await f.db
    .prepare(
      `UPDATE live_broadcasts
       SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?)
       WHERE community_id=? AND broadcast_id=?`,
    )
    .bind(expiredAt, f.broadcast.communityId, f.broadcast.id)
    .run();

  const logged: string[] = [];
  t.mock.method(console, "error", (line: unknown) => {
    logged.push(String(line));
  });

  // First recovery while storage is still down ends the Live with replayPending=true.
  await tr.recover!();
  const afterExpire = await f.db
    .prepare("SELECT admission_state, broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?")
    .bind(f.broadcast.communityId, f.broadcast.id)
    .first<{ admission_state: string; broadcast_json: string }>();
  assert.equal(afterExpire?.admission_state, "ended");
  const expiredBroadcast = JSON.parse(afterExpire!.broadcast_json) as { endReason?: string; replayPending?: boolean };
  assert.equal(expiredBroadcast.endReason, "grace_expired");
  assert.equal(expiredBroadcast.replayPending, true);

  // Another recovery while storage is still down leaves replayPending=true and writes nothing.
  await tr.recover!();
  assert.equal(f.bee.feedPayloads.length, 1);

  // Storage returns: recovery closes the replay cleanly at segment 1 and logs live_replay_ends_at_gap.
  f.bee.setOffline(false);
  await tr.recover!();

  const afterRecovery = await f.db
    .prepare("SELECT admission_state, broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?")
    .bind(f.broadcast.communityId, f.broadcast.id)
    .first<{ admission_state: string; broadcast_json: string }>();
  const finalBroadcast = JSON.parse(afterRecovery!.broadcast_json) as { replayPending?: boolean };
  assert.equal(finalBroadcast.replayPending, undefined, "replayPending must clear once the closing playlist is sealed");

  const replayBytes = await tr.readPlaylist(f.broadcast);
  assert.ok(replayBytes, "replay playlist must be readable after second End");
  const replayText = new TextDecoder().decode(replayBytes);
  assert.ok(replayText.includes("#EXT-X-ENDLIST"));
  assert.equal([...replayText.matchAll(/#EXTINF:/g)].length, 1);
  assert.deepEqual(
    logged.filter((line) => line.includes("live_replay_ends_at_gap")).map((line) => JSON.parse(line)),
    [{ level: "error", event: "live_replay_ends_at_gap", broadcastId: f.broadcast.id, segments: 1, lost: 1 }],
  );
  for (const [slot, writes] of f.bee.slotWrites) {
    assert.equal(writes.length, 1, `feed slot ${slot} was written ${writes.length} times`);
  }
});
