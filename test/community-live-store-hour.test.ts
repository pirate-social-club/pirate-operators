// A paid Live of 75 one-second pieces through the real installed routes, in real
// time: first every chain reply takes 3 s, then the chain fails for a minute, a
// third of it each with HTTP 503 and with the two errors that workerd throws for
// a connection that is refused, and for one that is dropped or has no address.
// Real: sign-in, the configuration on a local chain, the paid writer, D1 and R2.
// Simulated: the storage node, and the purchase, whose stored row is written here.
//
// Ways this can fail:
// - a piece, a playlist, a pulse or a viewer waits for the chain, so the Live
//   falls behind and the page gives pulses up after its 4 s;
// - a failure in words that no list knows counts as a refusal and ends it;
// - every request reads the chain, or each one tries again while it fails;
// - a host whose right was taken away, or a site nobody could check for longer
//   than five minutes, goes on;
// - what starts something is answered from the kept reading;
// - the host cannot end a Live because the chain does not answer.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { keccak256, type Hex } from "viem";
import { hashJson } from "../packages/community/common.ts";
import { paidWriterRecord } from "../services/community-live-writer.ts";
import { createPublicResults } from "../services/public-song-feed.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { web2Other } from "./fixtures/web2-first-song-chain.ts";

// Measurement only: the storage node takes 1 s for each piece, playlist file and feed slot,
// and 2570 pieces are in the journal before the measured ones begin.
const BEFORE = 2570, STORE_MS = 1_000;
const NODE = "https://writer.example.invalid", PIECES = 75, PULSE_LIMIT_MS = 4_000;
const slot = (n: number) => n.toString(16).padStart(16, "0");
const playlist = (pieces: number, end = false) =>
  '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MAP:URI="init.m4s"\n' +
  Array.from({ length: pieces }, (_, i) => `#EXTINF:1,\nsegment-${i + 1}.m4s\n`).join("") +
  (end ? "#EXT-X-ENDLIST\n" : "");

/** The few answers of a storage node that the writer and a viewer need. */
function storageNode(seen: { delay: number; now: number; most: number }) {
  const files = new Map<string, Buffer>(), chunks = new Map<string, Buffer>(),
    binary = { "content-type": "application/octet-stream" },
    missing = () => Response.json({ message: "not found", code: 404 }, { status: 404 });
  return async (request: Request) => {
    const url = new URL(request.url), [, kind, id = "", name = ""] = url.pathname.split("/");
    if (request.method === "POST") {
      seen.most = Math.max(seen.most, ++seen.now);
      if (seen.delay) await pause(seen.delay);
      seen.now--;
      const body = Buffer.from(await request.arrayBuffer()), reference = createHash("sha256").update(body).digest("hex");
      if (kind === "bzz") files.set(reference, body);
      else chunks.set(keccak256(`0x${name}${id}`).slice(2), Buffer.concat([Buffer.from(name, "hex"),
        Buffer.from((url.searchParams.get("sig") ?? "").replace(/^0x/, ""), "hex"), body]));
      return Response.json({ reference }, { status: 201 });
    }
    if (kind === "feeds") {
      let next = 0, latest: Buffer | undefined;
      for (;; next++) {
        const at = keccak256(`0x${name}${slot(next)}` as Hex).slice(2),
          chunk = chunks.get(keccak256(`0x${at}${id}`).slice(2));
        if (!chunk) break;
        latest = chunk;
      }
      // Before its payload a slot has an id, a signature and a length.
      return latest ? new Response(new Uint8Array(latest.subarray(105)), { headers: { ...binary,
        "swarm-feed-index": slot(next - 1), "swarm-feed-index-next": slot(next) } }) : missing();
    }
    const found = (kind === "bzz" ? files : chunks).get(id);
    return found ? new Response(new Uint8Array(found), { headers: binary }) : missing();
  };
}

