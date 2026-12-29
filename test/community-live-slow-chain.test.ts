// A paid Live of 75 one-second pieces through the real installed routes, in real
// time: first every chain reply takes 3 s, then the chain fails for a minute, a
// third of it each with HTTP 503 and with the two errors that workerd throws for
// a connection that is refused, and for one that is dropped or has no address.
// Then it is silent for an hour by the clock of what the site keeps.
// Real: sign-in, the configuration on a local chain, the paid writer, D1 and R2.
// Simulated: the storage node, and the purchase, whose stored row is written here.
//
// Ways this can fail:
// - a piece, a playlist, a pulse or a viewer waits for the chain, so the Live
//   falls behind and the page gives pulses up after its 4 s;
// - a failure in words that no list knows counts as a refusal and ends it;
// - every request reads the chain, or each one tries again while it fails;
// - an hour without the chain ends the Live, or the chain is not asked again when
//   it is back, and the Live goes on with an old reading;
// - a host whose right was taken away goes on, also when the chain says so once
//   in the middle of an outage and is silent again;
// - a site nobody could check for longer than 75 minutes goes on;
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

const NODE = "https://writer.example.invalid", PIECES = 75, PULSE_LIMIT_MS = 4_000;
const slot = (n: number) => n.toString(16).padStart(16, "0");
const playlist = (pieces: number, end = false) =>
  '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MAP:URI="init.m4s"\n' +
  Array.from({ length: pieces }, (_, i) => `#EXTINF:1,\nsegment-${i + 1}.m4s\n`).join("") +
  (end ? "#EXT-X-ENDLIST\n" : "");

