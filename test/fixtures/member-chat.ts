// Packed page and real phone entrance in an isolated network. The upstream
// models two admitted tabs and the host's capture. The named account checks
// run separately against the application in named-member-access.test.ts.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { MEDIA_VERSION } from "../../packages/community-media/contracts.ts";
import { appendChat, chatWindow, closeLiveChat } from "../../services/community-live-chat.ts";
import { ingressFixture } from "./linux-web2-installation.ts";
import { memberSite, pageOrigin, service } from "./member-path-site.ts";

console.log = console.info = console.error;
const canonicalOrigin = "https://upstream.test", communityId = "0x" + "2".repeat(64);
const authority = "0x" + "a".repeat(64), host = "c".repeat(64), member = "d".repeat(64);
const postId = "0x" + "5".repeat(64), slug = "evening-session";
const metadata = "/api/public/live/" + postId, shared = "/api/public/live-post/" + slug;
const action = "/api/named/actions/live-chat/" + postId;
const avatar = "/api/public/authors/0x" + "1".repeat(64) + "/media/avatar/" + "a".repeat(64) + ".png";
const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const setup = { schema: "pirate.community-live/1", id: crypto.randomUUID(), communityId, accountId: crypto.randomUUID(),
  title: "Evening session", replayHours: 72, createdAtMs: Date.now(), updatedAtMs: Date.now() };
const broadcast = { ...setup, schema: "pirate.community-live-broadcast/1", id: crypto.randomUUID(), setupId: setup.id,
  postId, slug, postPath: "/posts/" + slug + "/", authorId: "0x" + "1".repeat(64), state: "live",
  startedAtMs: Date.now(), replayUntilMs: Date.now() + 86400000, playlistPath: "live.m3u8", endedAtMs: undefined as number | undefined };
