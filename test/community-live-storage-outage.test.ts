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
  const makeTransport = (opts?: {
    db?: typeof db;
    media?: typeof countedMedia;
    scheduled?: { deadlineMs: number };
  }) => {
    const tr = createSwarmLiveTransport(
      opts?.db ?? db,
      opts?.media ?? countedMedia,
      {
        paidOwner: OWNER,
        hostWallet: HOST,
        nodeUrl: NODE,
        gatewayUrl: GATEWAY,
        feedPrivateKey: FEED_KEY,
      },
      { recoverOnStart: false, ...(opts?.scheduled ? { scheduledPrivate: opts.scheduled } : {}) },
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

test("host leaving during a storage outage retains acknowledged media once storage returns", async (t) => {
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

  // Wait past the 2 s retry_after backoff, then storage returns: recovery uploads segment 2 and closes the 2-segment replay.
  await new Promise((r) => setTimeout(r, 2_100));
  f.bee.setOffline(false);
  await tr.recover!();

  const afterRecovery = await f.db
    .prepare("SELECT admission_state, broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?")
    .bind(f.broadcast.communityId, f.broadcast.id)
    .first<{ admission_state: string; broadcast_json: string }>();
  const finalBroadcast = JSON.parse(afterRecovery!.broadcast_json) as { replayPending?: boolean };
  assert.equal(finalBroadcast.replayPending, undefined, "replayPending must clear once the closing playlist is sealed");

  const replayBytes = await tr.readPlaylist(f.broadcast);
  assert.ok(replayBytes, "replay playlist must be readable after recovery");
  const replayText = new TextDecoder().decode(replayBytes);
  assert.ok(replayText.includes("#EXT-X-ENDLIST"));
  assert.equal([...replayText.matchAll(/#EXTINF:/g)].length, 2, "acknowledged segment 2 must be retained in the replay");
  assert.deepEqual(logged.filter((line) => line.includes("live_replay_ends_at_gap")), []);
  for (const [slot, writes] of f.bee.slotWrites) {
    assert.equal(writes.length, 1, `feed slot ${slot} was written ${writes.length} times`);
  }
});

test("lost database reply after media confirmation does not strand waiting playlists", async (t) => {
  const f = await setupBroadcast(t);
  const tr0 = f.makeTransport();
  await f.accept(tr0, "init.m4s", "init");
  await f.accept(tr0, "segment-1.m4s", "piece-1");
  await f.accept(tr0, "live.m3u8", manifest(1));
  await tr0.drain(f.broadcast);
  assert.equal(f.bee.feedPayloads.length, 1);
  tr0.close();

  // Pause segment-2's Bee upload until nextFeedPlaylist has cached blockedPlaylistPath = "segment-2.m4s".
  const seg2Digest = sha(bytes("piece-2"));
  const releaseUpload = Promise.withResolvers<void>();
  const uploadStarted = Promise.withResolvers<void>();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    if (req.method === "POST" && new URL(req.url).pathname === "/bzz") {
      const clone = req.clone();
      const body = new Uint8Array(await clone.arrayBuffer());
      if (sha(body) === seg2Digest) {
        uploadStarted.resolve();
        await releaseUpload.promise;
      }
    }
    return origFetch(req);
  };
  t.after(() => { globalThis.fetch = origFetch; });

  // Drop the D1 reply once when segment-2's confirmation commits.
  let droppedConfirm = false;
  const flakyDb = new Proxy(f.db, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!sql.includes("UPDATE live_swarm_publication_events SET status=?")) return stmt;
          return new Proxy(stmt, {
            get(sTarget, sProp, sReceiver) {
              if (sProp === "bind") {
                return (...args: unknown[]) => {
                  const bound = sTarget.bind(...args);
                  if (args[0] !== "confirmed" || droppedConfirm) return bound;
                  return new Proxy(bound, {
                    get(bTarget, bProp, bReceiver) {
                      if (bProp === "run") {
                        return async () => {
                          await bTarget.run();
                          if (!droppedConfirm) {
                            droppedConfirm = true;
                            throw new Error("fixture_lost_d1_reply");
                          }
                          return { success: true, meta: { changes: 1 } };
                        };
                      }
                      const bv = Reflect.get(bTarget, bProp, bReceiver);
                      return typeof bv === "function" ? bv.bind(bTarget) : bv;
                    },
                  });
                };
              }
              const sv = Reflect.get(sTarget, sProp, sReceiver);
              return typeof sv === "function" ? sv.bind(sTarget) : sv;
            },
          });
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  let playlist2ReadWhileBlocked = false;
  let uploadReleased = false;
  const playlist2Inspected = Promise.withResolvers<void>();
  const trackedMedia = new Proxy(f.media, {
    get(target, prop, receiver) {
      if (prop === "get") {
        return async (key: string) => {
          const obj = await target.get(key);
          if (key.endsWith("/00000005/live.m3u8") && !uploadReleased) {
            playlist2ReadWhileBlocked = true;
            playlist2Inspected.resolve();
          }
          return obj;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const tr = f.makeTransport({ db: flakyDb, media: trackedMedia });
  await f.accept(tr, "segment-2.m4s", "piece-2");
  await f.accept(tr, "live.m3u8", manifest(2));
  const draining = tr.drain(f.broadcast);
  await uploadStarted.promise;
  // Wait specifically for nextFeedPlaylist to read playlist 2 (sequence 5) while segment-2 is still blocked.
  await Promise.race([
    playlist2Inspected.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for playlist 2 inspection")), 5_000)),
  ]);
  assert.equal(playlist2ReadWhileBlocked, true, "expected nextFeedPlaylist to inspect playlist 2 while segment-2 was blocked");
  // Let playlistBlocker finish decoding and populate runtime.blockedPlaylistPath before releasing the upload.
  await new Promise((r) => setTimeout(r, 25));
  uploadReleased = true;
  releaseUpload.resolve();
  await draining;

  assert.equal(droppedConfirm, true, "test must trigger the lost D1 confirmation reply");
  assert.equal(f.bee.feedPayloads.length, 2, "playlist 2 must still be published after a lost confirmation reply");
  const latest = f.bee.resolvePlaylist(f.bee.feedPayloads.at(-1)!);
  assert.equal([...latest.matchAll(/#EXTINF:/g)].length, 2);
});

test("missing intermediate playlist object does not exclude newer playable playlists", async (t) => {
  const f = await setupBroadcast(t);
  const tr = f.makeTransport();

  await f.accept(tr, "init.m4s", "init");
  await f.accept(tr, "segment-1.m4s", "piece-1");
  await f.accept(tr, "live.m3u8", manifest(1));
  await tr.drain(f.broadcast);
  assert.equal(f.bee.feedPayloads.length, 1);

  // Queue segments 2..8 and playlists 2..8 while offline, plus an unconfirmed segment-9 before playlist 7
  // so firstUnconfirmedMediaSeq splits at playlist 7 (whose R2 object is missing) while playlist 8 is ready.
  f.bee.setOffline(true);
  for (let i = 2; i <= 6; i++) {
    await f.accept(tr, `segment-${i}.m4s`, `piece-${i}`);
    await f.accept(tr, "live.m3u8", manifest(i));
  }
  await f.accept(tr, "segment-7.m4s", "piece-7");
  await f.accept(tr, "segment-8.m4s", "piece-8");
  await f.accept(tr, "segment-9.m4s", "piece-9");
  await f.accept(tr, "live.m3u8", manifest(7));
  await f.accept(tr, "live.m3u8", manifest(8));
  await f.accept(tr, "live.m3u8", manifest(9));
  await tr.drain(f.broadcast);

  // Delete playlist 7's R2 object while keeping playlist 8 intact.
  const rows = (await f.db
    .prepare(
      `SELECT sequence, path FROM live_swarm_publication_events
       WHERE community_id=? AND broadcast_id=? AND kind='playlist' ORDER BY sequence`,
    )
    .bind(f.broadcast.communityId, f.broadcast.id)
    .all<{ sequence: number; path: string }>()).results;
  const playlist7 = rows[6]!;
  assert.ok(playlist7, "expected playlist 7 row");
  await f.media.delete(
    `live/${f.broadcast.communityId}/broadcast/${f.broadcast.id}/swarm-version/${String(playlist7.sequence).padStart(8, "0")}/${playlist7.path}`,
  );
  // Reset failed media rows so they upload immediately once storage returns.
  await f.db
    .prepare(
      `UPDATE live_swarm_publication_events SET status='pending', attempts=0, error=NULL
       WHERE community_id=? AND broadcast_id=? AND kind='media' AND status='failed'`,
    )
    .bind(f.broadcast.communityId, f.broadcast.id)
    .run();

  // Keep segment-9 failing while segments 2..8 confirm.
  const seg9Digest = sha(bytes("piece-9"));
  f.bee.setRejectFile((digest) => digest === seg9Digest);
  f.bee.setOffline(false);
  await tr.drain(f.broadcast);

  assert.equal(f.bee.feedPayloads.length, 2, "must publish playlist 8 despite missing playlist 7 object");
  const published = f.bee.resolvePlaylist(f.bee.feedPayloads.at(-1)!);
  assert.equal([...published.matchAll(/#EXTINF:/g)].length, 8, "must select playlist 8 rather than stopping before missing playlist 7");
});

test("scheduled recovery closes a 2,100-segment backlog within one 13 s round under 7 ms head reads", async (t) => {
  const f = await setupBroadcast(t);
  const tr0 = f.makeTransport();
  await f.accept(tr0, "init.m4s", "init");
  await f.accept(tr0, "segment-1.m4s", "piece-1");
  await f.accept(tr0, "live.m3u8", manifest(1));
  await tr0.drain(f.broadcast);
  assert.equal(f.bee.feedPayloads.length, 1);
  tr0.close();

  const totalExtra = 2_100;
  const now = Date.now();
  const baseSeq = 4;
  // Seed 2,100 confirmed segments in D1; serve their head metadata with a 7 ms latency each.
  for (let start = 0; start < totalExtra; start += 200) {
    const end = Math.min(totalExtra, start + 200);
    const stmts = [];
    for (let i = start; i < end; i++) {
      const segNum = i + 2;
      const seq = baseSeq + i;
      const ref = word(`seg-ref-${segNum}`);
      stmts.push(
        f.db.prepare(
          `INSERT INTO live_swarm_publication_events
           (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,attempts,ingest_sha256,capture_completed_at_ms,reference,confirmed_at_ms)
           VALUES(?,?,?,?,?,'confirmed',16,?,1,?,?,?,?)`,
        ).bind(f.broadcast.communityId, f.broadcast.id, seq, `segment-${segNum}.m4s`, "media", now, ref, now, ref, now),
      );
    }
    await f.db.batch(stmts);
  }
  await f.db
    .prepare("UPDATE live_swarm_publications SET next_sequence=?, lease_owner=NULL, lease_expires_at_ms=0 WHERE community_id=? AND broadcast_id=?")
    .bind(baseSeq + totalExtra, f.broadcast.communityId, f.broadcast.id)
    .run();
  await f.db
    .prepare(
      `UPDATE live_broadcasts
       SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?)
       WHERE community_id=? AND broadcast_id=?`,
    )
    .bind(now - 120_000, f.broadcast.communityId, f.broadcast.id)
    .run();

  let headCalls = 0;
  const slowHeadMedia = new Proxy(f.media, {
    get(target, prop, receiver) {
      if (prop === "head") {
        return async (key: string) => {
          headCalls++;
          await new Promise((r) => setTimeout(r, 7));
          const match = /\/segment-(\d+)\.m4s$/.exec(key);
          if (match) {
            const n = Number(match[1]);
            return { customMetadata: { segmenttiming: `2,${timeAt(n)}`, orderedsegment: "1" } };
          }
          return target.head(key);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const startedAt = Date.now();
  const scheduledTr = f.makeTransport({ media: slowHeadMedia, scheduled: { deadlineMs: startedAt + 13_000 } });
  await scheduledTr.recover!();
  const elapsedMs = Date.now() - startedAt;

  assert.equal(headCalls, totalExtra, "must read all 2,100 segment heads");
  assert.ok(elapsedMs < 13_000, `2,100-segment scheduled close took ${elapsedMs} ms, exceeding 13 s budget`);
  const after = await f.db
    .prepare("SELECT admission_state, broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?")
    .bind(f.broadcast.communityId, f.broadcast.id)
    .first<{ admission_state: string; broadcast_json: string }>();
  assert.equal(after?.admission_state, "ended");
  assert.equal((JSON.parse(after!.broadcast_json) as { replayPending?: boolean }).replayPending, undefined);
  const latest = f.bee.resolvePlaylist(f.bee.feedPayloads.at(-1)!);
  assert.ok(latest.includes("#EXT-X-ENDLIST"));
  assert.equal([...latest.matchAll(/#EXTINF:/g)].length, totalExtra + 1);
});

test("ordinary paid recovery drains a multi-round backlog before closing the complete replay", async (t) => {
  const f = await setupBroadcast(t);
  const tr = f.makeTransport();

  await f.accept(tr, "init.m4s", "init");
  await f.accept(tr, "segment-1.m4s", "piece-1");
  await f.accept(tr, "live.m3u8", manifest(1));
  await tr.drain(f.broadcast);
  assert.equal(f.bee.feedPayloads.length, 1);

  f.bee.setOffline(true);
  for (let i = 2; i <= 7; i++) {
    await f.accept(tr, `segment-${i}.m4s`, `piece-${i}`);
  }
  await f.accept(tr, "live.m3u8", manifest(7));
  await tr.drain(f.broadcast);

  await f.db
    .prepare(
      `UPDATE live_broadcasts
       SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?)
       WHERE community_id=? AND broadcast_id=?`,
    )
    .bind(Date.now() - 120_000, f.broadcast.communityId, f.broadcast.id)
    .run();

  const digestOf = (n: number) => sha(bytes(`piece-${n}`));
  const readPending = async () => {
    const row = await f.db
      .prepare("SELECT admission_state, broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?")
      .bind(f.broadcast.communityId, f.broadcast.id)
      .first<{ admission_state: string; broadcast_json: string }>();
    return {
      admission: row?.admission_state,
      replayPending: (JSON.parse(row!.broadcast_json) as { replayPending?: boolean }).replayPending,
    };
  };

  // Round 1 (expiry): only segments 2..3 succeed; segments 4..7 still fail, so replay must stay pending.
  f.bee.setOffline(false);
  f.bee.setRejectFile((d) => ![digestOf(2), digestOf(3)].includes(d));
  await tr.recover!();
  assert.deepEqual(await readPending(), { admission: "ended", replayPending: true });
  assert.equal(f.bee.feedPayloads.length, 1, "must not close at segment 3 while segments 4..7 are recoverable");

  // Round 2 (after retry_after): segments 4..5 succeed; segments 6..7 still fail, so replay stays pending.
  await f.db
    .prepare(
      `UPDATE live_swarm_publication_events SET error='retry [retry_after=1]'
       WHERE community_id=? AND broadcast_id=? AND kind='media' AND status='failed'`,
    )
    .bind(f.broadcast.communityId, f.broadcast.id)
    .run();
  f.bee.setRejectFile((d) => ![digestOf(4), digestOf(5)].includes(d));
  await tr.recover!();
  assert.deepEqual(await readPending(), { admission: "ended", replayPending: true });
  assert.equal(f.bee.feedPayloads.length, 1, "must not close at segment 5 while segments 6..7 are recoverable");

  // Round 3: segments 6..7 succeed, closing the complete 7-segment replay.
  await f.db
    .prepare(
      `UPDATE live_swarm_publication_events SET error='retry [retry_after=1]'
       WHERE community_id=? AND broadcast_id=? AND kind='media' AND status='failed'`,
    )
    .bind(f.broadcast.communityId, f.broadcast.id)
    .run();
  f.bee.setRejectFile(undefined);
  await tr.recover!();
  assert.deepEqual(await readPending(), { admission: "ended", replayPending: undefined });
  assert.equal(f.bee.feedPayloads.length, 2);
  const replay = f.bee.resolvePlaylist(f.bee.feedPayloads.at(-1)!);
  assert.ok(replay.includes("#EXT-X-ENDLIST"));
  assert.equal([...replay.matchAll(/#EXTINF:/g)].length, 7);
});

test("scheduled recovery saves progress within 13 s per round under worst-case 2,100-segment backlog, 7 s feed lookup, and 2 s slot/file calls", async (t) => {
  const f = await setupBroadcast(t);
  const tr0 = f.makeTransport();
  await f.accept(tr0, "init.m4s", "init");
  await f.accept(tr0, "segment-1.m4s", "piece-1");
  await f.accept(tr0, "live.m3u8", manifest(1));
  await tr0.drain(f.broadcast);
  assert.equal(f.bee.feedPayloads.length, 1);
  tr0.close();

  const totalExtra = 2_100;
  const now = Date.now();
  const baseSeq = 4;
  for (let start = 0; start < totalExtra; start += 200) {
    const end = Math.min(totalExtra, start + 200);
    const stmts = [];
    for (let i = start; i < end; i++) {
      const segNum = i + 2;
      const seq = baseSeq + i;
      const ref = word(`worst-seg-ref-${segNum}`);
      stmts.push(
        f.db.prepare(
          `INSERT INTO live_swarm_publication_events
           (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,attempts,ingest_sha256,capture_completed_at_ms,reference,confirmed_at_ms)
           VALUES(?,?,?,?,?,'confirmed',16,?,1,?,?,?,?)`,
        ).bind(f.broadcast.communityId, f.broadcast.id, seq, `segment-${segNum}.m4s`, "media", now, ref, now, ref, now),
      );
    }
    await f.db.batch(stmts);
  }
  await f.db
    .prepare("UPDATE live_swarm_publications SET next_sequence=?, lease_owner=NULL, lease_expires_at_ms=0 WHERE community_id=? AND broadcast_id=?")
    .bind(baseSeq + totalExtra, f.broadcast.communityId, f.broadcast.id)
    .run();
  await f.db
    .prepare(
      `UPDATE live_broadcasts
       SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?)
       WHERE community_id=? AND broadcast_id=?`,
    )
    .bind(now - 120_000, f.broadcast.communityId, f.broadcast.id)
    .run();

  const slowHeadMedia = new Proxy(f.media, {
    get(target, prop, receiver) {
      if (prop === "head") {
        return async (key: string) => {
          await new Promise((r) => setTimeout(r, 7));
          const match = /\/segment-(\d+)\.m4s$/.exec(key);
          if (match) {
            const n = Number(match[1]);
            return { customMetadata: { segmenttiming: `2,${timeAt(n)}`, orderedsegment: "1" } };
          }
          return target.head(key);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const abortableDelay = (ms: number, signal?: AbortSignal | null) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });

  let socCompletedAtMs: number | undefined;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin === NODE) {
      if (url.pathname.startsWith("/feeds/")) await abortableDelay(7_000, req.signal);
      else if (url.pathname.startsWith("/chunks/") || url.pathname.startsWith("/bzz") || url.pathname.startsWith("/soc/"))
        await abortableDelay(2_000, req.signal);
    }
    const res = await origFetch(req);
    if (url.origin === NODE && url.pathname.startsWith("/soc/") && res.ok) socCompletedAtMs = Date.now();
    return res;
  };
  t.after(() => { globalThis.fetch = origFetch; });

  const roundTimes: number[] = [];
  let socUploadElapsedMs: number | undefined;
  let settlementElapsedMs: number | undefined;
  for (let round = 0; round < 3; round++) {
    const socBefore = socCompletedAtMs;
    const roundStart = Date.now();
    // 15 s total deadline = 13 s working window + 2 s settle window (SCHEDULED_LIVE_RECOVERY_MS).
    const scheduledTr = f.makeTransport({ media: slowHeadMedia, scheduled: { deadlineMs: roundStart + 15_000 } });
    await scheduledTr.recover!();
    const elapsed = Date.now() - roundStart;
    roundTimes.push(elapsed);
    assert.ok(elapsed < 15_000, `round ${round + 1} took ${elapsed} ms, exceeding 15 s scheduled deadline`);
    if (socCompletedAtMs !== socBefore && socCompletedAtMs !== undefined) {
      socUploadElapsedMs = socCompletedAtMs - roundStart;
      assert.ok(socUploadElapsedMs <= 13_000, `SOC upload finished at ${socUploadElapsedMs} ms, exceeding 13 s working window`);
    }
    const row = await f.db
      .prepare("SELECT admission_state, broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?")
      .bind(f.broadcast.communityId, f.broadcast.id)
      .first<{ admission_state: string; broadcast_json: string }>();
    const view = JSON.parse(row!.broadcast_json) as { replayPending?: boolean; recovery?: { intent?: { index?: string; sentAtMs?: number } } };
    if (round === 0) {
      assert.equal(row?.admission_state, "ended");
      assert.ok(view.recovery?.intent?.index && view.recovery.intent.sentAtMs, "round 1 must save closing intent");
      const intentElapsedMs = view.recovery.intent.sentAtMs - roundStart;
      assert.ok(intentElapsedMs <= 13_000, `round 1 saved closing intent at ${intentElapsedMs} ms, exceeding 13 s working window`);
    }
    if (view.replayPending === undefined) {
      settlementElapsedMs = elapsed;
      assert.ok(settlementElapsedMs <= 13_000, `settlement round took ${settlementElapsedMs} ms, exceeding 13 s working window`);
      break;
    }
    // Simulate the 60 s interval before the next scheduled tick so SOC_QUIET_MS (30 s) has elapsed.
    if (view.recovery?.intent?.index) {
      await f.db
        .prepare(
          `UPDATE live_broadcasts
           SET broadcast_json=json_set(broadcast_json,'$.recovery.intent.sentAtMs',?,'$.recovery.intent.nextAtMs',0)
           WHERE community_id=? AND broadcast_id=?`,
        )
        .bind(Date.now() - 35_000, f.broadcast.communityId, f.broadcast.id)
        .run();
    }
  }
  assert.ok(socUploadElapsedMs !== undefined, "expected closing SOC upload to complete within 13 s working window");
  assert.ok(settlementElapsedMs !== undefined, "expected closing settlement to complete within 13 s working window");

  const finalRow = await f.db
    .prepare("SELECT broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?")
    .bind(f.broadcast.communityId, f.broadcast.id)
    .first<{ broadcast_json: string }>();
  assert.equal(
    (JSON.parse(finalRow!.broadcast_json) as { replayPending?: boolean }).replayPending,
    undefined,
    `worst-case 2,100-segment scheduled close did not settle in 3 rounds (${roundTimes.join(", ")} ms)`,
  );
  const latest = f.bee.resolvePlaylist(f.bee.feedPayloads.at(-1)!);
  assert.ok(latest.includes("#EXT-X-ENDLIST"));
  assert.equal([...latest.matchAll(/#EXTINF:/g)].length, totalExtra + 1);
  for (const [slot, writes] of f.bee.slotWrites) {
    assert.equal(writes.length, 1, `feed slot ${slot} was written ${writes.length} times`);
  }
});

test("ordinary paid finishExpired with triedMedia and an unresolved feed intent stays within DISPATCH_MS and lets another Live recover", { timeout: 120_000 }, async (t) => {
  const f = await setupBroadcast(t);
  const tr = f.makeTransport();

  // Live 1: confirmed segment 1 and playlist 1, then pending media + an unresolved feed intent.
  await f.accept(tr, "init.m4s", "init");
  await f.accept(tr, "segment-1.m4s", "piece-1");
  await f.accept(tr, "live.m3u8", manifest(1));
  await tr.drain(f.broadcast);
  assert.equal(f.bee.feedPayloads.length, 1);

  const now = Date.now();
  const hangDigests = new Set<string>();
  const seedHangEvents = [];
  for (let i = 2; i <= 5; i++) {
    const body = bytes(`hang-piece-${i}`);
    const digest = sha(body);
    hangDigests.add(digest);
    const seq = 2 + i;
    await f.media.put(
      `live/${f.broadcast.communityId}/broadcast/${f.broadcast.id}/swarm-version/${String(seq).padStart(8, "0")}/segment-${i}.m4s`,
      body,
      { customMetadata: { ingestsha256: digest, orderedsegment: "1", segmenttiming: `2,${timeAt(i)}` } },
    );
    seedHangEvents.push(
      f.db.prepare(
        `INSERT INTO live_swarm_publication_events
         (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,attempts,ingest_sha256,capture_completed_at_ms)
         VALUES(?,?,?,?,?,'pending',?,?,0,?,?)`,
      ).bind(f.broadcast.communityId, f.broadcast.id, seq, `segment-${i}.m4s`, "media", body.byteLength, now, digest, now),
    );
  }
  const unresolvedSeq = 8;
  const plBody = bytes(manifest(2));
  const plDigest = sha(plBody);
  await f.media.put(
    `live/${f.broadcast.communityId}/broadcast/${f.broadcast.id}/swarm-version/${String(unresolvedSeq).padStart(8, "0")}/live.m3u8`,
    plBody,
    { customMetadata: { ingestsha256: plDigest } },
  );
  seedHangEvents.push(
    f.db.prepare(
      `INSERT INTO live_swarm_publication_events
       (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,attempts,ingest_sha256,capture_completed_at_ms,feed_index,payload_sha256,error)
       VALUES(?,?,?,?,?,'uploading',?,?,1,?,?,?,?,?)`,
    ).bind(
      f.broadcast.communityId, f.broadcast.id, unresolvedSeq, "live.m3u8", "playlist",
      plBody.byteLength, now, plDigest, now, slotHex(1), word("unresolved-intent"), "swarm_paid_soc_outstanding@1",
    ),
  );
  await f.db.batch(seedHangEvents);
  await f.db
    .prepare("UPDATE live_swarm_publications SET next_sequence=?, lease_owner=NULL, lease_expires_at_ms=0 WHERE community_id=? AND broadcast_id=?")
    .bind(unresolvedSeq + 1, f.broadcast.communityId, f.broadcast.id)
    .run();
  await f.db
    .prepare(
      `UPDATE live_broadcasts
       SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?), updated_at_ms=?
       WHERE community_id=? AND broadcast_id=?`,
    )
    .bind(now - 120_000, now - 10_000, f.broadcast.communityId, f.broadcast.id)
    .run();

  // Live 2: a healthy broadcast in another community waiting behind Live 1 in the same recover() pass.
  const communityId2 = "0x" + word("community-2-" + crypto.randomUUID());
  const id2 = crypto.randomUUID();
  const setup2 = crypto.randomUUID();
  const postId2 = "0x" + word("post-2-" + crypto.randomUUID());
  const capture2 = crypto.randomUUID();
  const claim2 = { order: hashJson("order2"), tx: hashJson("tx2"), batch: hashJson(BATCH), binding: hashJson("binding2") };
  const broadcast2: LiveBroadcastView & { hostCapture: { id: string; lastAtMs: number }; paidAdmission: unknown } = {
    ...f.broadcast,
    communityId: communityId2,
    id: id2,
    setupId: setup2,
    postId: postId2,
    slug: "storage-outage-2",
    postPath: "/posts/storage-outage-2/",
    hostCapture: { id: capture2, lastAtMs: now },
    paidAdmission: {
      ...claim2,
      writer: paidWriterRecord(
        { communityId: communityId2, setupId: setup2, accountId: f.broadcast.accountId, hostWallet: HOST },
        OWNER, BATCH, claim2,
      ),
    },
  };
  await f.db
    .prepare(
      `INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,admitted_at_ms,created_at_ms,updated_at_ms)
       VALUES(?,?,?,?,?,?,'live',?,?,?,?)`,
    )
    .bind(communityId2, id2, setup2, f.broadcast.accountId, postId2, broadcast2.slug, JSON.stringify(broadcast2), now, now, now)
    .run();
  await tr.accept({
    broadcast: broadcast2, path: "init.m4s", bytes: bytes("init-2"), captureId: capture2,
    orderedCapture: true, contentType: "video/mp4", captureCompletedAtMs: now,
  });
  await tr.accept({
    broadcast: broadcast2, path: "segment-1.m4s", bytes: bytes("live2-piece-1"), captureId: capture2,
    orderedCapture: true, contentType: "video/mp4", captureCompletedAtMs: now, segmentTiming: `2,${timeAt(1)}`,
  });
  await tr.accept({
    broadcast: broadcast2, path: "live.m3u8", bytes: bytes(manifest(1)), captureId: capture2,
    orderedCapture: true, contentType: "application/vnd.apple.mpegurl", captureCompletedAtMs: now,
  });
  await tr.drain(broadcast2);
  await f.db
    .prepare(
      `UPDATE live_broadcasts
       SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?), updated_at_ms=?
       WHERE community_id=? AND broadcast_id=?`,
    )
    .bind(now - 120_000, now, communityId2, id2)
    .run();

  // Hang only Live 1's pending media uploads until the request signal aborts.
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin === NODE && req.method === "POST" && url.pathname === "/bzz") {
      const body = new Uint8Array(await req.clone().arrayBuffer());
      if (hangDigests.has(sha(body))) {
        await new Promise<never>((_, reject) => {
          if (req.signal.aborted) { reject(req.signal.reason); return; }
          req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true });
        });
      }
    }
    return origFetch(req);
  };
  t.after(() => { globalThis.fetch = origFetch; });

  const startedAt = Date.now();
  await tr.recover!();
  const elapsedMs = Date.now() - startedAt;

  // Live 1 gets two bounded DISPATCH_MS slices (storeLastMedia + finishExpired), never an unbounded pump.
  assert.ok(elapsedMs < 65_000, `recover() took ${elapsedMs} ms; finishExpired with triedMedia + unresolved intent must stay bounded by DISPATCH_MS`);

  // Live 2 must have received its turn and closed its replay in the same recover() call.
  const live2Row = await f.db
    .prepare("SELECT admission_state, broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?")
    .bind(communityId2, id2)
    .first<{ admission_state: string; broadcast_json: string }>();
  assert.equal(live2Row?.admission_state, "ended");
  assert.equal((JSON.parse(live2Row!.broadcast_json) as { replayPending?: boolean }).replayPending, undefined,
    "Live 2 must finish closing its replay after Live 1's bounded turn");
  const live2Replay = await tr.readPlaylist(broadcast2);
  assert.ok(live2Replay && new TextDecoder().decode(live2Replay).includes("#EXT-X-ENDLIST"));
});

test("slow R2 reads past the slice cutoff do not consume media upload attempts", async (t) => {
  const f = await setupBroadcast(t);
  const tr0 = f.makeTransport();
  await f.accept(tr0, "init.m4s", "init");
  await f.accept(tr0, "segment-1.m4s", "piece-1");
  await f.accept(tr0, "live.m3u8", manifest(1));
  await tr0.drain(f.broadcast);
  assert.equal(f.bee.feedPayloads.length, 1);

  f.bee.setOffline(true);
  await f.accept(tr0, "segment-2.m4s", "piece-2");
  await f.accept(tr0, "live.m3u8", manifest(2));
  await tr0.drain(f.broadcast);
  await f.db
    .prepare(
      `UPDATE live_broadcasts
       SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?)
       WHERE community_id=? AND broadcast_id=?`,
    )
    .bind(Date.now() - 120_000, f.broadcast.communityId, f.broadcast.id)
    .run();
  await tr0.recover!();
  tr0.close();

  // Seed segment-2 at 479 attempts (1 attempt left before MEDIA_ATTEMPT_LIMIT = 480).
  await f.db
    .prepare(
      `UPDATE live_swarm_publication_events SET status='failed', attempts=479, error='retry [retry_after=1]'
       WHERE community_id=? AND broadcast_id=? AND path='segment-2.m4s'`,
    )
    .bind(f.broadcast.communityId, f.broadcast.id)
    .run();
  f.bee.setOffline(false);

  let slowGet = true;
  const slowMedia = new Proxy(f.media, {
    get(target, prop, receiver) {
      if (prop === "get") {
        return async (key: string) => {
          if (slowGet && key.endsWith("/segment-2.m4s")) {
            // Delay past INTAKE_MS (6 s) so requestIO cancels before uploadFile starts.
            await new Promise((r) => setTimeout(r, 7_000));
          }
          return target.get(key);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const tr = f.makeTransport({ media: slowMedia });
  await tr.recover!();

  const afterSlow = await f.db
    .prepare("SELECT status, attempts FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? AND path='segment-2.m4s'")
    .bind(f.broadcast.communityId, f.broadcast.id)
    .first<{ status: string; attempts: number }>();
  assert.equal(afterSlow?.attempts, 479, "slow R2 read cut off before uploadFile must not increment attempts");
  assert.equal(f.bee.feedPayloads.length, 1, "must not close at the gap while segment-2 still has its final attempt");

  // Once R2 reads are fast again, segment-2 succeeds on attempt 480 and closes the complete 2-segment replay.
  slowGet = false;
  await tr.recover!();
  const afterFast = await f.db
    .prepare("SELECT status, attempts FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? AND path='segment-2.m4s'")
    .bind(f.broadcast.communityId, f.broadcast.id)
    .first<{ status: string; attempts: number }>();
  assert.deepEqual(afterFast, { status: "confirmed", attempts: 480 });
  const replay = f.bee.resolvePlaylist(f.bee.feedPayloads.at(-1)!);
  assert.ok(replay.includes("#EXT-X-ENDLIST"));
  assert.equal([...replay.matchAll(/#EXTINF:/g)].length, 2);
});

test("ordinary paid recovery never closes at the gap while attempt 480 is uploading under an active lease", async (t) => {
  const f = await setupBroadcast(t);
  const tr = f.makeTransport();
  await f.accept(tr, "init.m4s", "init");
  await f.accept(tr, "segment-1.m4s", "piece-1");
  await f.accept(tr, "live.m3u8", manifest(1));
  await tr.drain(f.broadcast);
  assert.equal(f.bee.feedPayloads.length, 1);

  f.bee.setOffline(true);
  await f.accept(tr, "segment-2.m4s", "piece-2");
  await f.accept(tr, "live.m3u8", manifest(2));
  await tr.drain(f.broadcast);
  await f.db
    .prepare(
      `UPDATE live_broadcasts
       SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?)
       WHERE community_id=? AND broadcast_id=?`,
    )
    .bind(Date.now() - 120_000, f.broadcast.communityId, f.broadcast.id)
    .run();
  await tr.recover!();
  f.bee.setOffline(false);

  // Another worker currently holds the lease and is running attempt 480.
  await f.db
    .prepare(
      `UPDATE live_swarm_publication_events SET status='uploading', attempts=480, reference=NULL, error=NULL
       WHERE community_id=? AND broadcast_id=? AND path='segment-2.m4s'`,
    )
    .bind(f.broadcast.communityId, f.broadcast.id)
    .run();
  await f.db
    .prepare("UPDATE live_swarm_publications SET lease_owner='other-worker', lease_expires_at_ms=? WHERE community_id=? AND broadcast_id=?")
    .bind(Date.now() + 60_000, f.broadcast.communityId, f.broadcast.id)
    .run();

  await tr.recover!();
  const duringLease = await f.db
    .prepare("SELECT status, attempts FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? AND path='segment-2.m4s'")
    .bind(f.broadcast.communityId, f.broadcast.id)
    .first<{ status: string; attempts: number }>();
  assert.deepEqual(duringLease, { status: "uploading", attempts: 480 }, "active lease must never be settled to failed");
  assert.equal(f.bee.feedPayloads.length, 1, "competing recovery must not close at the gap while attempt 480 is running");

  // Once the other worker's lease expires without confirming, recovery settles it to failed and closes at the gap.
  await f.db
    .prepare("UPDATE live_swarm_publications SET lease_owner=NULL, lease_expires_at_ms=0 WHERE community_id=? AND broadcast_id=?")
    .bind(f.broadcast.communityId, f.broadcast.id)
    .run();
  await tr.recover!();
  const afterLease = await f.db
    .prepare("SELECT status, attempts FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? AND path='segment-2.m4s'")
    .bind(f.broadcast.communityId, f.broadcast.id)
    .first<{ status: string; attempts: number }>();
  assert.deepEqual(afterLease, { status: "failed", attempts: 480 });
  assert.equal(f.bee.feedPayloads.length, 2);
  const replay = f.bee.resolvePlaylist(f.bee.feedPayloads.at(-1)!);
  assert.ok(replay.includes("#EXT-X-ENDLIST"));
  assert.equal([...replay.matchAll(/#EXTINF:/g)].length, 1);
});

test("End renews a media segment left uploading at 480 attempts once storage returns", async (t) => {
  const f = await setupBroadcast(t);
  const tr = f.makeTransport();
  await f.accept(tr, "init.m4s", "init");
  await f.accept(tr, "segment-1.m4s", "piece-1");
  await f.accept(tr, "live.m3u8", manifest(1));
  await tr.drain(f.broadcast);

  f.bee.setOffline(true);
  await f.accept(tr, "segment-2.m4s", "piece-2");
  await f.accept(tr, "live.m3u8", manifest(2, true));
  await tr.drain(f.broadcast);

  // Simulate 480 prior hangs leaving segment-2 uploading with an expired lease, then storage recovers.
  await f.db
    .prepare(
      `UPDATE live_swarm_publication_events SET status='uploading', attempts=480, reference=NULL, error=NULL
       WHERE community_id=? AND broadcast_id=? AND path='segment-2.m4s'`,
    )
    .bind(f.broadcast.communityId, f.broadcast.id)
    .run();
  await f.db
    .prepare("UPDATE live_swarm_publications SET lease_owner=NULL, lease_expires_at_ms=0 WHERE community_id=? AND broadcast_id=?")
    .bind(f.broadcast.communityId, f.broadcast.id)
    .run();
  f.bee.setOffline(false);

  await tr.finalize(f.broadcast, f.captureId);
  const status = await tr.status(f.broadcast);
  assert.ok(status.finalSequence !== undefined, "End must seal the replay after renewing the 480-attempt segment");
  const replayBytes = await tr.readPlaylist(f.broadcast);
  assert.ok(replayBytes);
  const replayText = new TextDecoder().decode(replayBytes);
  assert.ok(replayText.includes("#EXT-X-ENDLIST"));
  assert.equal([...replayText.matchAll(/#EXTINF:/g)].length, 2, "every accepted piece must be in the replay");
});

test("ordinary paid recovery completes an unresolved feed resend under 2 s absence checks (7.5 s total) in one turn", async (t) => {
  const f = await setupBroadcast(t);
  const tr = f.makeTransport();
  await f.accept(tr, "init.m4s", "init");
  await f.accept(tr, "segment-1.m4s", "piece-1");
  await f.accept(tr, "live.m3u8", manifest(1));
  await f.accept(tr, "segment-2.m4s", "piece-2");
  await tr.drain(f.broadcast);
  assert.equal(f.bee.feedPayloads.length, 1);

  // Compute the exact rewritten payload for manifest(2) and journal an unresolved feed upload at slot 1 past SOC_QUIET_MS.
  const refs = new Map(
    (await f.db
      .prepare("SELECT path, reference FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? AND kind='media'")
      .bind(f.broadcast.communityId, f.broadcast.id)
      .all<{ path: string; reference: string }>()).results.map((r) => [r.path, r.reference]),
  );
  const rawPl2 = manifest(2);
  const rewrittenPl2 = rawPl2
    .replace('URI="init.m4s"', `URI="${GATEWAY}/bzz/${refs.get("init.m4s")}/"`)
    .replace("segment-1.m4s", `${GATEWAY}/bzz/${refs.get("segment-1.m4s")}/`)
    .replace("segment-2.m4s", `${GATEWAY}/bzz/${refs.get("segment-2.m4s")}/`);
  const pl2Bytes = bytes(rawPl2);
  const pl2Seq = 5;
  const now = Date.now();
  await f.media.put(
    `live/${f.broadcast.communityId}/broadcast/${f.broadcast.id}/swarm-version/${String(pl2Seq).padStart(8, "0")}/live.m3u8`,
    pl2Bytes,
    { customMetadata: { ingestsha256: sha(pl2Bytes) } },
  );
  await f.db
    .prepare(
      `INSERT INTO live_swarm_publication_events
       (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,attempts,ingest_sha256,capture_completed_at_ms,feed_index,payload_sha256,error)
       VALUES(?,?,?,?,?,'uploading',?,?,1,?,?,?,?,?)`,
    )
    .bind(
      f.broadcast.communityId, f.broadcast.id, pl2Seq, "live.m3u8", "playlist",
      pl2Bytes.byteLength, now, sha(pl2Bytes), now, slotHex(1), sha(bytes(rewrittenPl2)),
      `swarm_paid_soc_outstanding@${now - 35_000}`,
    )
    .run();
  await f.db
    .prepare("UPDATE live_swarm_publications SET next_sequence=?, lease_owner=NULL, lease_expires_at_ms=0 WHERE community_id=? AND broadcast_id=?")
    .bind(pl2Seq + 1, f.broadcast.communityId, f.broadcast.id)
    .run();
  await f.db
    .prepare(
      `UPDATE live_broadcasts
       SET admission_state='ended',
           broadcast_json=json_set(broadcast_json,'$.state','ended','$.endReason','grace_expired','$.endedAtMs',?,'$.replayPending',json('true'),'$.recovery',json(?))
       WHERE community_id=? AND broadcast_id=?`,
    )
    .bind(now, JSON.stringify({ source: 3, closing: pl2Seq + 1 }), f.broadcast.communityId, f.broadcast.id)
    .run();

  // Delay each exact-slot absence check by 2 s (3 checks + 0.5 s + 1.0 s = 7.5 s) and SOC upload by 2 s.
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin === NODE && (url.pathname.startsWith("/chunks/") || url.pathname.startsWith("/soc/"))) {
      await new Promise<void>((resolve, reject) => {
        if (req.signal.aborted) { reject(req.signal.reason); return; }
        const timer = setTimeout(resolve, 2_000);
        req.signal.addEventListener("abort", () => { clearTimeout(timer); reject(req.signal.reason); }, { once: true });
      });
    }
    return origFetch(req);
  };
  t.after(() => { globalThis.fetch = origFetch; });

  await tr.recover!();

  const pl2Row = await f.db
    .prepare("SELECT status, feed_index FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? AND sequence=?")
    .bind(f.broadcast.communityId, f.broadcast.id, pl2Seq)
    .first<{ status: string; feed_index: string | null }>();
  assert.deepEqual(pl2Row, { status: "confirmed", feed_index: slotHex(1) },
    "unresolved feed intent must complete resend within one ordinary recovery turn under 7.5 s absence checks");
  const finalRow = await f.db
    .prepare("SELECT broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?")
    .bind(f.broadcast.communityId, f.broadcast.id)
    .first<{ broadcast_json: string }>();
  assert.equal((JSON.parse(finalRow!.broadcast_json) as { replayPending?: boolean }).replayPending, undefined);
  const replay = f.bee.resolvePlaylist(f.bee.feedPayloads.at(-1)!);
  assert.ok(replay.includes("#EXT-X-ENDLIST"));
  assert.equal([...replay.matchAll(/#EXTINF:/g)].length, 2);
});