/** The few answers of a storage node that the writer and a viewer need. */
function storageNode() {
  const files = new Map<string, Buffer>(), chunks = new Map<string, Buffer>(),
    binary = { "content-type": "application/octet-stream" },
    missing = () => Response.json({ message: "not found", code: 404 }, { status: 404 });
  return async (request: Request) => {
    const url = new URL(request.url), [, kind, id = "", name = ""] = url.pathname.split("/");
    if (request.method === "POST") {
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

test("a running Live keeps up with a slow and with a failing chain", { timeout: 420_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, nativeOriginal: true }),
    { env, db } = f.application, { chain } = f,
    background = new Set<Promise<unknown>>(),
    originalFetch = globalThis.fetch, node = storageNode();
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
      const start = performance.now(), readsBefore = readings, response = await ask(),
        headersMs = Math.round(performance.now() - start), text = await response.text();
      return { kind, status: response.status, ms: Math.round(performance.now() - start), text,
        start, headersMs, readsBefore, readsAfter: readings };
    };

  chain.delayReplies(3_000);
  const first = await Promise.all([timed("init", () => put("init.m4s", "init")), timed("pulse", pulse)]);
  assert.deepEqual(first.map(({ status }) => status), [201, 200], "after a restart these may wait once");
  await settled();

  readings = 0;
  const answers: Promise<Awaited<ReturnType<typeof timed>> & { second: number }>[] = [],
    ask = (second: number, kind: string, request: () => Promise<Response>) =>
      answers.push(timed(kind, request).then((result) => ({ ...result, second }))),
    taken = new Set<number>(),
    began = performance.now();
  let through = 0, sentPlaylist = 0, waitingPlaylist = 0, playlistInFlight = false;
  // As live-capture.ts does it: at most one live.m3u8 is in flight, and a newer
  // contiguous prefix replaces a waiting playlist before it starts.
  const sendPlaylist = () => {
    if (playlistInFlight || waitingPlaylist <= sentPlaylist) return;
    const next = waitingPlaylist;
    sentPlaylist = next;
    waitingPlaylist = 0;
    playlistInFlight = true;
    ask(next, "playlist", async () => {
      try {
        return await put("live.m3u8", playlist(next));
      } finally {
        playlistInFlight = false;
        sendPlaylist();
      }
    });
  };
  for (let second = 1; second <= PIECES; second++) {
    await pause(Math.max(0, began + second * 1_000 - performance.now()));
    if (second === 11) chain.unavailable(true);
    if (second === 31) connection = "Network connection lost.";
    if (second === 51) connection = "internal error; reference = 0123456789abcdef";
    if (second === 71) {
      connection = "";
      chain.unavailable(false);
    }
    ask(second, "piece", async () => {
      const piece = await put(`segment-${second}.m4s`, `piece ${second}`);
      if (piece.status === 201) {
        taken.add(second);
        while (taken.has(through + 1)) through++;
        if (through > waitingPlaylist && through > sentPlaylist) {
          waitingPlaylist = through;
          sendPlaylist();
        }
      }
      return piece;
    });
    if (second % 3 === 0) ask(second, "pulse", pulse);
    if (second > 5 && second % 2 === 0) ask(second, "viewer", watch);
  }
  // Pieces and finishing playlists may add the next playlist while this waits.
  const results: Awaited<(typeof answers)[number]>[] = [];
  for (let index = 0; index < answers.length; index++) results.push(await answers[index]!);
  const during = readings,
    slowest = (kind: string) => Math.max(...results.filter((result) => result.kind === kind).map(({ ms }) => ms)),
    behind = results.filter(({ kind }) => kind === "viewer")
      .map(({ second, text }) => second - (text.match(/#EXTINF/g)?.length ?? 0)),
    summary = {
      requests: results.length, chainReadings: during, mostPiecesBehind: Math.max(...behind),
      slowestMs: Object.fromEntries(["piece", "playlist", "pulse", "viewer"].map((kind) => [kind, slowest(kind)])),
    };
  t.diagnostic(JSON.stringify(summary));
  // CI keeps the log but not the local request file. Show the worst playlist and
  // the worst piece, each beside overlapping requests, even on failure.
  for (const slow of ["playlist", "piece"]) {
    const peak = results.find(r => r.kind === slow && r.ms === summary.slowestMs[slow]);
    if (!peak) continue;
    const window = results.filter(r => r.start + r.ms >= peak.start - 1_000 && r.start <= peak.start + peak.ms + 1_000)
      .map(({ kind, second, start, headersMs, ms, readsBefore, readsAfter }) =>
        ({ kind, second, startMs: Math.round(start - began), headersMs, ms, readsBefore, readsAfter }));
    t.diagnostic(JSON.stringify({ [`${slow}Second`]: peak.second, window }));
  }
  await mkdir(".local", { recursive: true });
  await writeFile(".local/live-slow-chain.json", JSON.stringify({ summary,
    results: results.map(({ text: _text, ...result }) => result) }, null, 1));
  assert.deepEqual(results.filter(({ kind, status }) => status !== (kind === "piece" || kind === "playlist" ? 201 : 200))
    .map(({ kind, second, status, text }) => ({ kind, second, status, text: text.slice(0, 80) })), []);
  const playlists = results.filter(({ kind }) => kind === "playlist");
  assert.equal(results.filter(({ kind }) => kind === "piece").length, PIECES);
  assert.ok(playlists.length > 0 && playlists.length <= PIECES);
  assert.equal(playlists.at(-1)?.second, PIECES);
  // The page gives a pulse up after 4 s. One chain reply alone takes 3 s here.
  assert.ok(slowest("pulse") < Math.min(PULSE_LIMIT_MS, 2_000), "a pulse waited");
  assert.ok(slowest("piece") < 2_000, "a piece waited");
  assert.ok(slowest("playlist") < 2_000, "a playlist waited");
  assert.ok(Math.max(...behind) <= 8, "viewers fell behind");
  // One each 15 s, and while it fails one each 5 s with its own few attempts.
  assert.ok(during > 0 && during <= 60, `${during} readings for ${results.length} requests`);

  chain.delayReplies(0);
  await settled();
  const steps = 4;
  await t.test("an hour without the chain, then the same Live goes on", async () => {
    chain.unavailable(true);
    for (let step = 1; step <= steps; step++) {
      later += 15 * 60_000;
      const n = PIECES + step, asked = readings;
      assert.deepEqual([(await pulse()).status, (await put(`segment-${n}.m4s`, `piece ${n}`)).status,
        (await put("live.m3u8", playlist(n))).status], [200, 201, 201], `${step * 15} minutes`);
      await settled();
      // Viewers share one playlist read for up to two seconds of real time.
      await pause(2_100);
      const view = await watch(), text = await view.text();
      assert.deepEqual([view.status, text.match(/#EXTINF/g)?.length], [200, n], `${step * 15} minutes`);
      await settled();
      assert.ok(readings > asked, "the chain must be asked again all the time");
    }
    chain.unavailable(false);
    later += 6_000;
    assert.equal((await pulse()).status, 200);
    await settled();
    // Read anew: another whole outage fits in from here.
    chain.unavailable(true);
    later += 60 * 60_000;
    assert.equal((await pulse()).status, 200);
    await settled();
    chain.unavailable(false);
    later += 6_000;
    assert.equal((await pulse()).status, 200);
    await settled();
  });
  assert.equal((await put("live.m3u8", playlist(PIECES + steps, true))).status, 201);
  await settled();

  await t.test("nothing starts on the kept reading", async () => {
    chain.unavailable(true);
    assert.equal((await pulse()).status, 200);
    const start = await host.write("/api/live/setup", "POST",
      JSON.stringify({ requestId: "slow-chain-start-1", title: "Another" }), { "content-type": "application/json" });
    assert.ok(start.status >= 500, `${start.status} ${await start.text()}`);
  });

  await t.test("after 75 minutes without the chain it stops, and goes on with it", async () => {
    later += 75 * 60_000 + 1_000;
    assert.ok((await pulse()).status >= 500);
    assert.ok((await watch()).status >= 500);
    chain.unavailable(false);
    assert.equal((await pulse()).status, 200);
    await settled();
  });

  await t.test("a host whose community has another owner is stopped by the next reading, in an outage too", async () => {
    chain.unavailable(true);
    later += 30 * 60_000;
    assert.equal((await pulse()).status, 200, "nobody can know yet");
    await settled();
    chain.unavailable(false);
    await chain.transferController(web2Other);
    later += 6_000;
    assert.equal((await pulse()).status, 200, "kept, and read again behind it");
    await settled();
    assert.deepEqual(await answer(await pulse()), [403, "web2_publishing_attachment_changed"]);
    chain.unavailable(true);
    later += 6_000;
    assert.notEqual((await pulse()).status, 200, "a refusal must outlast the next silence");
    await settled();
    chain.unavailable(false);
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
