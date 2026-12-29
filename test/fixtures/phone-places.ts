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
  const stored = new Map<string, number>();
  f.setApplicationHandler(async (req, res) => {
    const member = Number.parseInt(req.headers.authorization!.slice(7), 16);
    res.setHeader("Access-Control-Allow-Origin", page);
    res.setHeader("Content-Type", "application/json");
    if (req.url === actionPrefix + "profile/owner")
      return void res.end(JSON.stringify({ communityId, accountId: uuid(member) }));
    if (req.url === actionPrefix + "live/active")
      return void res.writeHead(member === host ? 200 : 403).end('{"active":null}');
    let size = 0;
    try { for await (const chunk of req) size += chunk.length; } catch { return; }
    stored.set(req.url!, size);
    res.end("{}");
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
      const old = [piece(host, mib), piece(host, mib)].map(crawl);
      await delay(200);
      assert.equal(await whole(piece(host)), 429);
      const ends = await Promise.all(old.map(sent => ended(sent, 1300)));
      for (const { client } of old) client.destroy();
      if (ends.includes(null)) await settle();
      assert(ends.every(end => end?.status === 503), "an abandoned Live file kept its place: " + JSON.stringify(ends));
      assert.equal(await whole(piece(host)), 200);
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
