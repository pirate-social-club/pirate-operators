import assert from "node:assert/strict";
import { request } from "node:https";
import { checkServerIdentity } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import type { Read } from "./phone-reads.ts";
import type { MemberControls } from "./phone-pool.ts";
import type { ingressFixture } from "./linux-web2-installation.ts";

export async function phoneActions(f: Awaited<ReturnType<typeof ingressFixture>>, ca: Buffer, members: MemberControls, read: Read) {
  const ip = "192.0.2.1", page = "https://page.example", prefix = "/api/named/actions/";
  const id = "11111111-1111-4111-8111-111111111111", path = prefix + "uploads/" + id + "/audio";
  const auth = (digit: string) => "Bearer " + digit.repeat(64);
  const segment = prefix + "live/broadcast/" + id + "/file/segment-1.m4s";
  const heartbeat = prefix + "live/broadcast/" + id + "/heartbeat";
  const timing = "2.0,2026-12-27T12:00:00.000Z";
  let recorded = "";
  let uploadSocket: import("node:net").Socket | undefined;
  let received = 0, uploads = 0, calls = 0, heldFeeds = 0, heldHostChecks = 0, refuseNextUpload = false;
  let holdFeed: Promise<void> | undefined, holdHostChecks: Promise<void> | undefined;
  f.setApplicationHandler(async (req, res) => {
    calls++;
    assert.equal(req.headers.host, "upstream.test");
    assert.equal(req.headers.cookie, undefined);
    if (req.url === "/api/feed") {
      if (holdFeed) { heldFeeds++; await holdFeed; }
      return void res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    }
    assert.equal(req.headers.origin, page);
    res.setHeader("Access-Control-Allow-Origin", page);
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Set-Cookie", "private=never");
    if (req.url === prefix + "profile/owner" || req.url === prefix + "live/broadcast/" + id + "/owner") {
      if (req.url === prefix + "profile/owner" && req.method === "PUT") {
        req.resume();
        req.on("end", () => res.end('{"saved":true}'));
        return;
      }
      assert.equal(req.method, "GET");
      if (holdHostChecks) { heldHostChecks++; await holdHostChecks; }
      const token = req.headers.authorization!;
      if (token === auth("0")) res.statusCode = 401;
      const digit = token === auth("b") ? "2" : token === auth("c") ? "3" : token === auth("e") ? "4" : token === auth("f") ? "5" : "1";
      const account = { communityId: "0x" + "ab".repeat(32), accountId: digit + id.slice(1) };
      return void res.end(JSON.stringify(req.url === prefix + "profile/owner" ? account : { ...account, running: true }));
    }
    if (req.url === prefix + "live/active") {
      if (holdHostChecks) { heldHostChecks++; await holdHostChecks; }
      return void res.end('{"active":null}');
    }
    if (req.url === heartbeat) {
      req.resume();
      req.on("end", () => res.end('{"ok":true}'));
      return;
    }
    if (req.url === "/api/named/challenge") return void res.end('{"id":"1"}');
    if (req.url === "/api/named/session") {
      req.resume();
      const isOwner = req.headers.authorization === auth("a");
      return void req.on("end", () => res.end(JSON.stringify({
        authenticated: true, communityId: "0x" + "ab".repeat(32), generation: 2, expiresInMs: 600_000,
        sessionActions: ["logout-all", ...(isOwner ? ["owner-moderation"] : [])],
      })));
    }
    if (req.url === "/api/named/logout") {
      req.resume();
      return void req.on("end", () => res.end('{"signedOut":true}'));
    }
    if (req.url === prefix + "profile/operator/blocked" || req.url?.startsWith(prefix + "operator/live/")) {
      req.resume();
      if (req.method === "OPTIONS") {
        res.setHeader("Access-Control-Allow-Methods", String(req.headers["access-control-request-method"] ?? "GET"));
        res.setHeader("Access-Control-Allow-Headers", String(req.headers["access-control-request-headers"] ?? "authorization"));
        return void req.on("end", () => res.writeHead(204).end());
      }
      const isOwner = req.headers.authorization === auth("a");
      return void req.on("end", () => res.writeHead(isOwner ? 200 : 403).end(isOwner ? '{"accounts":[]}' : '{"error":"forbidden"}'));
    }
    if (req.url?.startsWith(prefix + "study/lessons/") && req.url.endsWith("/audio")) {
      req.resume();
      return void req.on("end", () => res.end('{"stored":true}'));
    }
    if (req.url?.startsWith(prefix + "live/broadcast/" + id + "/file/segment-")) {
      assert.equal(req.headers["content-length"], "2");
      assert.equal(req.headers["x-live-capture"], id);
      assert.equal(req.headers["x-live-segment-timing"], timing);
      req.on("data", chunk => { if (req.url === segment) recorded += chunk; });
      req.on("end", () => res.end('{"stored":true}'));
      return;
    }
    assert.equal(req.url, path);
    assert.equal(req.method, "PUT");
    assert.equal(req.headers["content-type"], "audio/mpeg");
    if (refuseNextUpload) {
      refuseNextUpload = false;
      req.resume();
      req.on("end", () => res.writeHead(403).end('{"error":"forbidden"}'));
      return;
    }
    uploadSocket = req.socket;
    uploads++;
    req.on("data", chunk => { received += chunk.length; });
    req.on("end", () => res.end('{"uploaded":true}'));
  });
  function start(digit: string, target = path, extra = {}, localAddress?: string) {
    const client = request({ host: "127.0.0.1", localAddress, ca, servername: "", agent: false, path: target,
      checkServerIdentity: (_, peer) => checkServerIdentity(ip, peer), signal: AbortSignal.timeout(9000),
      method: "PUT", headers: { Host: ip, Origin: page, Authorization: auth(digit),
        "Content-Type": "audio/mpeg", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty", ...extra } });
    const result = new Promise<number>((resolve, reject) => {
      client.on("error", () => resolve(0));
      client.on("response", res => {
        res.resume();
        res.on("end", () => {
          try {
            assert(!res.headers["set-cookie"]);
            if (res.statusCode === 429) assert(res.headers["retry-after"]);
            resolve(res.statusCode!);
          } catch (error) { reject(error); }
        });
      });
    });
    client.flushHeaders();
    return { client, result };
  }
  async function send(target: string, extra = {}) {
    const { client, result } = start("a", target, extra);
    client.end("x");
    return result;
  }
  // A refused upload closes its socket. If Caddy is still writing the body, it
  // answers 502 itself. The page then repeats the part, so repeat here as well
  // and require the entrance's own answer.
  async function refused(attempt: () => Promise<number>) {
    let status = await attempt();
    for (let i = 0; i < 4 && status === 502; i++) status = await attempt();
    return status;
  }
  for (const target of ["/api/uploads", prefix + "operator", prefix + "future", path + "?extra", path + "/new"])
    assert.ok((await send(target)) >= 400);
  for (const fields of [{ Cookie: "x=1" }, { "X-Pirate-Future": "y" }, { "X-Media-Account": id }])
    assert.ok((await send(path, fields)) >= 400);
  assert.equal(calls, 0);
  assert.equal(await refused(() => start("0").result), 401);
  assert.equal(uploads, 0);
  const first = start("a");
  first.client.write("x");
  for (let i = 0; i < 30 && !received; i++) await delay(20);
  assert.equal(received, 1, "first byte arrived before the end");
  const second = start("d");
  second.client.write("y");
  for (let i = 0; i < 30 && received < 2; i++) await delay(20);
  assert.equal(received, 2);
  assert.equal(await refused(() => send(path)), 429, "same account, two sessions, site still has room");
  const held = [second, start("b"), start("b")];
  for (const { client } of held.slice(1)) client.write("y");
  for (let i = 0; i < 30 && received < 4; i++) await delay(20);
  assert.equal(received, 4);
  assert.equal(await refused(() => send(path)), 429);
  const pending = async (token: string, serial: number) => {
    const partId = serial + id.slice(1);
    const { client, result } = start(token, path, { "X-Pirate-Upload": partId + " 0 2" });
    client.end("a");
    return result;
  };
  for (const [i, token] of ["e", "e"].entries()) assert.equal(await pending(token, i), 204);
  assert.equal(await refused(() => {
    const full = start("c");
    full.client.end("z");
    return full.result;
  }), 429);
  first.client.destroy();
  for (const { client } of held) client.end();
  for (const { result } of held) assert.equal(await result, 200);
  await delay(100);
  const long = start("a");
  for (let i = 0; i < 9; i++) { long.client.write("x"); await delay(200); }
  long.client.end();
  assert.equal(await long.result, 200);
  assert.equal(await pending("e", 5), 204, "idle transfers returned their places");
  await delay(100);
  const before = uploads;
  const part = (token: string, offset: number) => {
    const { client, result } = start(token, path, { "X-Pirate-Upload": id + " " + offset + " 3" });
    client.end("x");
    return result;
  };
  assert.equal(await part("a", 0), 204);
  assert.equal(await refused(() => part("d", 1)), 409);
  assert.equal(await refused(() => part("a", 2)), 409);
  assert.equal(await part("a", 1), 204);
  assert.equal(await part("a", 2), 200);
  assert.equal(uploads, before + 1);
  const paused = start("a"), trickle = start("a");
  paused.client.write("x");
  const interval = setInterval(() => trickle.client.write("x"), 200);
  try {
    for (const { result } of [paused, trickle]) assert.ok([0, 408, 409, 502, 504].includes(await result));
  } finally { clearInterval(interval); }
  assert.equal(await send(path), 200);
  const partial = start("a");
  const prior = received;
  partial.client.write("x");
  for (let i = 0; i < 30 && received === prior; i++) await delay(20);
  assert.equal(received, prior + 1);
  const old = uploadSocket;
  assert(old && !old.destroyed);
  members.closeMembers();
  assert.ok([0, 502, 503].includes(await partial.result));
  for (let i = 0; i < 30 && !old.destroyed; i++) await delay(20);
  assert(old.destroyed);
  const beforeClosed = calls;
  assert.equal(await refused(() => send(path)), 503);
  assert.equal(calls, beforeClosed);
  assert(members.openMembers);
  members.openMembers();
  assert.equal(await send(path), 200);
  assert.notEqual(uploadSocket, old);

  // Pause a replay after the account check. It cannot collect a cached
  // success across closure, even if it finishes the identical body.
  const final = { "X-Pirate-Upload": "7" + id.slice(1) + " 0 2", "Content-Length": 2 };
  const complete = () => {
    const retry = start("a", path, final);
    retry.client.end("xy");
    return retry.result;
  };
  const saved = uploads;
  assert.equal(await complete(), 200);
  async function checked(count: number) {
    for (let i = 0; i < 30 && calls < count; i++) await delay(10);
    assert.equal(calls, count);
    await delay(50); // Let the owner replies reach the entrance.
  }
  const checks = calls;
  const replay = start("a", path, final);
  replay.client.write("x");
  await checked(checks + 1);
  members.closeMembers();
  replay.client.end("y");
  assert.ok([0, 502, 503].includes(await replay.result), "closed replay received a receipt");
  assert.equal(await refused(complete), 503);
  members.openMembers();
  assert.equal(await complete(), 200);
  assert.equal(uploads, saved + 1, "authorized replay wrote the file twice");

  // Fill every short-request slot for this peer. Leave the phones hanging
  // onto their incomplete bodies until the reopened site has served a feed.
  const priorChecks = calls;
  const stalled = ["a", "a", "b", "b", "c", "c"].map((token, i) => {
    const request = start(token, path, { "X-Pirate-Upload": i + id.slice(1) + " 0 2", "Content-Length": 2 });
    request.client.write("x");
    return request;
  });
  try {
    await checked(priorChecks + 6);
    members.closeMembers();
    members.openMembers();
    // The fixture's upload idle deadline is 900 ms. A slow timeout cannot
    // stand in for releasing the slots on closure.
    const feed = await Promise.race([read("/api/feed"), delay(600).then(() => null)]);
    assert.equal(feed?.status, 200, "old bodies held the reopened peer's slots");
    assert.equal(await pending("a", 0), 204);
    assert.equal(await pending("a", 1), 204);
    assert.equal(await refused(() => send(path)), 429);
  } finally {
    for (const { client } of stalled) client.end("y");
  }
  for (const { result } of stalled) assert.ok([0, 502, 503].includes(await result));
  for (const serial of [0, 1]) {
    const last = { "X-Pirate-Upload": serial + id.slice(1) + " 1 2" };
    assert.equal(await send(path, last), 200);
    assert.equal(await send(path, last), 200, "the completed part still has a receipt");
  }
  assert.equal(uploads, saved + 3, "old parts or replays wrote extra files");

  const media = { "Content-Type": "application/octet-stream", "X-Live-Capture": id, "X-Live-Upload-Order": "contiguous",
    "X-Live-Capture-Completed-At-Ms": "1798372800000", "X-Live-Segment-Timing": timing };
  const piece = (offset: number) => ({ ...media, "X-Pirate-Upload": id + " " + offset + " 2" });
  assert.equal(await refused(() => send(segment, { ...piece(0), "X-Live-Payer": "1" })), 403);
  assert.equal(await refused(() => send(segment, { ...piece(0), "X-Pirate-Upload": id + " 0 16777217" })), 413);
  assert.equal(await send(segment, piece(0)), 204);
  assert.equal(await send(segment, piece(1)), 200);
  assert.equal(await send(segment, piece(1)), 200);
  assert.equal(recorded, "xx");

  // The phones share 50 places before any upload has one of its own. Pieces
  // for an answer that is kept already must leave them to everybody else.
  const kept = { "X-Pirate-Upload": "8" + id.slice(1) + " 0 64", "Content-Length": 64 };
  const once = start("a", path, kept);
  once.client.end("x".repeat(64));
  assert.equal(await once.result, 200);
  const crowd = Array.from({ length: 51 }, (_, i) => {
    const again = start("a", path, kept, "127.0.0." + (2 + i % 3));
    again.client.write("x");
    return again;
  });
  // Without these bytes the pieces would end by themselves after 900 ms.
  const drip = setInterval(() => {
    for (const { client } of crowd) if (!client.destroyed) client.write("x");
  }, 200);
  try {
    await delay(300);
    const inTime = <T>(work: Promise<T>) => Promise.race([work, delay(1000).then(() => null)]);
    const live = start("a", segment, { ...media, "X-Pirate-Upload": "9" + id.slice(1) + " 0 2", "Content-Length": 2 });
    live.client.end("xx");
    const [feed, signIn, file] = await Promise.all([inTime(read("/api/feed")), inTime(read("/api/named/challenge",
      { Origin: page, "Content-Type": "application/json", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" },
      "POST", ip, "", undefined, "{}")), inTime(live.result)]);
    assert.deepEqual([feed?.status, signIn?.status, file], [200, 200, 200], "repeated pieces kept the shared places");
  } finally {
    clearInterval(drip);
    for (const { client } of crowd) client.destroy();
  }

  // Viewer reads filling limits.short (including all 24 on the host's own IP)
  // must never queue or refuse the Live host's uploads or heartbeats.
  const releaseFeeds = Promise.withResolvers<void>();
  holdFeed = releaseFeeds.promise;
  heldFeeds = 0;
  const viewerReads = Promise.all(Array.from({ length: 50 }, (_, i) =>
    read("/api/feed", { Origin: page, "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" },
      "GET", ip, "", i < 24 ? "127.0.0.1" : i < 37 ? "127.0.0.2" : "127.0.0.3")));
  let unconfirmedOperator: ReturnType<Read> | undefined;
  try {
    for (let i = 0; heldFeeds < 50 && i < 200; i++) await delay(10);
    assert.equal(heldFeeds, 50);
    const inTime = <T>(work: Promise<T>) => Promise.race([work, delay(1000).then(() => null)]);
    const hostUpload = start("a", segment, { ...media, "X-Pirate-Upload": "a" + id.slice(1) + " 0 2", "Content-Length": 2 }, "127.0.0.1");
    hostUpload.client.end("xx");
    const hostBeat = read(heartbeat, {
      Origin: page, Authorization: auth("a"), "Content-Type": "application/json",
      "X-Live-Capture": id, "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty",
    }, "POST", ip, "", "127.0.0.1", "{}");
    const profilePut = start("b", prefix + "profile/owner", {
      "Content-Type": "application/json", "X-Pirate-Upload": "b" + id.slice(1) + " 0 2", "Content-Length": 2,
    }, "127.0.0.1");
    profilePut.client.end("{}");
    // Unconfirmed caller hitting an operator path must NOT get operator slots.
    unconfirmedOperator = read(prefix + "profile/operator/blocked", {
      Origin: page, Authorization: auth("a"), "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty",
    }, "GET", ip, "", "127.0.0.1");
    const [uploadStatus, beatResult, profileStatus, unconfirmedResult] = await Promise.all([
      inTime(hostUpload.result), inTime(hostBeat), inTime(profilePut.result),
      Promise.race([unconfirmedOperator, delay(300).then(() => null)]),
    ]);
    assert.deepEqual([uploadStatus, beatResult?.status, profileStatus], [200, 200, 200],
      "host upload, heartbeat, or profile save waited behind viewer reads");
    assert.equal(unconfirmedResult, null, "unconfirmed caller must not receive operator places before confirmation");
  } finally {
    holdFeed = undefined;
    releaseFeeds.resolve();
  }
  assert((await viewerReads).every(r => r.status === 200));
  assert.equal((await unconfirmedOperator)?.status, 200);
  // Clear confirmation via logout before confirming via /api/named/session below.
  assert.equal((await read("/api/named/logout", {
    Origin: page, Authorization: auth("a"), "Content-Type": "application/json",
    "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty",
  }, "POST", ip, "", "127.0.0.1", JSON.stringify({ communityId: "0x" + "ab".repeat(32), generation: 2 }))).status, 200);

  // Confirm both the owner (token "a") and a non-owner (token "b") via /api/named/session.
  // While limits.short is full again, only the confirmed owner gets operator places.
  for (const token of ["a", "b"]) {
    const sess = await read("/api/named/session", {
      Origin: page, Authorization: auth(token), "Content-Type": "application/json",
      "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty",
    }, "POST", ip, "", "127.0.0.1", JSON.stringify({ communityId: "0x" + "ab".repeat(32), generation: 2 }));
    assert.equal(sess.status, 200);
  }
  const releaseFeeds2 = Promise.withResolvers<void>();
  holdFeed = releaseFeeds2.promise;
  heldFeeds = 0;
  const viewerReads2 = Promise.all(Array.from({ length: 50 }, (_, i) =>
    read("/api/feed", { Origin: page, "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" },
      "GET", ip, "", i < 24 ? "127.0.0.1" : i < 37 ? "127.0.0.2" : "127.0.0.3")));
  let memberOp: ReturnType<Read> | undefined;
  try {
    for (let i = 0; heldFeeds < 50 && i < 200; i++) await delay(10);
    assert.equal(heldFeeds, 50);
    const inTime = <T>(work: Promise<T>) => Promise.race([work, delay(1000).then(() => null)]);
    const ownerProfileOp = read(prefix + "profile/operator/blocked", {
      Origin: page, Authorization: auth("a"), "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty",
    }, "GET", ip, "", "127.0.0.1");
    const ownerLiveOp = read(prefix + "operator/live/0x" + "1".repeat(64) + "/hide", {
      Origin: page, Authorization: auth("a"), "Content-Type": "application/json",
      "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty",
    }, "POST", ip, "", "127.0.0.1", '{"hidden":true}');
    memberOp = read(prefix + "profile/operator/blocked", {
      Origin: page, Authorization: auth("b"), "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty",
    }, "GET", ip, "", "127.0.0.1");
    const [profileOpResult, liveOpResult, memberOpResult] = await Promise.all([
      inTime(ownerProfileOp), inTime(ownerLiveOp),
      Promise.race([memberOp, delay(300).then(() => null)]),
    ]);
    assert.deepEqual([profileOpResult?.status, liveOpResult?.status], [200, 200],
      "confirmed owner operator actions waited behind viewer reads");
    assert.equal(memberOpResult, null, "non-owner must not receive operator places");
    // An invalid path under operator/ is refused with 403 before taking a slot
    // and revokes the owner's confirmation.
    const badOp = await inTime(read(prefix + "operator/invalid-route", {
      Origin: page, Authorization: auth("a"), "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty",
    }, "GET", ip, "", "127.0.0.1"));
    assert.equal(badOp?.status, 403);
    const revokedOp = read(prefix + "profile/operator/blocked", {
      Origin: page, Authorization: auth("a"), "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty",
    }, "GET", ip, "", "127.0.0.1");
    assert.equal(await Promise.race([revokedOp, delay(300).then(() => null)]), null,
      "invalid path must revoke owner confirmation");
    holdFeed = undefined;
    releaseFeeds2.resolve();
    assert.equal((await revokedOp).status, 200);
  } finally {
    holdFeed = undefined;
    releaseFeeds2.resolve();
  }
  assert((await viewerReads2).every(r => r.status === 200));
  assert.equal((await memberOp)?.status, 403);
  // A 403 as the final answer of an upload also revokes owner confirmation.
  refuseNextUpload = true;
  assert.equal(await send(path), 403);
  const releaseFeeds3 = Promise.withResolvers<void>();
  holdFeed = releaseFeeds3.promise;
  heldFeeds = 0;
  const viewerReads3 = Promise.all(Array.from({ length: 50 }, (_, i) =>
    read("/api/feed", { Origin: page, "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" },
      "GET", ip, "", i < 24 ? "127.0.0.1" : i < 37 ? "127.0.0.2" : "127.0.0.3")));
  let afterUpload403: ReturnType<Read> | undefined;
  try {
    for (let i = 0; heldFeeds < 50 && i < 200; i++) await delay(10);
    assert.equal(heldFeeds, 50);
    afterUpload403 = read(prefix + "profile/operator/blocked", {
      Origin: page, Authorization: auth("a"), "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty",
    }, "GET", ip, "", "127.0.0.1");
    assert.equal(await Promise.race([afterUpload403, delay(300).then(() => null)]), null,
      "403 upload answer must revoke owner confirmation");
  } finally {
    holdFeed = undefined;
    releaseFeeds3.resolve();
  }
  assert((await viewerReads3).every(r => r.status === 200));
  assert.equal((await afterUpload403)?.status, 200);
  const out = await read("/api/named/logout", {
    Origin: page, Authorization: auth("a"), "Content-Type": "application/json",
    "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty",
  }, "POST", ip, "", "127.0.0.1", JSON.stringify({ communityId: "0x" + "ab".repeat(32), generation: 2 }));
  assert.equal(out.status, 200);

  // All 6 open host PUTs between parts + 23 admitted host uploads running
  // their 2 parallel pre-checks (46 sockets; 52 total on hostAgent) must still
  // leave an immediate socket for the 24th host request (heartbeat).
  const openHost = Array.from({ length: 6 }, (_, i) => {
    const seg = prefix + "live/broadcast/" + id + "/file/segment-" + (20 + i) + ".m4s";
    const partId = (i + 1).toString(16) + "0" + id.slice(2);
    const req = start("a", seg, { ...media, "X-Pirate-Upload": partId + " 0 2", "Content-Length": 1 }, "127.0.0.1");
    req.client.end("x");
    return { seg, partId, req };
  });
  for (const { req } of openHost) assert.equal(await req.result, 204);
  const releaseChecks = Promise.withResolvers<void>();
  holdHostChecks = releaseChecks.promise;
  heldHostChecks = 0;
  const checkingHost = Array.from({ length: 23 }, (_, i) => {
    const seg = prefix + "live/broadcast/" + id + "/file/segment-" + (40 + i) + ".m4s";
    const peer = i < 11 ? "127.0.0.1" : "127.0.0.2";
    const partId = "c" + i.toString(16).padStart(2, "0") + id.slice(3);
    const req = start("b", seg, { ...media, "X-Pirate-Upload": partId + " 0 2", "Content-Length": 2 }, peer);
    req.client.end("xx");
    return req;
  });
  try {
    for (let i = 0; heldHostChecks < 23 && i < 200; i++) await delay(10);
    assert.equal(heldHostChecks, 23, "expected 23 host pre-check sockets");
    const beat = await Promise.race([
      read(heartbeat, {
        Origin: page, Authorization: auth("a"), "Content-Type": "application/json",
        "X-Live-Capture": id, "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty",
      }, "POST", ip, "", "127.0.0.1", "{}"),
      delay(1000).then(() => null),
    ]);
    assert.equal(beat?.status, 200, "24th host request waited for a hostAgent socket");
  } finally {
    holdHostChecks = undefined;
    releaseChecks.resolve();
    for (const { client } of checkingHost) client.destroy();
  }
  for (const { result } of checkingHost) await result;
  for (const { seg, partId } of openHost) {
    const fin = start("a", seg, { ...media, "X-Pirate-Upload": partId + " 1 2", "Content-Length": 1 }, "127.0.0.1");
    fin.client.end("y");
    assert.equal(await fin.result, 200);
  }

}