test("a running Live keeps up with a slow and with a failing chain", { timeout: 1_500_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, nativeOriginal: true }),
    { env, db } = f.application, { chain } = f,
    background = new Set<Promise<unknown>>(),
    originalFetch = globalThis.fetch, stored = { delay: 0, now: 0, most: 0 }, node = storageNode(stored);
  let readings = 0, later = 0, connection = "";
  t.after(async () => {
    await Promise.allSettled([...background]);
    globalThis.fetch = originalFetch;
    await f.close();
  });
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(NODE)) return node(new Request(input, init));
    // Every reading of the configuration begins with the safe block.
    if (typeof init?.body === "string" && init.body.includes('"safe"')) readings++;
    if (connection && typeof init?.body === "string" && init.body.includes('"jsonrpc"')) throw new Error(connection);
    return originalFetch(input, init);
  };
  t.mock.method(console, "warn", () => {});
  const orders = await readFile(
    new URL("../apps/community-wizard/infra/migrations/0031_live_paid_orders.sql", import.meta.url), "utf8");
  for (const part of orders.replace(/--.*$/gm, "").split(";")) if (part.trim()) await db.prepare(part).run();

  const host = await f.login(), hostWallet = host.session.mossAddress.toLowerCase(), paidOwner = "0x" + "34".repeat(20);
  Object.assign(env, {
    LIVE_HOST_WALLET: hostWallet, LIVE_PAID_OWNER: paidOwner,
    LIVE_SWARM_NODE_URL: NODE, LIVE_SWARM_GATEWAY_URL: "https://gateway.example.invalid",
    LIVE_SWARM_FEED_PRIVATE_KEY: "56".repeat(32),
    LIVE_PAID_RPC_A: "https://left.example.invalid", LIVE_PAID_RPC_B: "https://right.example.invalid",
  });
  const { communityId } = f.application.configuration(),
    account = (await db.prepare("SELECT account_id FROM credential_bindings WHERE lower(subject)=?")
      .bind(hostWallet).first<{ account_id: string }>())!.account_id,
    id = crypto.randomUUID(), setupId = crypto.randomUUID(), capture = crypto.randomUUID(),
    postId = "0x" + "5".repeat(64), batch = "0x" + "78".repeat(32), at = Date.now(),
    claim = { order: hashJson("order"), tx: hashJson("tx"), batch: hashJson(batch), binding: hashJson("binding") },
    broadcast = {
      schema: "pirate.community-live-broadcast/1", id, setupId, communityId, accountId: account, postId,
      slug: "slow-chain", postPath: "/posts/slow-chain/", title: "Slow chain", state: "live", startedAtMs: at,
      replayUntilMs: at + 72 * 3_600_000, playlistPath: "live.m3u8", mediaTransport: "swarm",
      createdAtMs: at, updatedAtMs: at, hostCapture: { id: capture, lastAtMs: at },
      paidAdmission: { ...claim, writer: paidWriterRecord(
        { communityId, setupId, accountId: account, hostWallet }, paidOwner, batch, claim) },
    };
  await db.prepare(
    `INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,created_at_ms,updated_at_ms)
     VALUES(?,?,?,?,?,?,'live',?,?,?)`,
  ).bind(communityId, id, setupId, account, postId, broadcast.slug, JSON.stringify(broadcast), at, at).run();

  // A new process: nothing is kept yet.
  env.PUBLIC_RESULTS = createPublicResults(() => Date.now() + later);
  // Watch the store from outside: what is kept for the running Live, and what ends it.
  type Kept = { value: unknown; verifiedAt: number };
  const watched = env.PUBLIC_RESULTS as unknown as {
      entries: Map<string, Kept>; keep(key: string, entry: Kept): void; refuse(key: string, since: number): void;
      drop(key: string): void; check(key: string, ...rest: unknown[]): Promise<unknown> },
    liveKey = `runninglive:${communityId}`, story: string[] = [], failures = new Map<string, number>(), launched = Date.now(),
    stamp = () => `${Math.round((Date.now() - launched) / 1000)}s`,
    newest = async () => {
      const block = (await chain.rpc("eth_getBlockByNumber", ["latest", false])) as { timestamp: string };
      return Math.round(Date.now() / 1000 - Number(block.timestamp));
    };
  let lastGood = 0, mostEntries = 0, reportedLoss = false;
  const { keep, refuse, drop, check } = watched;
  watched.keep = function (key, entry) {
    const before = this.entries.has(liveKey);
    keep.call(this, key, entry);
    mostEntries = Math.max(mostEntries, this.entries.size);
    if (key === liveKey && this.entries.get(key) === entry) lastGood = entry.verifiedAt;
    else if (before && !this.entries.has(liveKey)) story.push(`${stamp()} evicted by ${key.split(":")[0]} at ${this.entries.size} entries`);
  };
  watched.refuse = function (key, since) {
    const before = this.entries.has(liveKey);
    refuse.call(this, key, since);
    if (key === liveKey && before && !this.entries.has(liveKey)) story.push(`${stamp()} refused`);
  };
  watched.drop = function (key) { if (key === liveKey) story.push(`${stamp()} dropped`); drop.call(this, key); };
  watched.check = async function (key, ...rest) {
    try { return await check.call(this, key, ...rest); }
    catch (error) {
      const cause = (error as { cause?: { code?: string; message?: string } }).cause,
        why = cause?.code ?? cause?.message?.split("\n")[0] ?? String(error);
      if (key === liveKey && !failures.has(why)) story.push(`${stamp()} first renewal that failed with ${why}`);
      if (key === liveKey) failures.set(why, (failures.get(why) ?? 0) + 1);
      throw error;
    }
  };
  const explain = async (status: number) => {
    if (status !== 503 || reportedLoss) return;
    reportedLoss = true;
    const held = watched.entries.get(liveKey);
    story.push(`${stamp()} first 503: entry ${held ? `still there, ${Math.round((Date.now() - held.verifiedAt) / 1000)}s old` : "gone"}, ` +
      `last good renewal ${Math.round((Date.now() - lastGood) / 1000)}s ago, newest block ${await newest()}s old, ${watched.entries.size} entries`);
  };
  env.LIVE_WAIT_UNTIL = (work) => {
    background.add(work);
    void work.catch(() => {}).finally(() => background.delete(work));
  };
  const path = `/api/live/broadcast/${id}`, json = { "content-type": "application/json", "x-live-capture": capture },
    put = (name: string, text: string) => host.write(`${path}/file/${name}`, "PUT", text, {
      "content-length": String(text.length), "x-live-capture": capture, "x-live-upload-order": "contiguous",
      "x-live-capture-completed-at-ms": String(Date.now()),
    }),
    pulse = () => host.write(`${path}/heartbeat`, "POST", '{"failed":false}', json),
    watch = () => f.application.fetch(`/api/public/live/${postId}/live.m3u8`),
    settled = async () => { while (background.size) await Promise.allSettled([...background]); },
    answer = async (response: Response) =>
      [response.status, ((await response.json()) as { error?: string }).error] as const,
    timed = async (kind: string, ask: () => Promise<Response>) => {
      const start = performance.now(), response = await ask(), text = await response.text();
      await explain(response.status);
      return { kind, status: response.status, ms: Math.round(performance.now() - start), text };
    };

  chain.delayReplies(3_000);
  const first = await Promise.all([timed("init", () => put("init.m4s", "init")), timed("pulse", pulse)]);
  assert.deepEqual(first.map(({ status }) => status), [201, 200], "after a restart these may wait once");
  await settled();

  const filled: number[] = [];
  // A real chain goes on making blocks. This one would be older than its limit by the end.
  await chain.rpc("evm_setIntervalMining", [1]);
  if (BEFORE) {
    chain.delayReplies(0);
    let beat = Date.now(), since = beat;
    for (let n = 1; n <= BEFORE; n++) {
      const piece = await put(`segment-${n}.m4s`, `piece ${n}`);
      assert.equal(piece.status, 201, `${n} ${await piece.clone().text()}`);
      if (n % 100 === 0) assert.equal((await put("live.m3u8", playlist(n))).status, 201);
      if (Date.now() - beat > 3_000) { beat = Date.now(); assert.equal((await pulse()).status, 200); }
      if (n % 500 === 0) { filled.push(Date.now() - since); since = Date.now(); }
    }
    assert.equal((await put("live.m3u8", playlist(BEFORE))).status, 201);
    await settled();
    chain.delayReplies(3_000);
  }
  stored.delay = STORE_MS;
  stored.most = 0;
  readings = 0;
  const answers: Promise<{ kind: string; status: number; ms: number; text: string; second: number }>[] = [],
    ask = (second: number, kind: string, request: () => Promise<Response>) =>
      answers.push(timed(kind, request).then((result) => ({ ...result, second }))),
    began = performance.now();
  for (let second = 1; second <= PIECES; second++) {
    await pause(Math.max(0, began + second * 1_000 - performance.now()));
    if (second === 11) chain.unavailable(true);
    if (second === 31) connection = "Network connection lost.";
    if (second === 51) connection = "internal error; reference = 0123456789abcdef";
    if (second === 71) {
      connection = "";
      chain.unavailable(false);
    }
    // As the page does it: a playlist goes once its piece has been taken.
    ask(second, "piece", async () => {
      const piece = await put(`segment-${BEFORE + second}.m4s`, `piece ${BEFORE + second}`);
      if (piece.status === 201) ask(second, "playlist", () => put("live.m3u8", playlist(BEFORE + second)));
      return piece;
    });
    if (second % 3 === 0) ask(second, "pulse", pulse);
    if (second > 5 && second % 2 === 0) ask(second, "viewer", watch);
  }
  // A piece adds its playlist to the list while this waits.
  const results: Awaited<(typeof answers)[number]>[] = [];
  for (let index = 0; index < answers.length; index++) results.push(await answers[index]!);
  const during = readings,
    slowest = (kind: string) => Math.max(...results.filter((result) => result.kind === kind).map(({ ms }) => ms)),
    behind = results.filter(({ kind }) => kind === "viewer")
      .map(({ second, text }) => BEFORE + second - (text.match(/#EXTINF/g)?.length ?? 0)),
    journal = (await db.prepare(
      `SELECT kind,status,received_at_ms AS received,confirmed_at_ms AS confirmed FROM live_swarm_publication_events
       WHERE broadcast_id=? AND sequence>? ORDER BY sequence`,
    ).bind(id, (await db.prepare("SELECT sequence FROM live_swarm_publication_events WHERE broadcast_id=? AND path=?")
      .bind(id, `segment-${BEFORE + 1}.m4s`).first<{ sequence: number }>())!.sequence - 1)
      .all<{ kind: string; status: string; received: number; confirmed: number | null }>()).results,
    middle = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0,
    thirds = (values: number[]) => [0, 1, 2].map((n) => middle(values.slice(n * values.length / 3, (n + 1) * values.length / 3))),
    taken = (kind: string) => journal.filter((row) => row.kind === kind && row.status === "confirmed")
      .map((row) => row.confirmed! - row.received),
    summary = {
      before: BEFORE, storeMs: STORE_MS, mostStoredAtOnce: stored.most, fillMsPer500: filled,
      pieceAcceptedToStoredMs: thirds(taken("media")), playlistAcceptedToFeedMs: thirds(taken("playlist")),
      feedUpdates: taken("playlist").length,
      unfinishedAtEnd: journal.filter((row) => row.kind === "media" && row.status !== "confirmed").length,
      answerMs: Object.fromEntries(["piece", "playlist", "pulse", "viewer"].map((kind) =>
        [kind, thirds(results.filter((result) => result.kind === kind).map(({ ms }) => ms))])),
      behindByThird: thirds(behind),
      requests: results.length, chainReadings: during, mostPiecesBehind: Math.max(...behind),
      slowestMs: Object.fromEntries(["piece", "playlist", "pulse", "viewer"].map((kind) => [kind, slowest(kind)])),
    };
  t.diagnostic(JSON.stringify(summary));
  t.diagnostic(JSON.stringify({ story, failures: [...failures], mostEntries, lastGoodSecondsAgo: Math.round((Date.now() - lastGood) / 1000) }));
  await mkdir(".local", { recursive: true });
  await writeFile(".local/live-slow-chain.json", JSON.stringify({ summary,
    results: results.map(({ text: _text, ...result }) => result) }, null, 1));
  assert.deepEqual(results.filter(({ kind, status }) => status !== (kind === "piece" || kind === "playlist" ? 201 : 200))
    .map(({ kind, second, status, text }) => ({ kind, second, status, text: text.slice(0, 80) })), []);
  assert.equal(results.filter(({ kind }) => kind === "playlist").length, PIECES);
  // The page gives a pulse up after 4 s. One chain reply alone takes 3 s here.
  assert.ok(slowest("pulse") < Math.min(PULSE_LIMIT_MS, 2_000), "a pulse waited");
  assert.ok(slowest("piece") < 2_000, "a piece waited");
  assert.ok(slowest("playlist") < 2_000, "a playlist waited");
  assert.ok(Math.max(...behind) <= 8, "viewers fell behind");
  // One each 15 s, and while it fails one each 5 s with its own few attempts.
  assert.ok(during > 0 && during <= 60, `${during} readings for ${results.length} requests`);

  chain.delayReplies(0);
  await chain.rpc("evm_setIntervalMining", [0]);
  await settled();
  assert.equal((await put("live.m3u8", playlist(BEFORE + PIECES, true))).status, 201);
  await settled();

  await t.test("nothing starts on the kept reading", async () => {
    chain.unavailable(true);
    assert.equal((await pulse()).status, 200);
    const start = await host.write("/api/live/setup", "POST",
      JSON.stringify({ requestId: "slow-chain-start-1", title: "Another" }), { "content-type": "application/json" });
    assert.ok(start.status >= 500, `${start.status} ${await start.text()}`);
  });

  await t.test("after five minutes without the chain it stops, and goes on with it", async () => {
    later += 5 * 60_000 + 1_000;
    assert.ok((await pulse()).status >= 500);
    assert.ok((await watch()).status >= 500);
    chain.unavailable(false);
    assert.equal((await pulse()).status, 200);
    await settled();
  });

  await t.test("a host whose community has another owner is stopped by the next reading", async () => {
    await chain.transferController(web2Other);
    assert.equal((await pulse()).status, 200, "kept, and read again behind it");
    later += 16_000;
    await pulse();
    await settled();
    assert.deepEqual(await answer(await pulse()), [403, "web2_publishing_attachment_changed"]);
  });

  await t.test("the host ends it while the chain does not answer", async () => {
    chain.unavailable(true);
    later += 10 * 60_000;
    const end = await host.write(`${path}/end`, "POST", "{}", json);
    assert.equal(end.status, 200, await end.clone().text());
    assert.equal(((await end.json()) as { broadcast: { state: string } }).broadcast.state, "ended");
    chain.unavailable(false);
  });
});