const files = new Map<string, Buffer>(), posts: string[] = [], ids = new Set<string>(), cursors = new Set<string>();
const db = {} as D1Database;
let deltas = 0, replay = false;
const f = await ingressFixture();
try {
  const site = await memberSite(f, communityId, canonicalOrigin);
  try {
    f.setApplicationHandler(async (req, res) => {
      const path = req.url!.split("?")[0]!, h = req.headers;
      const send = (value: object, status = 200) => {
        res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": pageOrigin });
        res.end(JSON.stringify(value));
      };
      assert.equal(h.cookie ?? h["x-csrf-token"], undefined);
      const cursor = h["x-live-chat"];
      const live = { ...broadcast, hostCapture: { id: broadcast.id, lastAtMs: Date.now() } } as Parameters<typeof chatWindow>[2];
      const read = () => chatWindow(new Request(canonicalOrigin + path, { headers: { "x-live-chat": String(cursor) } }), db, live);
      if (!path.startsWith("/api/named/")) {
        assert.equal(h.authorization, undefined);
        if (path === metadata || path === shared) {
          if (!cursor || broadcast.state === "ended") return send({ broadcast });
          cursors.add(path);
          const chat = read();
          if (!chat.reset) deltas++;
          return send({ broadcast, chat });
        }
        assert.equal(cursor, undefined);
        if (path === avatar) {
          res.writeHead(200, { "Content-Type": "image/png" });
          return void res.end(pixel);
        }
        if (path.startsWith(metadata + "/")) {
          const file = path.split("/").pop()!, body = files.get(file);
          if (!body) return send({}, 404);
          if (broadcast.state === "ended" && file.endsWith(".m4s")) replay = true;
          res.writeHead(200, { "Content-Type": file.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp4" });
          return void res.end(body);
        }
        if (path.endsWith("/pirate-community.json")) return send({ schema: "pirate.community-config/4", communityId });
        if (path.endsWith("/pirate-client.json")) return send({ schema: "pirate.community-client-config/1",
          communityId, canonicalOrigin, publicVideo: true, memberAccess: { authority, generation: 2, origins: [pageOrigin] } });
        if (path.startsWith("/api/capabilities")) return send({ schema: "pirate.community-capabilities/1",
          policyVersion: "pirate-owner-curated/2026-11-08/1", signIn: true, membership: false,
          creatorConnection: false, upload: false, publication: false });
        if (path === "/api/public/community") return send({ communityId, name: "Test community" });
        if (path === "/api/feed") return send({ schema: "pirate.community-feed/1", communityId, posts: [] });
        if (path === "/api/media/feed") return send({ version: MEDIA_VERSION, items: [], cursor: null });
        if (path === "/api/live/posts") return send({ posts: [] });
        return send({}, 404);
      }
      assert.equal(h.origin, pageOrigin);
      if (req.method === "OPTIONS") return send({}, 204);
      const hosting = h.authorization === "Bearer " + host;
      assert.ok(hosting || h.authorization === "Bearer " + member);
      const authorId = hosting ? broadcast.authorId : "0x" + "3".repeat(64);
      const chunks: Buffer[] = [];
      for await (const bytes of req) chunks.push(bytes);
      const body = Buffer.concat(chunks);
      if (path === "/api/named/actions/profile/owner")
        return send({ communityId, accountId: hosting ? setup.accountId : "member" });
      if (path === "/api/named/actions/live/broadcast/" + broadcast.id + "/owner") {
        if (!hosting) return send({ error: "live_broadcast_not_found" }, 404);
        return send({ communityId, accountId: setup.accountId, running: broadcast.state === "live" });
      }
      if (path === "/api/named/session") return send({ authenticated: true, csrf: "", communityId, generation: 2,
        expiresAt: Date.now() + 43200000, expiresInMs: 43200000, liveRemainingMs: 2592000000,
        mossAddress: "0x" + (hosting ? "9" : "8").repeat(40), authorId, publisher: false, liveHost: hosting,
        publicResults: "unavailable", creator: null, pendingConnection: null });
      if (path === action) {
        assert.equal(req.method, "POST");
        assert.ok(cursor && !h["x-live-payer"] && !h["x-live-capture"]);
        const input = JSON.parse(body.toString());
        assert.deepEqual(Object.keys(input).sort(), ["requestId", "text"]);
        posts.push(hosting ? "host" : "member");
        const message = appendChat(db, live, { account_id: hosting ? setup.accountId : "member", author_id: authorId } as
          Parameters<typeof appendChat>[2], { displayName: hosting ? "host" : "member", avatarRef: hosting ? avatar : null }, input, Date.now());
        ids.add(message.id);
        // Drop the first member response after the append. Never retry here.
        if (posts.length === 2) return void res.destroy();
        return send({ message, chat: read() });
      }
      assert.equal(cursor, undefined);
      if (path.endsWith("/live/active")) return send({ active: null });
      if (path.endsWith("/reserved-setup")) return send({ setupId: null });
      if (path.endsWith("/live/setup")) return send({ setup }, 201);
      if (path.endsWith("/setup/" + setup.id)) return send({ setup });
      if (path.endsWith("/heartbeat")) return send({ received: true });
      if (path.includes("/file/")) {
        files.set(path.split("/").pop()!, body);
        return send({ stored: true }, 201);
      }
      if (path.endsWith("/end")) {
        broadcast.state = "ended";
        broadcast.endedAtMs = Date.now();
        closeLiveChat(db, live);
      }
      if (path.includes("/live/")) return send({ setup, broadcast });
      return send({}, 404);
    });
    const { visitChat } = await import(new URL("../../apps/web/live-e2e/fixtures/member-chat.ts", import.meta.url).href);
    const nonHostOwner = httpsRequest(f.ingress.upstream, {
      path: "/api/named/actions/live/broadcast/" + broadcast.id + "/owner",
      method: "GET",
      ca: await readFile(f.ingress.upstreamCaFile),
      servername: f.ingress.upstreamServerName,
      headers: { Origin: pageOrigin, Authorization: "Bearer " + member },
    });
    nonHostOwner.end();
    const [nonHostReply] = await once(nonHostOwner, "response") as [import("node:http").IncomingMessage];
    nonHostReply.resume();
    assert.equal(nonHostReply.statusCode, 404, "non-host /owner must match server 404");
    const restored = await visitChat({ port: site.port, pageOrigin, service, host, member, communityId, canonicalOrigin,
      authority, metadata, shared, action, avatar, room: broadcast.postPath, ready: () => files.has("segment-2.m4s") });
    assert.deepEqual(cursors, new Set([metadata, shared]));
    process.stdout.write(JSON.stringify({ posts, ids: ids.size, deltas, restored, ended: broadcast.state === "ended", replay }));
  } finally { await site.close(); }
} finally {
  await f.close();
  await rm(f.root, { recursive: true, force: true });
}
