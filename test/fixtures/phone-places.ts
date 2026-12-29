import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { actionTimes, phoneActions } from "../../deploy/linux/phone-actions.ts";
import { applicationPools } from "../../deploy/linux/phone-entrance.ts";
import type { PublicIngress } from "../../deploy/linux/public-ingress.ts";
import { actionPrefix, partBytes, partHeader } from "../../packages/community/member-actions.ts";
import type { ingressFixture } from "./linux-web2-installation.ts";

// One second here is a minute for the phone. The byte limits are the real ones.
const scale = 60;
const page = "https://page.example";
const uuid = (n: number) => n.toString(16).padStart(8, "0") + "-1111-4111-8111-111111111111";
const host = 1, live = uuid(999), mib = 1024 * 1024;

export async function phonePlaces(f: Awaited<ReturnType<typeof ingressFixture>>, p: PublicIngress, communityId: string) {
  const stored = new Map<string, number>(), early = new Set<string>(), late = new Set<string>();
  const aborted = new Set<string>();
  const barriers = new Map<string, { promise: Promise<void>; release: () => void }>();
  const waitOn = new Map<string, string>();
  let puts = 0;
  f.setApplicationHandler(async (req, res) => {
    const member = Number.parseInt(req.headers.authorization!.slice(7), 16);
    res.setHeader("Access-Control-Allow-Origin", page);
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET" && req.url === actionPrefix + "profile/owner")
      return void res.end(JSON.stringify({ communityId, accountId: uuid(member) }));
    if (req.method === "GET" && req.url === actionPrefix + "live/broadcast/" + live + "/owner")
      return void res.end(JSON.stringify({ communityId, accountId: uuid(member), running: member === host }));
    if (req.url === actionPrefix + "live/active")
      return void res.writeHead(member === host ? 200 : 403).end('{"active":null}');
    puts++;
    res.once("close", () => { if (!res.writableEnded) aborted.add(req.url!); });
    if (early.has(req.url!)) {
      await once(req, "data");
      await delay(200);
      return void res.writeHead(422).end('{"error":"refused"}');
    }
    let size = 0;
    try { for await (const chunk of req) size += chunk.length; } catch { return; }
    stored.set(req.url!, size);
    barriers.get(req.url!)?.release();
    const pendingBarrier = waitOn.get(req.url!);
    if (pendingBarrier) await barriers.get(pendingBarrier)?.promise;
    if (late.has(req.url!)) await delay(500);
    if (!res.destroyed) res.end("{}");
  });
  const pools = await applicationPools(p, () => {});
  const entrance = phoneActions(p, pools, communityId, {
    idleMs: actionTimes.idleMs / scale, totalMs: actionTimes.totalMs / scale, idleBytes: actionTimes.idleBytes,
    liveMs: actionTimes.liveMs / 10, controlMs: 1000,
  });
  const server = createServer((req, res) => {
    void entrance.serve(req, res, true).catch(() => res.destroy());
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const { port } = address;
  let serial = 1000;
  function open(member: number, path: string, fields: Record<string, string>, part: [string, number, number], length: number) {
    const start = performance.now();
    const client = request({ host: "127.0.0.1", port, method: "PUT", path: actionPrefix + path, agent: false, headers: {
      Origin: page, Authorization: "Bearer " + member.toString(16).padStart(64, "0"), ...fields,
      [partHeader]: part.join(" "), "Content-Length": length } });
    const result = new Promise<{ status: number; after: number }>(resolve => {
      const done = (status: number) => resolve({ status, after: performance.now() - start });
      client.on("error", () => done(0));
      client.on("response", res => {
        res.resume();
        res.on("end", () => done(res.statusCode!));
      });
    });
    client.flushHeaders();
    // A sender that is cut off closes with an error. That is a result too.
    const closed = new Promise<void>(resolve => { client.once("close", () => resolve()); });
    return { client, result, closed };
  }
  const song = (member: number, length = 2) =>
    open(member, "uploads/" + uuid(serial++) + "/audio", { "Content-Type": "audio/mpeg" }, [uuid(serial++), 0, length], length);
  const piece = (member: number, length = 2) => open(member, "live/broadcast/" + live + "/file/segment-" + serial++ + ".m4s", {
    "Content-Type": "application/octet-stream", "X-Live-Capture": live, "X-Live-Upload-Order": "contiguous",
    "X-Live-Capture-Completed-At-Ms": "1798372800000", "X-Live-Segment-Timing": "2.0,2026-12-27T12:00:00.000Z",
  }, [uuid(serial++), 0, length], length);
  async function whole(sent: ReturnType<typeof song>) {
    sent.client.end("ab");
    return (await sent.result).status;
  }
  const drips: NodeJS.Timeout[] = [];
  // Every byte comes well inside the idle period, as from the audit's sender.
  function crawl(sent: ReturnType<typeof song>) {
    const drip = setInterval(() => { if (!sent.client.destroyed) sent.client.write("x"); }, 300);
    drips.push(drip);
    void sent.closed.then(() => clearInterval(drip));
    return sent;
  }
  const ended = (sent: ReturnType<typeof song>, ms: number) => Promise.race([
    Promise.all([sent.result, sent.closed]).then(([result]) => result), delay(ms).then(() => null)]);
  const failures: unknown[] = [];
  async function part(label: string, run: () => Promise<void>) {
    try { await run(); } catch (error) {
      console.error(label, error);
      failures.push(error);
    }
  }
  const result: Record<string, number> = {};
  try {
    // The host's own account holds two of the ordinary places as well.
    const crowd = [host, host, 2, 2, 3, 3].map(member => crawl(song(member, mib)));
    await delay(200);
    await part("Live host", async () => {
      assert.equal(await whole(song(4)), 429, "a seventh ordinary upload took a place of the Live");
      assert.equal(await whole(piece(4)), 429, "a member who is not the host took a place of the Live");
      const pieces = [piece(host), piece(host)];
      for (const { client } of pieces) client.write("a");
      await delay(100);
      for (const { client } of pieces) client.end("b");
      for (const { result } of pieces) assert.equal((await result).status, 200, "the Live found no place");
    });
    await part("crawling uploads", async () => {
      const ends = await Promise.all(crowd.map(sent => ended(sent, 4000)));
      assert(ends.every(end => end?.status === 409), "a crawling upload kept its place: " + JSON.stringify(ends));
      result.crawlSeconds = Math.round(Math.max(...ends.map(end => end!.after)) * scale / 1000);
      assert.equal(await whole(song(4)), 200, "the ended uploads kept their places");
    });
    // Uploads that kept their places lose them after an idle period. Each part
    // below then shows its own fault, not that of the one before.
    const settle = () => delay(actionTimes.idleMs / scale + 200);
    for (const { client } of crowd) client.destroy();
    await settle();
    await part("abandoned Live files", async () => {
      // The page has given these up, but their connections never said so.
      const old = Array.from({ length: 6 }, () => crawl(piece(host, mib)));
      await delay(200);
      assert.equal(await whole(piece(host)), 429);
      const ends = await Promise.all(old.map(sent => ended(sent, 1300)));
      for (const { client } of old) client.destroy();
      if (ends.includes(null)) await settle();
      assert(ends.every(end => end?.status === 503), "an abandoned Live file kept its place: " + JSON.stringify(ends));
      assert.equal(await whole(piece(host)), 200);
    });
    await part("Live stumble, End, ordinary peer and fake host", async () => {
      const liveFields = {
        "Content-Type": "application/octet-stream", "X-Live-Capture": live, "X-Live-Upload-Order": "contiguous",
        "X-Live-Capture-Completed-At-Ms": "1798372800000", "X-Live-Segment-Timing": "2.0,2026-12-27T12:00:00.000Z",
      };
      const playlistFields = {
        "Content-Type": "application/octet-stream", "X-Live-Capture": live, "X-Live-Upload-Order": "contiguous",
        "X-Live-Capture-Completed-At-Ms": "1798372800000",
      };
      const seg = (member: number, n: number, length = 2) =>
        open(member, "live/broadcast/" + live + "/file/segment-" + n + ".m4s", liveFields, [uuid(serial++), 0, length], length);
      const playlist = (member: number, length = 2) =>
        open(member, "live/broadcast/" + live + "/file/live.m3u8", playlistFields, [uuid(serial++), 0, length], length);
      function makeBarrier(url: string) {
        let release!: () => void;
        const promise = new Promise<void>(resolve => { release = resolve; });
        barriers.set(url, { promise, release });
      }
      // 1. Stumble: n+1..n+4 and live.m3u8 wait for missing piece n while
      //    a second person's uploads run beside them and a fake host is capped.
      const missing1 = actionPrefix + "live/broadcast/" + live + "/file/segment-500.m4s";
      makeBarrier(missing1);
      for (const name of ["segment-501.m4s", "segment-502.m4s", "segment-503.m4s", "segment-504.m4s", "live.m3u8"])
        waitOn.set(actionPrefix + "live/broadcast/" + live + "/file/" + name, missing1);
      const peerUploads = [song(2), song(2)];
      for (const { client } of peerUploads) client.write("a");
      const waiting1 = [seg(host, 501), seg(host, 502), seg(host, 503), seg(host, 504), playlist(host)];
      for (const { client } of waiting1) client.end("ab");
      await delay(150);
      // A sender who only claims to be the host keeps the 2-per-account ordinary limit.
      const fake = [seg(11, 701, mib), seg(11, 702, mib)];
      for (const { client } of fake) client.write("a");
      await delay(100);
      assert.equal(await whole(seg(11, 703)), 429, "fake host took more than two places");
      for (const { client } of fake) client.destroy();
      await delay(50);
      assert.equal(await whole(seg(host, 500)), 200, "missing piece n got refused while followers waited");
      for (const { result } of waiting1) assert.equal((await result).status, 200, "waiting follower failed after n arrived");
      for (const { client } of peerUploads) client.end("b");
      for (const { result } of peerUploads) assert.equal((await result).status, 200, "ordinary peer lost its place to the Live");

      // 2. An aborted mid-body Live upload frees its place at once.
      const full = Array.from({ length: 6 }, () => seg(host, serial++, mib));
      for (const { client } of full) client.write("a");
      await delay(100);
      assert.equal(await whole(seg(host, serial++)), 429);
      full[0]!.client.destroy();
      await delay(100);
      assert.equal(await whole(seg(host, serial++)), 200, "aborted Live attempt did not free its place at once");
      for (const { client } of full.slice(1)) client.destroy();
      await delay(100);

      // 3. End: n+1..n+4 and live.m3u8 wait while an earlier attempt of n lingers;
      //    a repeat of n replaces the earlier one and finishes at the first press.
      const missing2 = actionPrefix + "live/broadcast/" + live + "/file/segment-600.m4s";
      makeBarrier(missing2);
      for (const name of ["segment-601.m4s", "segment-602.m4s", "segment-603.m4s", "segment-604.m4s", "live.m3u8"])
        waitOn.set(actionPrefix + "live/broadcast/" + live + "/file/" + name, missing2);
      const stale = seg(host, 600, mib);
      stale.client.write("a");
      const waiting2 = [seg(host, 601), seg(host, 602), seg(host, 603), seg(host, 604), playlist(host)];
      for (const { client } of waiting2) client.end("ab");
      await delay(150);
      assert.equal(await whole(seg(host, 600)), 200, "End repeat of missing piece n did not replace lingering attempt");
      assert.equal((await ended(stale, 500))?.status, 503, "lingering attempt of n was not ended");
      for (const { result } of waiting2) assert.equal((await result).status, 200, "End follower failed after n arrived");
    });
    await part("Study voice clips", async () => {
      const video = (member: number, length = 2) => open(member, "media/" + uuid(serial++) + "/upload", {
        "Content-Type": "video/mp4", "X-Media-Account": uuid(member),
      }, [uuid(serial++), 0, length], length);
      const clip = (member: number, length = 2) => open(
        member,
        "study/lessons/lesson-1234567890ab/attempts/attempt-" + String(serial++).padStart(10, "0") + "/audio",
        { "Content-Type": "audio/webm", "X-Study-Account": "0x" + "a".repeat(40), "X-Study-Duration-Ms": "1500" },
        [uuid(serial++), 0, length],
        length,
      );
      // 1. All six ordinary places taken by videos, and a clip still passes
      //    (both for another account and for an account holding two videos).
      const videos = [2, 2, 3, 3, 4, 4].map(member => video(member, 2));
      for (const { client } of videos) client.write("a");
      await delay(100);
      assert.equal(await whole(video(5)), 429, "seventh video was not refused while six were active");
      assert.equal(await whole(clip(5)), 200, "clip was blocked when six videos held ordinary places");
      assert.equal(await whole(clip(2)), 200, "clip was blocked by account's own two videos");
      for (const { client } of videos) client.end("b");
      for (const { result } of videos) assert.equal((await result).status, 200);

      // 2. Many clips active at once, and a video still passes.
      const clips = [2, 2, 3, 3, 4, 4, 5, 5].map(member => clip(member, 2));
      for (const { client } of clips) client.write("a");
      await delay(100);
      assert.equal(await whole(video(6)), 200, "video was blocked by active clips");
      // 3. A third clip of one account is refused.
      assert.equal(await whole(clip(2)), 429, "third clip of one account was not refused");
      for (const { client } of clips) client.end("b");
      for (const { result } of clips) assert.equal((await result).status, 200);
      assert.equal(await whole(clip(2)), 200, "clip still refused after earlier clips finished");

      // 4. Interrupted clips (mid-body or waiting on upstream) release their
      //    places and upstream connections at once beside new arrivals.
      const clipAt = (member: number, attempt: string, length = 2, total = length) => open(
        member,
        "study/lessons/lesson-1234567890ab/attempts/" + attempt + "/audio",
        { "Content-Type": "audio/webm", "X-Study-Account": "0x" + "a".repeat(40), "X-Study-Duration-Ms": "1500" },
        [uuid(serial++), 0, total],
        length,
      );
      const partial = clipAt(2, "attempt-partial-0001", 1, 2);
      partial.client.end("a");
      assert.equal((await partial.result).status, 400, "partial clip was not refused");

      const midAttempt = "attempt-interrupted-mid1";
      const waitAttempt = "attempt-interrupted-wait";
      const waitUrl = actionPrefix + "study/lessons/lesson-1234567890ab/attempts/" + waitAttempt + "/audio";
      let releaseWait!: () => void;
      barriers.set(waitUrl, { promise: new Promise<void>(resolve => { releaseWait = resolve; }), release: () => {} });
      waitOn.set(waitUrl, waitUrl);
      const mid = clipAt(2, midAttempt, 2);
      mid.client.write("a");
      const waiting = clipAt(2, waitAttempt, 2);
      waiting.client.end("ab");
      await delay(100);
      assert.equal(await whole(clip(2)), 429, "third clip passed while two interrupted candidates were active");
      mid.client.destroy();
      waiting.client.destroy();
      for (let i = 0; i < 40 && !aborted.has(waitUrl); i++) await delay(10);
      assert(aborted.has(waitUrl), "waiting interrupted clip kept its upstream open");
      releaseWait();
      const fresh = [clip(2), clip(2)];
      for (const { client } of fresh) client.write("a");
      await delay(50);
      for (const { client } of fresh) client.end("b");
      for (const { result } of fresh) assert.equal((await result).status, 200, "interrupted clip kept its place");
    });
    await part("profile saves", async () => {
      const video = (member: number, length = 2) => open(member, "media/" + uuid(serial++) + "/upload", {
        "Content-Type": "video/mp4", "X-Media-Account": uuid(member),
      }, [uuid(serial++), 0, length], length);
      const profileSave = (member: number, peer = "192.0.2.10", length = 2) => open(member, "profile/owner", {
        "Content-Type": "application/json", "X-Phone-Peer": peer,
      }, [uuid(serial++), 0, length], length);
      // 1. All six ordinary places held by videos: a new member's profile save
      //    and a video uploader's own profile save still pass.
      const videos = [2, 2, 3, 3, 4, 4].map(member => video(member, 2));
      try {
        for (const { client } of videos) client.write("a");
        await delay(100);
        assert.equal(await whole(video(5)), 429, "seventh video was not refused while six were active");
        assert.equal(await whole(profileSave(5)), 200, "profile save was blocked by six active videos");
        assert.equal(await whole(profileSave(2)), 200, "profile save was blocked by account's own two videos");
      } finally {
        for (const { client } of videos) client.end("b");
      }
      for (const { result } of videos) assert.equal((await result).status, 200);

      // 2. One address may hold at most half (3 of 6) profile places, one per
      //    account, 6 in all, and active profile saves never push out videos.
      const peerA = [2, 3, 4].map(member => profileSave(member, "192.0.2.10", 2));
      const peerB = [5, 6, 7].map(member => profileSave(member, "192.0.2.11", 2));
      const saves = [...peerA, ...peerB];
      try {
        for (const { client } of peerA) client.write("a");
        await delay(100);
        assert.equal(await whole(profileSave(8, "192.0.2.10")), 429, "fourth profile save from one address was not refused");
        assert.equal(await whole(profileSave(2, "192.0.2.11")), 429, "second concurrent profile save for one account was not refused");
        for (const { client } of peerB) client.write("a");
        await delay(100);
        assert.equal(await whole(profileSave(9, "192.0.2.12")), 429, "seventh concurrent profile save was not refused");
        assert.equal(await whole(video(8)), 200, "video was blocked by active profile saves");
      } finally {
        for (const { client } of saves) client.end("b");
      }
      for (const { result } of saves) assert.equal((await result).status, 200);
      assert.equal(await whole(profileSave(2, "192.0.2.10")), 200, "profile save still refused after earlier saves finished");
    });
    await part("early upstream answer stops trickling part", async () => {
      const uploadId = uuid(serial++), partId = uuid(serial++);
      const target = "uploads/" + uploadId + "/audio";
      early.add(actionPrefix + target);
      const first = open(2, target, { "Content-Type": "audio/mpeg" }, [partId, 0, 2], 1);
      first.client.end("a");
      assert.equal((await first.result).status, 204);
      const second = open(2, target, { "Content-Type": "audio/mpeg" }, [partId, 1, 2], 1);
      const cut = await ended(second, 800);
      second.client.destroy();
      assert.equal(cut?.status, 503, "early upstream reply left trickling part open without a place: " + JSON.stringify(cut));
      const retry = open(2, target, { "Content-Type": "audio/mpeg" }, [partId, 1, 2], 1);
      retry.client.end("b");
      assert.equal((await retry.result).status, 422, "retry after early-reply cut did not get kept 422 receipt");
    });
    // From here on every upload has its answer, or gets it while pieces arrive.
    const period = actionTimes.idleMs / scale, block = 64 * 1024;
    function upload(member: number, length = block) {
      const path = "uploads/" + uuid(serial++) + "/audio", transfer = uuid(serial++);
      return { url: actionPrefix + path, send: (offset = 0, size = length) =>
        open(member, path, { "Content-Type": "audio/mpeg" }, [transfer, offset, length], size) };
    }
    async function answered(member: number, length = block) {
      const file = upload(member, length), first = file.send();
      first.client.end(Buffer.alloc(length, 7));
      assert.equal((await first.result).status, 200);
      return file;
    }
    // All are gone one period after their start, and hold nothing any more.
    async function gone(sent: ReturnType<typeof song>[], label: string) {
      const ends = await Promise.all(sent.map(one => ended(one, period + 700)));
      for (const { client } of sent) client.destroy();
      const left = ends.filter(one => !one).length;
      assert.equal(left, 0, left + " crawling pieces stayed: " + label);
      return ends.map(one => one!.status);
    }
    const crowdOf = (send: () => ReturnType<typeof song>) => Array.from({ length: 24 }, () => crawl(send()));
    await part("one kept answer", async () => {
      const file = await answered(6);
      const lost = await answered(7, partBytes);
      const before = puts;
      const pieces = crowdOf(() => file.send());
      // An honest last piece, slower than one period, whose answer was lost.
      const again = lost.send(), bytes = Buffer.alloc(partBytes / 4, 7);
      for (let i = 0; i < 4; i++) {
        again.client.write(bytes);
        await delay(period / 3);
      }
      again.client.end();
      assert.equal((await again.result).status, 200, "a lost last piece got no answer");
      assert.equal(puts, before, "a repeated piece reached the application");
      await gone(pieces, "one kept answer");
    });
    await part("many kept answers", async () => {
      const files = [];
      for (let i = 0; i < 24; i++) files.push(await answered(8));
      const statuses = await gone(files.map(file => crawl(file.send())), "many kept answers");
      assert.equal(statuses.filter(status => status === 429).length, 22, "one account read more than two pieces: " + statuses);
      const next = await answered(8), again = next.send();
      again.client.end(Buffer.alloc(block, 7));
      assert.equal((await again.result).status, 200, "the pieces kept their places");
    });
    await part("answer on its way", async () => {
      const file = upload(9);
      late.add(file.url);
      const first = file.send();
      first.client.end(Buffer.alloc(block, 7));
      await delay(200);
      const pieces = crowdOf(() => file.send());
      assert.equal((await first.result).status, 200);
      await gone(pieces, "answer on its way");
    });
    await part("refused while a piece arrives", async () => {
      const file = upload(10, 2 * block);
      early.add(file.url);
      const first = file.send(0, block);
      first.client.end(Buffer.alloc(block, 7));
      assert.equal((await first.result).status, 204);
      await gone([crawl(file.send(block, block))], "refused while a piece arrives");
      const other = upload(10, 2 * block);
      early.add(other.url);
      const start = other.send(0, block);
      start.client.end(Buffer.alloc(block, 7));
      assert.equal((await start.result).status, 204);
      await delay(400);
      const next = other.send(block, block);
      next.client.end(Buffer.alloc(block, 7));
      assert.equal((await next.result).status, 422, "the refusal was lost");
    });
    await part("host's repeats", async () => {
      const path = (n: number) => "live/broadcast/" + live + "/file/segment-" + n + ".m4s";
      const fields = { "Content-Type": "application/octet-stream", "X-Live-Capture": live, "X-Live-Upload-Order": "contiguous",
        "X-Live-Capture-Completed-At-Ms": "1798372800000", "X-Live-Segment-Timing": "2.0,2026-12-27T12:00:00.000Z" };
      const files = [1, 2, 3, 4].map(n => ({ n, transfer: uuid(serial++) }));
      const send = ({ n, transfer }: typeof files[number]) => open(host, path(n), fields, [transfer, 0, 2], 2);
      for (const file of files) assert.equal(await whole(send(file)), 200);
      const again = files.map(send);
      for (const { client } of again) client.write("a");
      await delay(100);
      for (const { client } of again) client.end("b");
      for (const { result } of again) assert.equal((await result).status, 200, "a piece of the host was refused");
    });
    await part("slow phone", async () => {
      // 0.3 Mbit/s, the largest video, and no network for 30 s in every 4 MiB.
      const total = 32 * mib, rate = 0.3e6 / 8 * scale / 1000, block = Buffer.alloc(32 * 1024, 7);
      const path = "media/" + uuid(serial++) + "/upload", transfer = uuid(serial++);
      const fields = { "Content-Type": "video/mp4", "X-Media-Account": uuid(5) };
      const start = performance.now();
      let clock = start, status = 0;
      for (let offset = 0; offset < total; offset += partBytes) {
        const sent = open(5, path, fields, [transfer, offset, total], partBytes);
        for (let i = 0; i < partBytes; i += block.length) {
          if (offset % (2 * partBytes) === 0 && i === partBytes / 2) clock += 30000 / scale;
          clock += block.length / rate;
          await delay(Math.max(0, clock - performance.now()));
          sent.client.write(block);
        }
        sent.client.end();
        status = (await sent.result).status;
        assert.equal(status, offset + partBytes < total ? 204 : 200, "the slow phone lost its place at " + offset);
      }
      assert.equal(stored.get(actionPrefix + path), total);
      result.slowPhoneMinutes = Math.round((performance.now() - start) / 1000 * scale / 60);
    });
    if (failures.length) throw new AggregateError(failures, "phone places");
    return result;
  } finally {
    for (const drip of drips) clearInterval(drip);
    pools.close();
    entrance.close();
    server.closeAllConnections();
    server.close();
  }
}
