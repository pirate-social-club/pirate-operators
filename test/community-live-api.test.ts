// Authenticated owner authority and anonymous public readback for the local
// live service. D1, R2, cookies, CSRF and owner-message cryptography are real;
// funding progression and media publication remain local fixtures.
import test from "node:test";
import http from "node:http";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { Bee, FeedIndex, PrivateKey, Topic } from "@ethersphere/bee-js";
import { privateKeyToAccount } from "viem/accounts";
import type { LiveStartAdmission } from "../services/community-live-start.ts";
import { encodeAbiParameters, keccak256, toHex, type Hex } from "viem";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { accountSession, loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { CommunityError, hashJson } from "../packages/community/common.ts";
import { validateConfig } from "../packages/community/config-manifest.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { LIVE_MIN_SESSION_MS } from "../packages/community/live.ts";
import { communityProfilesApi } from "../services/community-profiles.ts";
import { communityLiveApi, liveFeedPosts } from "../services/community-live.ts";
import { communityFetch, communityScheduled, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import { firstSong } from "../services/first-song-profile.ts";
import {
  configuredSwarmLiveTransport,
  createSwarmLiveTransport,
  inspectLiveConfiguration,
  publicationConfiguration,
  swarmConfiguration,
} from "../services/community-live-swarm.ts";
import { communityRuntime } from "./community-runtime.ts";
import { checkPaidOrders } from "./fixtures/live-paid-checkout.ts";
import {
  configuration as baselineConfiguration,
  publisher,
} from "./fixtures/release-admission.ts";
import { ownerController } from "./fixtures/owner-song-job.ts";
import { releasePostsFixture } from "./fixtures/release-posts.ts";
import { plansFolder, returnFiles } from "./fixtures/return-files.ts";

const learner = privateKeyToAccount(`0x${"33".repeat(32)}`);

test("live publication requires the designated host wallet and the post URL reads live then replay anonymously", async () => {
  const community = await communityRuntime({ profiles: true });
  try {
    const configuration = validateConfig({
      ...baselineConfiguration,
      controller: ownerController.address.toLowerCase(),
      policies: {
        ...baselineConfiguration.policies,
        admission: {
          version: UNREGISTERED_OWNER_POLICY_VERSION,
          sha256: UNREGISTERED_OWNER_POLICY_HASH,
        },
      },
    });
    const context = {
      communityId: configuration.communityId,
      origin: configuration.app.origin,
    };
    const now = Math.floor(Date.now() / 1000);
    const authorizationBody = {
      schema: "pirate.owner-publishing-authorization/1",
      communityId: configuration.communityId,
      ownerWallet: publisher.address.toLowerCase(),
      policy: configuration.policies.admission,
      validFrom: now - 60,
      expiresAt: now + 3600,
    };
    const ownerAuthorization = {
      authorization: authorizationBody,
      signature: await ownerController.signMessage({
        message: { raw: hashJson(authorizationBody) as `0x${string}` },
      }),
    };
    const signIn = async (account: typeof publisher) => {
      const challenge = await loginChallenge(
          community.db,
          context,
          account.address,
        ),
        login = await loginVerify(
          community.db,
          context,
          challenge.id,
          await account.signMessage({ message: challenge.message }),
          verifyLoginOffline,
        );
      return {
        cookie: login.cookie.split(";")[0]!,
        "x-csrf-token": login.csrf,
        origin: context.origin,
      };
    };
    const ownerHeaders = { ...await signIn(publisher), "x-live-capture": crypto.randomUUID() },
      learnerHeaders = await signIn(learner);
    const authority = async () => ({
      config: configuration,
      ports: { ownerAuthorization, allowLocalDiskFixture: true },
    });
    let hostWallet: string | undefined = publisher.address;
    let clockOffset = 0;
    const call = async (
      path: string,
      method = "GET",
      body?: BodyInit,
      headers: Record<string, string> = {},
    ) => {
      try {
        return await communityLiveApi(
          new Request(context.origin + path, { method, headers, body }),
          { DB: community.db, MEDIA: community.media, LIVE_HOST_WALLET: hostWallet },
          context,
          (value, status = 200) => Response.json(value, { status }),
          authority,
          () => Date.now() + clockOffset,
        );
      } catch (error) {
        if (error instanceof CommunityError)
          return Response.json({ error: error.code }, { status: error.status });
        throw error;
      }
    };
    const createBody = JSON.stringify({
      requestId: "fixture-live-create-1",
      title: "Owner authority live",
    });
    const jsonHeaders = (headers: Record<string, string>) => ({
      ...headers,
      "content-type": "application/json",
    });
    const anonymous = await call("/api/live/setup", "POST", createBody, { origin: context.origin });
    assert.equal(anonymous!.status, 401);
    const learnerResponse = await call(
      "/api/live/setup",
      "POST",
      createBody,
      jsonHeaders(learnerHeaders),
    );
    assert.equal(learnerResponse!.status, 403);
    assert.deepEqual(await learnerResponse!.json(), { error: "live_host_only" });
    // With no designated host, Live is off for everyone, the owner included.
    hostWallet = undefined;
    const unconfigured = await call("/api/live/setup", "POST", createBody, jsonHeaders(ownerHeaders));
    assert.equal(unconfigured!.status, 403);
    assert.deepEqual(await unconfigured!.json(), { error: "live_unavailable" });
    // The host is the designated wallet, not the community owner's role.
    hostWallet = learner.address.toUpperCase().replace("0X", "0x");
    const ownerNotHost = await call("/api/live/setup", "POST", createBody, jsonHeaders(ownerHeaders));
    assert.equal(ownerNotHost!.status, 403);
    assert.deepEqual(await ownerNotHost!.json(), { error: "live_host_only" });
    hostWallet = publisher.address;
    const created = await call(
      "/api/live/setup",
      "POST",
      createBody,
      jsonHeaders(ownerHeaders),
    );
    assert.equal(created!.status, 201);
    const createdBody = await created!.json() as { setup: Record<string, unknown> & { id: string } };
    // Pirate pays for storage: the setup carries no payment state and is ready at once.
    assert.deepEqual(Object.keys(createdBody.setup).sort(),
      ["accountId", "communityId", "createdAtMs", "id", "replayHours", "schema", "title", "updatedAtMs"]);

    const started = await call(
      `/api/live/setup/${createdBody.setup.id}/go-live`,
      "POST",
      undefined,
      ownerHeaders,
    );
    assert.equal(started!.status, 201);
    const startedBody = await started!.json() as {
      broadcast: { id: string; postId: string; state: string };
    };
    assert.equal(startedBody.broadcast.state, "live");
    const upload = async (path: string, text: string) => {
      const bytes = new TextEncoder().encode(text);
      const response = await call(
        `/api/live/broadcast/${startedBody.broadcast.id}/file/${path}`,
        "PUT",
        bytes,
        {
          ...ownerHeaders,
          "content-type": "application/octet-stream",
          "content-length": String(bytes.byteLength),
        },
      );
      assert.equal(response!.status, 201);
    };
    const chatPost = startedBody.broadcast.postId;
    const chatPath = "/api/live-chat/" + chatPost;
    const first = { requestId: crypto.randomUUID(), text: "One more song?" };
    function sendChat(headers: Record<string, string>, message = first, path = chatPath) {
      return call(path, "POST", JSON.stringify(message), jsonHeaders(headers));
    }
    const withChat = (cursor = "start", path = "/api/public/live/" + chatPost) =>
      call(path, "GET", undefined, { "x-live-chat": cursor });
    assert.equal((await sendChat(learnerHeaders))!.status, 404);
    await upload("init.m4s", "fixture-init");
    assert.equal((await call(`/api/public/live/${startedBody.broadcast.postId}`))!.status, 404);
    assert.deepEqual(await liveFeedPosts(community.db, community.media, configuration.communityId), []);
    await upload("segment-1.m4s", "fixture-cmaf-segment");
    assert.equal((await call(`/api/public/live/${startedBody.broadcast.postId}`))!.status, 404);
    assert.deepEqual(await liveFeedPosts(community.db, community.media, configuration.communityId), []);
    await upload("live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n');
    const publicLive = await call(`/api/public/live/${startedBody.broadcast.postId}`);
    assert.equal(publicLive!.status, 200);
    assert.equal(
      (await publicLive!.json() as { broadcast: { state: string } }).broadcast.state,
      "live",
    );
    type Chat = import("../packages/community/live-chat.ts").LiveChatUpdate;
    const liveMeta = (await (await withChat())!.json()) as { broadcast: { slug: string }; chat: Chat };
    assert.deepEqual(liveMeta.chat.messages, []);
    assert.equal((await sendChat({ origin: context.origin }))!.status, 401);
    assert.equal((await sendChat({ ...learnerHeaders, "x-csrf-token": "expired" }))!.status, 403);
    assert.equal((await sendChat({ ...learnerHeaders, origin: "https://other.invalid" }))!.status, 403);
    assert.equal((await sendChat(learnerHeaders, { ...first, text: " ".repeat(3) }))!.status, 400);
    assert.equal((await sendChat(learnerHeaders, { ...first, text: "x".repeat(201) }))!.status, 400);
    assert.equal((await call(chatPath, "POST", JSON.stringify({ ...first, isHost: true }), jsonHeaders(learnerHeaders)))!.status, 400);
    const readChat = async (after: string) => ((await (await withChat(after,
      "/api/public/live-post/" + liveMeta.broadcast.slug))!.json()) as { chat: Chat }).chat;
    const profiles = {
      db: community.db, context, freshController: async () => publisher.address,
      publicPosts: async () => { throw new Error("No feed needed"); },
    };
    const profile = await communityProfilesApi(new Request(context.origin + "/api/profile/owner", {
      method: "PUT", headers: jsonHeaders(learnerHeaders),
      body: JSON.stringify({ mutationId: crypto.randomUUID(), expectedRevision: 0,
        displayName: "viewer.example", bio: null, avatarRef: null, coverRef: null }),
    }), profiles);
    assert.equal(profile!.status, 200);
    const sends = await Promise.all([sendChat(learnerHeaders), sendChat(learnerHeaders)]);
    for (const sent of sends) assert.equal(sent!.status, 200);
    const visible = await readChat("start");
    assert.equal(visible.messages.length, 1);
    assert.equal(visible.messages[0].isHost, false);
    assert.equal(visible.messages[0].name, "viewer.example");
    assert.equal(visible.messages[0].text, first.text);
    assert.equal((await sendChat(learnerHeaders, { ...first, text: "Changed" }))!.status, 409);
    assert.equal((await sendChat(learnerHeaders, { ...first, requestId: crypto.randomUUID() }))!.status, 429);
    assert.equal((await sendChat(ownerHeaders, { ...first, text: "Yes" }))!.status, 200);
    const delta = await readChat(visible.cursor);
    assert.equal(delta.reset, false);
    assert.deepEqual(delta.messages.map(m => [m.text, m.isHost]), [["Yes", true]]);
    assert.deepEqual((await readChat(delta.cursor)).messages, []);
    const all = await readChat("lost-cursor");
    assert.equal(all.reset, true);
    assert.deepEqual(all.messages, [...visible.messages, ...delta.messages]);
    assert.doesNotMatch(JSON.stringify(all), /accountId|wallet|cookie|csrf|requestId|capture/i);
    assert.equal((await sendChat(learnerHeaders, first, "/api/live-chat/0x" + "0".repeat(64)))!.status, 404);
    assert.equal(Object.hasOwn((await (await call("/api/public/live/" + chatPost))!.json()) as object, "chat"), false);
    const retriedStart = await call(
      `/api/live/setup/${createdBody.setup.id}/go-live`,
      "POST",
      undefined,
      ownerHeaders,
    );
    assert.equal(retriedStart!.status, 200);
    const retriedBody = await retriedStart!.json() as { broadcast: { id: string; postId: string } };
    assert.equal(retriedBody.broadcast.id, startedBody.broadcast.id);
    assert.equal(retriedBody.broadcast.postId, startedBody.broadcast.postId);
    assert.equal((await liveFeedPosts(community.db, community.media, configuration.communityId)).length, 1);
    const publicMedia = await call(
      `/api/public/live/${startedBody.broadcast.postId}/segment-1.m4s`,
    );
    assert.equal(publicMedia!.status, 200);
    assert.equal(await publicMedia!.text(), "fixture-cmaf-segment");
    // Two people sending once a second overrun a disconnected viewer's window.
    for (let i = 0; i < 52; i++) {
      clockOffset = (1 + Math.floor(i / 2)) * 1050;
      assert.equal((await sendChat(i % 2 ? ownerHeaders : learnerHeaders,
        { requestId: crypto.randomUUID(), text: String(i) }))!.status, 200);
    }
    const back = await readChat(all.cursor);
    assert.equal(back.reset, true);
    assert.deepEqual(back.messages.map(m => m.text), Array.from({ length: 50 }, (_, i) => String(i + 2)));
    const block = await communityProfilesApi(new Request(
      context.origin + "/api/profile/operator/block/" + visible.messages[0].authorId,
      { method: "POST", headers: jsonHeaders(ownerHeaders), body: JSON.stringify({ blocked: true }) },
    ), profiles);
    assert.equal(block!.status, 200);
    assert.equal((await sendChat(learnerHeaders))!.status, 403);
    const filtered = await readChat(back.cursor);
    assert.equal(filtered.reset, true);
    assert.deepEqual(filtered.messages, back.messages.filter(m => m.isHost));
    clockOffset = 41_000;
    assert.equal((await sendChat(ownerHeaders))!.status, 404);
    assert.equal(Object.hasOwn((await (await withChat())!.json()) as object, "chat"), false);
    clockOffset = 0;
    const ended = await call(
      `/api/live/broadcast/${startedBody.broadcast.id}/end`,
      "POST",
      "{}",
      jsonHeaders(ownerHeaders),
    );
    assert.equal(ended!.status, 200);
    assert.equal(
      (await ended!.json() as { broadcast: { state: string } }).broadcast.state,
      "ended",
    );
    const replay = await call(`/api/public/live/${startedBody.broadcast.postId}`);
    assert.equal(replay!.status, 200);
    assert.equal(
      (await replay!.json() as { broadcast: { state: string } }).broadcast.state,
      "ended",
    );

    assert.equal((await sendChat(ownerHeaders))!.status, 404);
    assert.equal(Object.hasOwn((await (await withChat())!.json()) as object, "chat"), false);
    const failedCreate = await call(
      "/api/live/setup",
      "POST",
      JSON.stringify({ requestId: "fixture-live-create-unplayable", title: "Unplayable live" }),
      jsonHeaders(ownerHeaders),
    );
    assert.equal(failedCreate!.status, 201);
    const failedSetup = (await failedCreate!.json() as { setup: { id: string } }).setup;
    const failedStart = await call(`/api/live/setup/${failedSetup.id}/go-live`, "POST", undefined, ownerHeaders);
    assert.equal(failedStart!.status, 201);
    const failedBroadcast = (await failedStart!.json() as { broadcast: { id: string; postId: string } }).broadcast;
    const failedInit = new TextEncoder().encode("init-only");
    const failedUpload = await call(
      `/api/live/broadcast/${failedBroadcast.id}/file/init.m4s`,
      "PUT",
      failedInit,
      { ...ownerHeaders, "content-type": "application/octet-stream", "content-length": String(failedInit.byteLength) },
    );
    assert.equal(failedUpload!.status, 201);
    const failedEnd = await call(`/api/live/broadcast/${failedBroadcast.id}/end`, "POST", "{}", jsonHeaders(ownerHeaders));
    assert.equal(failedEnd!.status, 200);
    assert.equal((await call(`/api/public/live/${failedBroadcast.postId}`))!.status, 404);
    const visiblePosts = await liveFeedPosts(community.db, community.media, configuration.communityId);
    assert.equal(visiblePosts.length, 1);
    assert.equal(visiblePosts[0]!.postId, startedBody.broadcast.postId);
    const artifact = {
      schema: "pirate.live-admission-integration/1",
      admittedPostId: startedBody.broadcast.postId,
      chatOrder: all.messages.map(m => m.id),
      retriedSameBroadcast: retriedBody.broadcast.id === startedBody.broadcast.id,
      retriedSamePost: retriedBody.broadcast.postId === startedBody.broadcast.postId,
      visiblePostIds: visiblePosts.map((row) => row.postId),
      unplayablePostId: failedBroadcast.postId,
      unplayablePublicStatus: 404,
    };
    await mkdir(".local/live-broadcast-product-20261128", { recursive: true });
    await writeFile(
      ".local/live-broadcast-product-20261128/live-admission-integration.json",
      JSON.stringify(artifact, null, 2),
    );
  } finally {
    await community.dispose();
  }
});

test("Swarm transport publishes ordered immutable media and serves the feed playlist through the same post", async () => {
  const uploads = new Map<string, Buffer>(), socChunks = new Map<string, Buffer>(), feeds = new Map<string, { payload: Buffer; index: number }>(), requests: string[] = [];
  const bee = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://bee.fixture"), body = Buffer.concat(chunks);
      requests.push(`${request.method} ${url.pathname}`);
      if (request.method === "POST" && url.pathname === "/bzz") {
        const reference = createHash("sha256").update(body).digest("hex");
        uploads.set(reference, body);
        response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ reference }));
        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/bzz/")) {
        const data = uploads.get(url.pathname.split("/")[2]!);
        response.writeHead(data ? 200 : 404, { "content-type": "application/octet-stream" }).end(data);
        return;
      }
      if (request.method === "POST" && url.pathname.startsWith("/soc/")) {
        const owner = url.pathname.split("/")[2]!, identifier = url.pathname.split("/")[3]!,
          signature = (url.searchParams.get("sig") ?? "").replace(/^0x/, "");
        const prior = feeds.get(owner), index = prior ? prior.index + 1 : 0;
        feeds.set(owner, { payload: body.subarray(8), index });
        if (/^[0-9a-fA-F]{64}$/.test(identifier) && /^[0-9a-fA-F]{40}$/.test(owner) && /^[0-9a-fA-F]{130}$/.test(signature)) {
          const address = keccak256(`0x${identifier}${owner}` as Hex).slice(2);
          socChunks.set(address, Buffer.concat([Buffer.from(identifier, "hex"), Buffer.from(signature, "hex"), body]));
        }
        response.writeHead(201, { "content-type": "application/json" })
          .end(JSON.stringify({ reference: createHash("sha256").update(body).digest("hex") }));
        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/chunks/")) {
        const data = socChunks.get(url.pathname.split("/")[2]!);
        response.writeHead(data ? 200 : 404, { "content-type": "application/octet-stream" }).end(data);
        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/feeds/")) {
        const feed = feeds.get(url.pathname.split("/")[2]!);
        if (!feed) {
          response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: "not found", code: 404 }));
          return;
        }
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "swarm-feed-index": feed.index.toString(16).padStart(16, "0"),
          "swarm-feed-index-next": (feed.index + 1).toString(16).padStart(16, "0"),
        }).end(feed.payload);
        return;
      }
      response.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => bee.listen(0, "127.0.0.1", resolve));
  const community = await communityRuntime();
  let liveTransport: ReturnType<typeof createSwarmLiveTransport> | undefined;
  try {
    const configuration = validateConfig({
      ...baselineConfiguration,
      controller: ownerController.address.toLowerCase(),
      policies: {
        ...baselineConfiguration.policies,
        admission: { version: UNREGISTERED_OWNER_POLICY_VERSION, sha256: UNREGISTERED_OWNER_POLICY_HASH },
      },
    });
    const context = { communityId: configuration.communityId, origin: configuration.app.origin };
    const now = Math.floor(Date.now() / 1000), authorizationBody = {
      schema: "pirate.owner-publishing-authorization/1",
      communityId: configuration.communityId,
      ownerWallet: publisher.address.toLowerCase(),
      policy: configuration.policies.admission,
      validFrom: now - 60,
      expiresAt: now + 3600,
    };
    const ownerAuthorization = {
      authorization: authorizationBody,
      signature: await ownerController.signMessage({ message: { raw: hashJson(authorizationBody) as `0x${string}` } }),
    };
    const challenge = await loginChallenge(community.db, context, publisher.address);
    const login = await loginVerify(
      community.db, context, challenge.id,
      await publisher.signMessage({ message: challenge.message }), verifyLoginOffline,
    );
    const ownerHeaders = {
      cookie: login.cookie.split(";")[0]!,
      "x-csrf-token": login.csrf,
      origin: context.origin,
      "x-live-capture": crypto.randomUUID(),
    };
    const swarmEnv = {
      LIVE_HOST_WALLET: publisher.address,
      LIVE_SWARM_NODE_URL: `http://127.0.0.1:${(bee.address() as { port: number }).port}`,
      LIVE_SWARM_GATEWAY_URL: "https://gateway.fixture",
      LIVE_SWARM_POSTAGE_BATCH_ID: "22".repeat(32),
      LIVE_SWARM_FEED_PRIVATE_KEY: "11".repeat(32),
    };
    const swarm = swarmConfiguration(swarmEnv)!;
    liveTransport = createSwarmLiveTransport(community.db, community.media, swarm);
    const authority = async () => ({ config: configuration, ports: { ownerAuthorization, liveTransport } });
    const call = async (path: string, method = "GET", body?: BodyInit, headers: Record<string, string> = {}) => {
      try {
        return await communityLiveApi(
          new Request(context.origin + path, { method, headers, body }),
          { DB: community.db, MEDIA: community.media, ...swarmEnv }, context,
          (value, status = 200) => Response.json(value, { status }), authority,
        );
      } catch (error) {
        if (error instanceof CommunityError) return Response.json({ error: error.code }, { status: error.status });
        throw error;
      }
    };
    const jsonHeaders = { ...ownerHeaders, "content-type": "application/json" };
    const created = await call("/api/live/setup", "POST", JSON.stringify({ requestId: "fixture-live-swarm-1", title: "Swarm ordered live" }), jsonHeaders);
    assert.equal(created!.status, 201);
    const setup = (await created!.json() as { setup: { id: string } }).setup;
    const started = await call(`/api/live/setup/${setup.id}/go-live`, "POST", undefined, ownerHeaders);
    assert.equal(started!.status, 201);
    const broadcast = (await started!.json() as { broadcast: { id: string; postId: string } }).broadcast;
    const upload = async (path: string, body: string) => {
      const bytes = new TextEncoder().encode(body);
      const response = await call(`/api/live/broadcast/${broadcast.id}/file/${path}`, "PUT", bytes, {
        ...ownerHeaders, "content-type": "application/octet-stream", "content-length": String(bytes.byteLength),
      });
      assert.equal(response!.status, 201);
    };
    assert.equal((await call(`/api/public/live/${broadcast.postId}`))!.status, 404);
    await upload("init.m4s", "fixture-init");
    await upload("segment-1.m4s", "fixture-segment");
    assert.equal((await call(`/api/public/live/${broadcast.postId}`))!.status, 404);
    await upload("live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n');
    let admitted = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      await call(`/api/live/broadcast/${broadcast.id}`, "GET", undefined, ownerHeaders);
      admitted = (await call(`/api/public/live/${broadcast.postId}`))!.status === 200;
      if (admitted) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(admitted, true, "first confirmed playable playlist must admit the post");
    await upload("live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n#EXT-X-ENDLIST\n');
    const retried = await call(`/api/live/setup/${setup.id}/go-live`, "POST", undefined, ownerHeaders);
    assert.equal(retried!.status, 200);
    const retriedBody = await retried!.json() as { broadcast: { id: string; postId: string } };
    assert.equal(retriedBody.broadcast.id, broadcast.id);
    assert.equal(retriedBody.broadcast.postId, broadcast.postId);
    const ended = await call(`/api/live/broadcast/${broadcast.id}/end`, "POST", "{}", jsonHeaders);
    assert.equal(ended!.status, 200);
    const endedBody = await ended!.json() as { broadcast: { publication?: Record<string, number | string> } };
    assert.equal(endedBody.broadcast.publication?.mode, "swarm");
    assert.equal(endedBody.broadcast.publication?.confirmedFiles, 2);
    assert.equal(endedBody.broadcast.publication?.confirmedPlaylistUpdates, 2);
    assert.equal(endedBody.broadcast.publication?.failedFiles, 0);
    const playlistResponse = await call(`/api/public/live/${broadcast.postId}/live.m3u8`);
    assert.equal(playlistResponse!.status, 200);
    const playlist = await playlistResponse!.text();
    assert.match(playlist, /#EXT-X-MAP:URI="https:\/\/gateway\.fixture\/bzz\/[0-9a-f]{64}\/"/);
    assert.match(playlist, /\nhttps:\/\/gateway\.fixture\/bzz\/[0-9a-f]{64}\/\n/);
    assert.ok(!playlist.includes("\nsegment-1.m4s"));
    const mediaResponse = await call(`/api/public/live/${broadcast.postId}/segment-1.m4s`);
    assert.equal(mediaResponse!.status, 200);
    assert.equal(await mediaResponse!.text(), "fixture-segment");
    const firstFeedWrite = requests.findIndex((row) => row.startsWith("POST /soc/"));
    const mediaWrites = requests.map((row, index) => ({ row, index })).filter(({ row }) => row === "POST /bzz").map(({ index }) => index);
    assert.equal(mediaWrites.length, 2);
    assert.ok(firstFeedWrite > Math.max(...mediaWrites), "feed update must wait for prior segment uploads");
    const artifact = {
      schema: "pirate.live-swarm-transport-integration/1",
      playlist,
      publication: endedBody.broadcast.publication,
      requests,
    };
    const directory = ".local/live-broadcast-product-20261128";
    await mkdir(directory, { recursive: true });
    await writeFile(`${directory}/swarm-transport-integration.json`, JSON.stringify(artifact, null, 2));
  } finally {
    liveTransport?.close();
    await community.dispose();
    bee.closeAllConnections();
    await new Promise<void>((resolve) => bee.close(() => resolve()));
  }
});

/** The slot that holds this payload. A chunk has a 32-byte id, a 65-byte signature and an 8-byte span first. */
function slotOf(fixture: SwarmFixtureControls, payload: Buffer) {
  const found = [...fixture.slots].find(([, chunk]) => chunk.subarray(105).equals(payload));
  assert.ok(found, "no slot holds this payload");
  return found;
}
interface SwarmFixtureControls {
  readonly port: number;
  readonly uploads: Map<string, Buffer>;
  /** Applies to searches and to reads of one slot, as does stallNextFeedRead. */
  failFeedReads(count: number): void;
  staleNextFeedRead(mode: "missing" | "old"): void;
  failSlotReads(value: boolean): void;
  stallNextFeedRead(): void;
  failNextMediaRead(mode: "stall" | "gateway"): void;
  holdNextAcknowledgement(): void;
  readonly requests: string[];
  readonly requestEvents: Array<Record<string, unknown>>;
  readonly feeds: Map<string, { payload: Buffer; index: number }>;
  readonly slots: Map<string, Buffer>;
  setFailSoc(value: boolean): void;
  holdSoc(value: boolean): void;
  releaseHeldSoc(): void;
  holdBzz(value: boolean): void;
  releaseBzz(name: string): void;
  loseBzzAck(name: string): void;
  dropHeldSoc(): void;
  acceptHeldSocAndLoseAck(): void;
  close(): Promise<void>;
}
async function startSwarmFixture(
  readDelayMs?: (path: string) => number,
  onPostage?: (path: string, batch: string | string[] | undefined) => void,
): Promise<SwarmFixtureControls> {
  let failedReads = 0, stallRead = false, holdAck = false, failSlots = false;
  let staleRead: "missing" | "old" | undefined;
  let mediaFailure: "stall" | "gateway" | undefined;
  const uploads = new Map<string, Buffer>(), socChunks = new Map<string, Buffer>(),
    feeds = new Map<string, { payload: Buffer; index: number }>(), requests: string[] = [],
    requestEvents: Array<Record<string, unknown>> = [];
  let failSoc = false, holdSoc = false, holdBzzUploads = false, loseAcceptedSoc = false;
  const held: Array<() => void> = [], heldBzz: Array<{ name: string; release: () => void }> = [], lostBzzNames = new Set<string>();
  const writeSoc = (url: URL, body: Buffer, response: http.ServerResponse) => {
    const owner = url.pathname.split("/")[2]!, identifier = url.pathname.split("/")[3]!,
      signature = (url.searchParams.get("sig") ?? "").replace(/^0x/, "");
    const prior = feeds.get(owner), index = prior ? prior.index + 1 : 0;
    feeds.set(owner, { payload: body.subarray(8), index });
    if (/^[0-9a-fA-F]{64}$/.test(identifier) && /^[0-9a-fA-F]{40}$/.test(owner) && /^[0-9a-fA-F]{130}$/.test(signature)) {
      const address = keccak256(`0x${identifier}${owner}` as Hex).slice(2);
      socChunks.set(address, Buffer.concat([Buffer.from(identifier, "hex"), Buffer.from(signature, "hex"), body]));
    }
    return () => {
      requestEvents.push({
        type: "acknowledgement", atMs: Date.now(), method: "POST", path: url.pathname,
        bytes: body.byteLength, feedIndex: index,
      });
      response.writeHead(201, { "content-type": "application/json" })
        .end(JSON.stringify({ reference: createHash("sha256").update(body).digest("hex") }));
    };
  };
  const bee = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      void (async () => {
        const url = new URL(request.url ?? "/", "http://bee.fixture"), body = Buffer.concat(chunks);
        requests.push(`${request.method} ${url.pathname}`);
        if (request.method === "POST") onPostage?.(url.pathname, request.headers["swarm-postage-batch-id"]);
        requestEvents.push({
          type: "request", atMs: Date.now(), method: request.method, path: url.pathname,
          name: url.searchParams.get("name") ?? undefined, bytes: body.byteLength,
        });
        if (request.method === "GET" && readDelayMs) {
          const delay = readDelayMs(url.pathname);
          if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
          if (response.destroyed) return;
        }
        if (request.method === "POST" && url.pathname === "/bzz") {
          if (holdBzzUploads) await new Promise<void>((resolve) => heldBzz.push({ name: url.searchParams.get("name") ?? "", release: resolve }));
          const reference = createHash("sha256").update(body).digest("hex");
          uploads.set(reference, body);
          requestEvents.push({
            type: "acknowledgement", atMs: Date.now(), method: request.method, path: url.pathname,
            name: url.searchParams.get("name") ?? undefined, bytes: body.byteLength, reference,
          });
          const lose = lostBzzNames.delete(url.searchParams.get("name") ?? "");
          if (lose) response.destroy();
          else response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ reference }));
          return;
        }
        if (request.method === "GET" && url.pathname.startsWith("/bzz/")) {
          const reference = url.pathname.split("/")[2]!, data = uploads.get(reference);
          const failure = mediaFailure;
          mediaFailure = undefined;
          requestEvents.push({
            type: "public-fetch", atMs: Date.now(), method: request.method, path: url.pathname,
            reference, status: failure === "gateway" ? 502 : data ? 200 : 404, bytes: data?.byteLength ?? 0,
          });
          if (failure === "gateway") {
            response.writeHead(502).end();
            return;
          }
          if (failure === "stall" && data) {
            response.writeHead(200, { "content-type": "application/octet-stream" });
            response.write(data.subarray(0, 1));
            const timer = setTimeout(() => response.end(data.subarray(1)), 7_000);
            response.once("close", () => clearTimeout(timer));
            return;
          }
          response.writeHead(data ? 200 : 404, { "content-type": "application/octet-stream" }).end(data);
          return;
        }
        if (request.method === "POST" && url.pathname.startsWith("/soc/")) {
          if (holdSoc) await new Promise<void>((resolve) => held.push(resolve));
          if (failSoc) {
            response.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ message: "fixture SOC failure", code: 500 }));
            return;
          }
          const send = writeSoc(url, body, response), lose = loseAcceptedSoc;
          loseAcceptedSoc = false;
          if (lose) response.destroy();
          else if (holdAck) {
            holdAck = false;
            held.push(send);
          } else send();
          return;
        }
        if (request.method === "GET" && /^\/(feeds|chunks)\//.test(url.pathname)) {
          if (stallRead) {
            stallRead = false;
            const timer = setTimeout(() => response.writeHead(504).end(), 7_000);
            response.once("close", () => clearTimeout(timer));
            return;
          }
          if (failedReads > 0) {
            failedReads--;
            response.writeHead(503).end();
            return;
          }
        }
        if (request.method === "GET" && url.pathname.startsWith("/chunks/")) {
          if (failSlots) {
            response.writeHead(503).end();
            return;
          }
          const data = socChunks.get(url.pathname.split("/")[2]!);
          response.writeHead(data ? 200 : 404, { "content-type": "application/octet-stream" }).end(data);
          return;
        }
        if (request.method === "GET" && url.pathname.startsWith("/feeds/")) {
          const latest = feeds.get(url.pathname.split("/")[2]!), stale = staleRead;
          staleRead = undefined;
          const feed = stale === "missing" ? undefined : stale === "old" && latest ? { ...latest, index: 0 } : latest;
          if (!feed) {
            response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: "not found", code: 404 }));
            return;
          }
          response.writeHead(200, {
            "content-type": "application/octet-stream",
            "swarm-feed-index": feed.index.toString(16).padStart(16, "0"),
            "swarm-feed-index-next": (feed.index + 1).toString(16).padStart(16, "0"),
          }).end(feed.payload);
          return;
        }
        response.writeHead(404).end();
      })().catch(() => {
        if (!response.writableEnded) response.writeHead(500).end();
      });
    });
  });
  await new Promise<void>((resolve) => bee.listen(0, "127.0.0.1", resolve));
  return {
    port: (bee.address() as { port: number }).port,
    requests,
    requestEvents,
    feeds,
    slots: socChunks,
    uploads,
    failFeedReads(count) { failedReads = count; },
    staleNextFeedRead(mode) { staleRead = mode; },
    failSlotReads(value) { failSlots = value; },
    stallNextFeedRead() { stallRead = true; },
    failNextMediaRead(mode) { mediaFailure = mode; },
    holdNextAcknowledgement() { holdAck = true; },
    setFailSoc(value) { failSoc = value; },
    holdSoc(value) { holdSoc = value; },
    releaseHeldSoc() {
      holdSoc = false;
      while (held.length) held.shift()!();
    },
    holdBzz(value) {
      holdBzzUploads = value;
      if (!value) while (heldBzz.length) heldBzz.shift()!.release();
    },
    releaseBzz(name) {
      const index = heldBzz.findIndex((entry) => entry.name === name);
      assert.notEqual(index, -1, "missing held upload " + name);
      heldBzz.splice(index, 1)[0]!.release();
    },
    loseBzzAck(name: string) { lostBzzNames.add(name); },
    dropHeldSoc() {
      failSoc = true;
      holdSoc = false;
      while (held.length) held.shift()!();
    },
    acceptHeldSocAndLoseAck() {
      loseAcceptedSoc = true;
      holdSoc = false;
      while (held.length) held.shift()!();
    },
    async close() {
      holdSoc = false;
      holdBzzUploads = false;
      while (held.length) held.shift()!();
      while (heldBzz.length) heldBzz.shift()!.release();
      bee.closeAllConnections();
      await new Promise<void>((resolve) => bee.close(() => resolve()));
    },
  };
}
async function waitFor(condition: () => boolean | Promise<boolean>, message: string) {
  const deadline = Date.now() + 5_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
async function swarmServiceHarness(
  fixture: SwarmFixtureControls,
  afterStorage?: (operation: "get" | "put", key: string) => Promise<void>,
  transportDatabase: (db: D1Database) => D1Database = (db) => db,
) {
  const community = await communityRuntime();
  const configuration = validateConfig({
    ...baselineConfiguration,
    controller: ownerController.address.toLowerCase(),
    policies: {
      ...baselineConfiguration.policies,
      admission: { version: UNREGISTERED_OWNER_POLICY_VERSION, sha256: UNREGISTERED_OWNER_POLICY_HASH },
    },
  });
  const context = { communityId: configuration.communityId, origin: configuration.app.origin };
  const now = Math.floor(Date.now() / 1000), authorizationBody = {
    schema: "pirate.owner-publishing-authorization/1",
    communityId: configuration.communityId,
    ownerWallet: publisher.address.toLowerCase(),
    policy: configuration.policies.admission,
    validFrom: now - 60,
    expiresAt: now + 3600,
  };
  const ownerAuthorization = {
    authorization: authorizationBody,
    signature: await ownerController.signMessage({ message: { raw: hashJson(authorizationBody) as `0x${string}` } }),
  };
  const challenge = await loginChallenge(community.db, context, publisher.address);
  const login = await loginVerify(
    community.db, context, challenge.id,
    await publisher.signMessage({ message: challenge.message }), verifyLoginOffline,
  );
  const accountHeaders = {
    cookie: login.cookie.split(";")[0]!,
    "x-csrf-token": login.csrf,
    origin: context.origin,
  };
  /** As the host's page sends them. */
  const ownerHeaders = { ...accountHeaders, "x-live-capture": crypto.randomUUID() };
  const swarmEnv = {
    LIVE_HOST_WALLET: publisher.address,
    LIVE_SWARM_NODE_URL: `http://127.0.0.1:${fixture.port}`,
    LIVE_SWARM_GATEWAY_URL: "https://gateway.fixture",
    LIVE_SWARM_POSTAGE_BATCH_ID: "22".repeat(32),
    LIVE_SWARM_FEED_PRIVATE_KEY: "11".repeat(32),
  };
  const swarm = swarmConfiguration(swarmEnv)!;
  const bucket = afterStorage ? new Proxy(community.media, {
    get(target, prop) {
      if (prop === "put") return async (...args: Parameters<typeof target.put>) => {
        const result = await target.put(...args);
        await afterStorage("put", args[0]);
        return result;
      };
      if (prop === "get") return async (...args: Parameters<typeof target.get>) => {
        const result = await target.get(...args);
        await afterStorage("get", args[0]);
        return result;
      };
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) : community.media;
  // What the server says about its disk. Without a number it does not say.
  let room: number | undefined;
  const pinService = { fetch: async () => room === undefined ? new Response(null, { status: 503 }) : Response.json({ bytes: room }) };
  let liveTransport = createSwarmLiveTransport(transportDatabase(community.db), bucket, swarm), transportEnabled = true, allowLocalDiskFixture = false;
  const authority = async () => ({
    config: configuration,
    ports: {
      ownerAuthorization,
      liveTransport: transportEnabled ? liveTransport : undefined,
      ...(allowLocalDiskFixture ? { allowLocalDiskFixture: true } : {}),
    },
  });
  let returnHeld = false;
  const upgradeHold = plansFolder(name => returnHeld ? returnFiles({ schema: "pirate.community-return-hold/1",
    copySha256: "a".repeat(64), returnId: "b".repeat(64) })(name) : undefined);
  const call = async (path: string, method = "GET", body?: BodyInit, headers: Record<string, string> = {}) => {
    try {
      return await communityLiveApi(
        new Request(context.origin + path, { method, headers, body, duplex: "half" } as RequestInit),
        { DB: community.db, MEDIA: community.media, COMMUNITY_PIN_SERVICE: pinService, ...swarmEnv, UPGRADE_HOLD: upgradeHold }, context,
        (value, status = 200) => Response.json(value, { status }), authority,
      );
    } catch (error) {
      if (error instanceof CommunityError) return Response.json({ error: error.code }, { status: error.status });
      throw error;
    }
  };
  const createSetup = async (requestId: string) => {
    const jsonHeaders = { ...ownerHeaders, "content-type": "application/json" };
    const created = await call("/api/live/setup", "POST", JSON.stringify({ requestId, title: "Swarm recovery live" }), jsonHeaders);
    assert.equal(created!.status, 201);
    const setup = (await created!.json() as { setup: { id: string } }).setup;
    return setup;
  };
  const startBroadcast = async (requestId: string) => {
    const setup = await createSetup(requestId);
    const started = await call(`/api/live/setup/${setup.id}/go-live`, "POST", undefined, ownerHeaders);
    assert.equal(started!.status, 201);
    return (await started!.json() as { broadcast: { id: string; postId: string } }).broadcast;
  };
  const upload = async (broadcast: { id: string }, path: string, body: string, captureCompletedAtMs?: number) => {
    const bytes = new TextEncoder().encode(body);
    const response = await call(`/api/live/broadcast/${broadcast.id}/file/${path}`, "PUT", bytes, {
      ...ownerHeaders, "content-type": "application/octet-stream", "content-length": String(bytes.byteLength),
      ...(captureCompletedAtMs ? { "x-live-capture-completed-at-ms": String(captureCompletedAtMs) } : {}),
    });
    assert.equal(response!.status, 201);
  };
  const end = async (broadcast: { id: string }) => call(
    `/api/live/broadcast/${broadcast.id}/end`, "POST", "{}",
    { ...ownerHeaders, "content-type": "application/json" },
  );
  return {
    community, configuration, swarm, swarmEnv, authority, call, createSetup, startBroadcast, upload, end, ownerHeaders, accountHeaders,
    holdReturn(held: boolean) { returnHeld = held; },
    replaceTransport() {
      liveTransport.close();
      liveTransport = createSwarmLiveTransport(community.db, community.media, swarm);
    },
    closeTransport() {
      liveTransport.close();
    },
    setRoom(value?: number) {
      room = value;
    },
    setTransportEnabled(value: boolean) {
      transportEnabled = value;
    },
    setAllowLocalDiskFixture(value: boolean) {
      allowLocalDiskFixture = value;
    },
  };
}

test("paid host start requires fresh matching authority even after a lost reply", async (t) => {
  const writes: Array<{ path: string; batch: unknown }> = [];
  const fixture = await startSwarmFixture(undefined, (path, batch) => writes.push({ path, batch }));
  const h = await swarmServiceHarness(fixture);
  const { LIVE_SWARM_POSTAGE_BATCH_ID: fixedBatch, ...settings } = h.swarmEnv;
  const owner = "0x" + "ba".repeat(20);
  const env = { DB: h.community.db, MEDIA: h.community.media, ...settings, LIVE_PAID_OWNER: owner };
  const { communityId, app: { origin } } = h.configuration;
  const config = publicationConfiguration(env);
  assert.ok(config && "paidOwner" in config);
  let writer = createSwarmLiveTransport(env.DB, env.MEDIA, config, { recoverOnStart: false });
  try {
    const headers = { ...h.ownerHeaders, "x-live-capture": crypto.randomUUID() };
    const authority = async () => ({ config: h.configuration, ports: { liveTransport: writer } });
    type Purchase = NonNullable<Awaited<ReturnType<LiveStartAdmission["read"]>>>;
    let evidence: LiveStartAdmission["read"] = async () => null;
    const reader: LiveStartAdmission = { owner, read: (binding) => evidence(binding) };
    const call = async (path: string, options: {
      method?: string; body?: string; headers?: Record<string, string>; missingReader?: boolean;
      fixedWriter?: boolean; loseReply?: boolean; host?: string;
    } = {}) => {
      try {
        const response = await communityLiveApi(new Request(origin + path, {
          method: options.method ?? "POST", body: options.body, headers: options.headers ?? headers,
        }), options.host ? { ...env, LIVE_HOST_WALLET: options.host } : env, { communityId, origin },
        (value, status = 200) => {
          if (options.loseReply) throw new Error("lost start reply");
          return Response.json(value, { status });
        }, options.fixedWriter ? h.authority : authority, Date.now, options.missingReader ? undefined : reader);
        assert.ok(response);
        return response;
      } catch (error) {
        if (error instanceof CommunityError) return Response.json({ error: error.code }, { status: error.status });
        throw error;
      }
    };
    const create = async (requestId: string, status = 201) => {
      const response = await call("/api/live/setup", {
        body: JSON.stringify({ requestId, title: "Paid start" }),
        headers: { ...h.ownerHeaders, "content-type": "application/json" },
      });
      assert.equal(response.status, status);
      return (await response.json() as { setup: { id: string; accountId: string } }).setup;
    };
    const setup = await create("paid-host-integration-first");
    assert.equal((await create("paid-host-integration-first", 200)).id, setup.id);
    const path = "/api/live/setup/" + setup.id + "/go-live";
    const order = ("0x" + "ab".repeat(32)) as Hex;
    const payer = learner.address.toLowerCase() as Hex;
    const batch = keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [payer, order]));
    const otherTx = "0x" + "ce".repeat(32);
    // Synthetic output of the trusted server reader. No HTTP input supplies these fields.
    function purchase(target = setup): Purchase {
      const now = Date.now();
      return {
        community: communityId, setup: keccak256(toHex(JSON.stringify([communityId, target.id]))),
        accountId: target.accountId, hostWallet: publisher.address.toLowerCase(), owner, payer, order,
        chainId: 100, finalized: true, total: "2097152", tx: "0x" + "cd".repeat(32), batch,
        verifiedAt: now, observedAt: now, fundedUntilMs: now + 604_800_000,
      };
    }
    const rows = async () => (await env.DB.prepare(
      "SELECT broadcast_id,post_id,admission_state,revision,broadcast_json FROM live_broadcasts WHERE community_id=?",
    ).bind(communityId).all<{ broadcast_id: string; post_id: string; admission_state: string;
      revision: number; broadcast_json: string }>()).results;

    await t.test("a fixed-batch setup cannot change payment modes", async () => {
      const previous = await h.createSetup("paid-host-before-selection");
      const fixedPath = "/api/live/setup/" + previous.id;
      let reads = 0;
      evidence = async () => { reads++; return null; };
      try {
        const lookup = await call(fixedPath, { method: "GET", headers: h.ownerHeaders });
        const start = await call(fixedPath + "/go-live");
        assert.deepEqual([lookup.status, start.status, reads], [409, 409, 0]);
        assert.deepEqual(await rows(), []);
      } finally { evidence = async () => null; }
    });
    await t.test("an empty request stream reaches payment verification and any supplied bytes are refused", async () => {
      let reads = 0;
      evidence = async () => { reads++; return null; };
      try {
        for (const body of [" ", "{}", "\u0000"]) {
          assert.equal((await call(path, { body })).status, 400);
        }
        assert.equal(reads, 0);
        const empty = await call(path, { body: "" });
        assert.equal(empty.status, 409);
        assert.deepEqual(await empty.json(), { error: "live_purchase_required" });
        assert.equal(reads, 1);
        assert.deepEqual(await rows(), []);
      } finally { evidence = async () => null; }
    });
    await t.test("absent payment, client evidence and wrong host or writer leave no broadcast", async () => {
      assert.equal((await call(path, { missingReader: true })).status, 503);
      assert.equal((await call(path, { fixedWriter: true })).status, 409);
      assert.equal((await call(path, { host: payer })).status, 403);
      assert.equal((await call(path, { body: JSON.stringify(purchase()) })).status, 400);
      assert.equal((await call(path)).status, 409);
      evidence = async () => { throw new Error("unavailable observer"); };
      assert.deepEqual(await (await call(path)).json(), { error: "live_purchase_required" });
      evidence = async () => purchase();
      assert.equal((await call(path, { headers: h.accountHeaders })).status, 409);
      assert.deepEqual(await rows(), []);
    });
    await t.test("unfinalized, stale, expired and conflicting reads cannot consume a setup", async () => {
      for (const change of [
        { finalized: false }, { observedAt: Date.now() - 60_001 }, { verifiedAt: Date.now() - 60_001 },
        { fundedUntilMs: Date.now() }, { accountId: "another_account" }, { batch: "0x" + fixedBatch },
      ]) {
        evidence = async () => ({ ...purchase(), ...change });
        assert.deepEqual(await (await call(path)).json(), { error: "live_purchase_required" });
      }
      let first = true;
      evidence = async () => {
        if (!first) return { ...purchase(), tx: otherTx };
        first = false;
        return purchase();
      };
      assert.equal((await call(path)).status, 409);
      assert.deepEqual(await rows(), []);
      assert.deepEqual(writes, []);
    });
    evidence = async () => purchase();
    await assert.rejects(call(path, { loseReply: true }), /lost start reply/);
    const before = await rows();
    assert.equal(before.length, 1);
    const winner = before[0]!;
    assert.equal(winner.admission_state, "preparing");
    assert.equal((await h.call("/api/public/live/" + winner.post_id))!.status, 404);
    writer.close();
    writer = createSwarmLiveTransport(env.DB, env.MEDIA, config, { recoverOnStart: false });
    await t.test("only the original capture and purchase recover the committed reply without renewal", async () => {
      evidence = async () => null;
      assert.equal((await call(path)).status, 409);
      evidence = async () => ({ ...purchase(), tx: otherTx });
      assert.equal((await call(path)).status, 409);
      evidence = async () => purchase();
      const changed = await call(path, { headers: { ...headers, "x-live-capture": crypto.randomUUID() } });
      assert.deepEqual(await changed.json(), { error: "live_capture_changed" });
      const retry = await call(path);
      assert.equal(retry.status, 200);
      const { broadcast } = await retry.json() as { broadcast: { id: string; postId: string } };
      assert.equal(broadcast.id, winner.broadcast_id);
      assert.equal(broadcast.postId, winner.post_id);
      assert.equal("paidAdmission" in broadcast, false);
      assert.equal("hostCapture" in broadcast, false);
      assert.deepEqual(await rows(), before);
    });
    const item = "/api/live/broadcast/" + winner.broadcast_id;
    // A fixed-batch publisher must never adopt a paid winner, even on cold recovery.
    const fixed = (await h.authority()).ports.liveTransport!;
    await fixed.recover();
    assert.equal(await env.DB.prepare("SELECT 1 FROM live_swarm_publications WHERE broadcast_id=?")
      .bind(winner.broadcast_id).first(), null);
    await writer.recover();
    const upload = await call(item + "/file/init.m4s", {
      method: "PUT", body: "init", headers: { ...headers, "content-length": "4" },
    });
    assert.equal(upload.status, 201);
    await waitFor(async () => !!await env.DB.prepare(
      "SELECT 1 FROM live_swarm_publication_events WHERE broadcast_id=? AND status='confirmed'",
    ).bind(winner.broadcast_id).first(), "paid init was not confirmed");
    assert.deepEqual(writes, [{ path: "/bzz", batch: batch.slice(2) }]);
    assert.equal((await call(item + "/end", {
      body: "{}", headers: { ...headers, "content-type": "application/json" },
    })).status, 200);
    assert.equal((await rows())[0]!.admission_state, "unpublished");
    const next = await create("paid-host-integration-next");
    const newOrder = ("0x" + "ef".repeat(32)) as Hex;
    const newBatch = keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [payer, newOrder]));
    for (const change of [{ tx: otherTx }, { order: newOrder, batch: newBatch }]) {
      evidence = async () => ({ ...purchase(next), ...change });
      const duplicate = await call("/api/live/setup/" + next.id + "/go-live");
      assert.deepEqual(await duplicate.json(), { error: "live_purchase_required" });
    }
    assert.equal((await rows()).length, 1);
    assert.deepEqual(await liveFeedPosts(env.DB, env.MEDIA, communityId), []);
    t.diagnostic(JSON.stringify({ lostReplyRecovered: true, broadcasts: 1, visible: 0, uploads: writes.length }));

    await t.test("paid start refuses invalid replay hours before purchase and defaults an older setup to 72 hours", async () => {
      const key = `live/${communityId}/setup/${next.id}.json`, path = "/api/live/setup/" + next.id;
      const saved = JSON.parse(await (await env.MEDIA.get(key))!.text());
      let reads = 0;
      evidence = async () => {
        reads++;
        return { ...purchase(next), order: newOrder, batch: newBatch, tx: otherTx };
      };
      for (const replayHours of [null, "72", 0, 0.5, 1.5, 73]) {
        await env.MEDIA.put(key, JSON.stringify({ ...saved, replayHours }));
        const refused = await call(path + "/go-live");
        assert.equal(refused.status, 404);
        assert.deepEqual(await refused.json(), { error: "live_setup_not_found" });
      }
      assert.equal(reads, 0);
      assert.equal((await rows()).length, 1);

      delete saved.replayHours;
      await env.MEDIA.put(key, JSON.stringify(saved));
      const view = await call(path, { method: "GET", headers: h.ownerHeaders });
      assert.equal((await view.json() as { setup: { replayHours: number } }).setup.replayHours, 72);
      const started = await call(path + "/go-live");
      assert.equal(started.status, 201);
      const { broadcast } = await started.json() as { broadcast: { startedAtMs: number; replayUntilMs: number } };
      assert.equal(broadcast.replayUntilMs, broadcast.startedAtMs + 72 * 3_600_000);
      assert.equal((await call(path + "/go-live")).status, 200);
      assert.equal((await rows()).length, 2);
    });
  } finally {
    writer.close();
    h.closeTransport();
    await h.community.dispose();
    await fixture.close();
  }
});

test("legacy public live posts remain visible with and without the admission migration", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const postId = "44".repeat(32), broadcastId = crypto.randomUUID(), slug = `legacy-live-${postId}`,
      startedAtMs = Date.now() - 60_000, endedAtMs = Date.now() - 30_000;
    const legacy = {
      schema: "pirate.community-live-broadcast/1", id: broadcastId, setupId: crypto.randomUUID(),
      communityId: harness.configuration.communityId, accountId: "legacy-account", postId: `0x${postId}`,
      slug, postPath: `/posts/${slug}/`, title: "Legacy replay", state: "ended", startedAtMs, endedAtMs,
      replayUntilMs: Date.now() + 60_000, playlistPath: "live.m3u8", mediaTransport: "local-service",
      createdAtMs: startedAtMs, updatedAtMs: endedAtMs,
    };
    await harness.community.media.put(
      `live/${harness.configuration.communityId}/broadcast/${broadcastId}/broadcast.json`,
      JSON.stringify(legacy),
    );
    await harness.community.media.put(
      `live/${harness.configuration.communityId}/post/0x${postId}/broadcast.json`,
      JSON.stringify({ id: broadcastId }),
    );
    const withMigration = await liveFeedPosts(harness.community.db, harness.community.media, harness.configuration.communityId);
    assert.equal(withMigration.length, 1);
    assert.equal(withMigration[0]!.postId, `0x${postId}`);
    assert.equal((await harness.call(`/api/public/live/0x${postId}`))!.status, 200);
    assert.equal((await harness.call(`/api/public/live-post/${slug}`))!.status, 200);
    await harness.community.db.prepare(`DROP TABLE live_broadcasts`).run();
    const withoutMigration = await liveFeedPosts(harness.community.db, harness.community.media, harness.configuration.communityId);
    assert.equal(withoutMigration.length, 1);
    assert.equal((await harness.call(`/api/public/live/0x${postId}`))!.status, 200);
    assert.equal((await harness.call(`/api/public/live-post/${slug}`))!.status, 200);
    await writeFile(
      ".local/live-broadcast-product-20261128/live-legacy-admission-compatibility.json",
      JSON.stringify({ schema: "pirate.live-legacy-admission-compatibility/1", postId: `0x${postId}`, slug, withMigration: withMigration.length, withoutMigration: withoutMigration.length }, null, 2),
    );
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("GET /api/live/posts lists the broadcasts of /api/feed without reading the community configuration or the chain", async () => {
  const community = await communityRuntime();
  try {
    const configuration = validateConfig({
      ...baselineConfiguration,
      controller: ownerController.address.toLowerCase(),
      publisher: publisher.address.toLowerCase(),
    });
    const posts = releasePostsFixture(publisher, configuration);
    const env = {
      DB: community.db,
      MEDIA: community.media,
      JOBS: { send: async () => undefined },
      ASSETS: { fetch: async () => new Response("<main>Community</main>") },
      COMMUNITY_NAME: "Live list community",
      PLAN_ID: "plan-live-list",
      APPLICATION_PROFILE_HASH: `0x${"a".repeat(64)}`,
      COMMUNITY_PUBLISHER_PRIVATE_KEY: `0x${"12".repeat(32)}`,
      MANAGED_PROFILE_HASH: "managed-live-list-fixture",
    } as unknown as CommunityEnv;
    const readable: CommunityDependencies = {
      deployment: {
        ...firstSong,
        origin: configuration.app.origin,
        posts: { ...firstSong.posts, address: configuration.postsContract },
        directoryProfile: {
          ...firstSong.directoryProfile,
          communityId: configuration.communityId,
          directory: configuration.directory,
          registry: configuration.registry,
        },
      },
      configuration: async () => configuration,
      freshConfiguration: async () => configuration,
      verifyLogin: verifyLoginOffline,
      creatorHealth: async () => false,
      publicReads: { client: posts.client, profile: posts.profile },
    };
    const reads: string[] = [];
    const refused = (name: string) => async (): Promise<never> => {
      reads.push(name);
      throw new Error("no chain in this test");
    };
    const unreadable: CommunityDependencies = {
      ...readable,
      configuration: refused("configuration"),
      freshConfiguration: refused("freshConfiguration"),
      publicReads: {
        profile: posts.profile,
        client: new Proxy(posts.client, {
          get: (target, name) =>
            typeof Reflect.get(target, name) === "function"
              ? refused(String(name))
              : Reflect.get(target, name),
        }),
      },
    };
    const call = (path: string, ports: CommunityDependencies, method = "GET", origin = configuration.app.origin) =>
      communityFetch(new Request(origin + path, { method }), env, ports);

    // One an earlier release left in storage alone; the first read adopts it.
    const id = crypto.randomUUID(), postId = `0x${"45".repeat(32)}`, slug = "left-in-storage";
    const startedAtMs = Date.now() - 60_000, endedAtMs = Date.now() - 30_000;
    await community.media.put(
      `live/${configuration.communityId}/broadcast/${id}/broadcast.json`,
      JSON.stringify({
        schema: "pirate.community-live-broadcast/1", id, setupId: crypto.randomUUID(),
        communityId: configuration.communityId, accountId: "legacy-account", postId,
        slug, postPath: `/posts/${slug}/`, title: "Left in storage", state: "ended", startedAtMs, endedAtMs,
        replayUntilMs: Date.now() + 600_000, playlistPath: "live.m3u8", mediaTransport: "local-service",
        createdAtMs: startedAtMs, updatedAtMs: endedAtMs,
      }),
    );
    const first = await call("/api/live/posts", unreadable);
    assert.equal(first.status, 200, await first.clone().text());
    const listed = await first.json() as { schema: string; communityId: string; livePosts: { postId: string }[] };
    assert.equal(listed.schema, "pirate.community-live-posts/1");
    assert.equal(listed.communityId, configuration.communityId);
    assert.deepEqual(listed.livePosts.map(post => post.postId), [postId]);
    assert.deepEqual(await (await call("/api/live/posts", unreadable)).json(), listed);
    const kept = await community.db.prepare(`SELECT COUNT(*) AS n FROM live_broadcasts`).first<{ n: number }>();
    assert.equal(kept!.n, 1);
    assert.deepEqual(reads, []);

    const feed = await call("/api/feed", readable);
    assert.equal(feed.status, 200, await feed.clone().text());
    assert.deepEqual((await feed.json() as { livePosts: unknown }).livePosts, listed.livePosts);
    for (const name of ["cache-control", "access-control-allow-origin"])
      assert.equal(first.headers.get(name), feed.headers.get(name), name);

    assert.equal((await call("/api/live/posts", unreadable, "POST")).status, 405);
    assert.equal((await call("/api/live/posts", unreadable, "HEAD")).status, 405);
    assert.equal((await call("/api/live/posts?all=1", unreadable)).status, 400);
    assert.equal((await call("/api/live/posts", unreadable, "GET", "https://other.example")).status, 403);
    assert.deepEqual(reads, []);
    assert.equal((await call("/api/feed", unreadable)).status, 503);
  } finally {
    await community.dispose();
  }
});

test("a feed read opens the file of an earlier release once, and never looks for one beside a broadcast the database has", async () => {
  const community = await communityRuntime();
  try {
    const { communityId } = baselineConfiguration, now = Date.now();
    const broadcast = (title: string, state: "live" | "ended") => {
      const postId = `0x${crypto.randomUUID().replaceAll("-", "").repeat(2)}`, slug = `${title}-${postId.slice(2)}`;
      return {
        schema: "pirate.community-live-broadcast/1", id: crypto.randomUUID(), setupId: crypto.randomUUID(),
        communityId, accountId: "host-account", postId, slug, postPath: `/posts/${slug}/`, title, state,
        startedAtMs: now - 60_000, ...(state === "ended" ? { endedAtMs: now - 30_000 } : {}),
        replayUntilMs: now + 600_000, playlistPath: "live.m3u8", mediaTransport: "swarm",
        createdAtMs: now - 60_000, updatedAtMs: now - 30_000,
      };
    };
    const folder = (id: string) => `live/${communityId}/broadcast/${id}/`;
    const save = (row: ReturnType<typeof broadcast>, admission: string) => community.db.prepare(
      `INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,created_at_ms,updated_at_ms)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
    ).bind(communityId, row.id, row.setupId, row.accountId, row.postId, row.slug, admission, JSON.stringify(row),
      row.createdAtMs, row.updatedAtMs).run();
    const running = broadcast("running", "live"), over = broadcast("over", "ended");
    for (const row of [running, over]) {
      await save(row, row.state);
      await community.media.put(`${folder(row.id)}swarm-version/00000001/live.m3u8`, "#EXTM3U");
    }
    // Taken back, with its old file still there.
    const taken = broadcast("taken", "ended");
    await save(taken, "unpublished");
    await community.media.put(`${folder(taken.id)}broadcast.json`, JSON.stringify(taken));
    const old = broadcast("old", "ended");
    await community.media.put(`${folder(old.id)}broadcast.json`, JSON.stringify(old));

    const opened: string[] = [];
    const bucket = new Proxy(community.media, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...input: unknown[]) => {
          if (key === "get") opened.push(String(input[0]));
          return value.apply(target, input);
        };
      },
    });
    const feed = async () => (await liveFeedPosts(community.db, bucket, communityId, now)).map((post) => post.title).sort();
    assert.deepEqual(await feed(), ["old", "over", "running"]);
    assert.deepEqual(opened, [`${folder(old.id)}broadcast.json`]);
    // The first read kept it in the database.
    assert.deepEqual(await feed(), ["old", "over", "running"]);
    assert.equal(opened.length, 1);
  } finally {
    await community.dispose();
  }
});

test("Swarm playlist confirmation admits the post without another owner request", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const broadcast = await harness.startBroadcast("fixture-live-admission-no-owner-poll");
    assert.equal((await harness.call(`/api/public/live/${broadcast.postId}`))!.status, 404);
    await harness.upload(broadcast, "init.m4s", "fixture-init");
    await harness.upload(broadcast, "segment-1.m4s", "fixture-segment");
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n');
    let admittedAtMs: number | null = null;
    const startedAtMs = Date.now();
    while (Date.now() - startedAtMs < 5_000) {
      if ((await harness.call(`/api/public/live/${broadcast.postId}`))!.status === 200) {
        admittedAtMs = Date.now();
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(admittedAtMs, "confirmed playable playlist must admit the post without an owner status request");
    const feed = await liveFeedPosts(harness.community.db, harness.community.media, harness.configuration.communityId);
    assert.equal(feed.length, 1);
    assert.equal(feed[0]!.postId, broadcast.postId);
    await writeFile(
      ".local/live-broadcast-product-20261128/live-admission-durable-confirmation.json",
      JSON.stringify({ schema: "pirate.live-admission-durable-confirmation/1", postId: broadcast.postId, admissionObservedMs: admittedAtMs - startedAtMs, feedCount: feed.length }, null, 2),
    );
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("one active broadcast is enforced and an empty unpublished start releases the community", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    // After a return from a copy, none begins until the owner releases them.
    harness.holdReturn(true);
    const heldSetup = await harness.createSetup("fixture-live-held");
    const heldStart = await harness.call(`/api/live/setup/${heldSetup.id}/go-live`, "POST", undefined, harness.ownerHeaders);
    assert.deepEqual([heldStart!.status, await heldStart!.json()], [409, { error: "community_return_broadcasts_held" }]);
    assert.equal(await harness.community.db.prepare("SELECT COUNT(*) AS n FROM live_broadcasts").first("n"), 0);
    harness.holdReturn(false);
    const first = await harness.startBroadcast("fixture-live-active-first");
    const secondSetup = await harness.createSetup("fixture-live-active-second");
    const secondStart = await harness.call(`/api/live/setup/${secondSetup.id}/go-live`, "POST", undefined, harness.ownerHeaders);
    assert.equal(secondStart!.status, 409);
    assert.deepEqual(await secondStart!.json(), { error: "live_broadcast_active" });
    const emptyEnd = await harness.end(first);
    assert.equal(emptyEnd!.status, 200);
    assert.equal((await harness.call(`/api/public/live/${first.postId}`))!.status, 404);
    assert.deepEqual(await liveFeedPosts(harness.community.db, harness.community.media, harness.configuration.communityId), []);

    const thirdSetup = await harness.createSetup("fixture-live-active-third");
    const fourthSetup = await harness.createSetup("fixture-live-active-fourth");
    const concurrent = await Promise.all([
      harness.call(`/api/live/setup/${thirdSetup.id}/go-live`, "POST", undefined, harness.ownerHeaders),
      harness.call(`/api/live/setup/${fourthSetup.id}/go-live`, "POST", undefined, harness.ownerHeaders),
    ]);
    assert.deepEqual(concurrent.map((response) => response!.status).sort(), [201, 409]);
    const activeRows = await harness.community.db.prepare(
      `SELECT COUNT(*) AS count FROM live_broadcasts WHERE community_id=? AND admission_state IN ('preparing','live')`,
    ).bind(harness.configuration.communityId).first<Record<string, unknown>>();
    assert.equal(Number(activeRows?.count), 1);
    await writeFile(
      ".local/live-broadcast-product-20261128/live-one-active-release.json",
      JSON.stringify({ schema: "pirate.live-one-active-release/1", secondStartStatus: secondStart!.status, emptyEndStatus: emptyEnd!.status, concurrentStatuses: concurrent.map((response) => response!.status).sort(), activeCount: Number(activeRows?.count) }, null, 2),
    );
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("a start without a capture is refused and leaves the community free", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const setup = await harness.createSetup("fixture-live-no-capture");
    const start = (headers: Record<string, string>) =>
      harness.call(`/api/live/setup/${setup.id}/go-live`, "POST", undefined, headers);
    const refused = await start(harness.accountHeaders);
    assert.equal(refused!.status, 409);
    assert.deepEqual(await refused!.json(), { error: "live_capture_changed" });
    assert.equal(await harness.community.db.prepare("SELECT 1 FROM live_broadcasts").first(), null);
    // The reloaded page starts the same setup.
    assert.equal((await start(harness.ownerHeaders))!.status, 201);
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("a never-playable partial start can end and immediately releases the community", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const broadcast = await harness.startBroadcast("fixture-live-partial-cancel");
    await harness.upload(broadcast, "init.m4s", "fixture-init");
    await waitFor(async () => {
      const row = await harness.community.db.prepare(
        `SELECT status FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? AND path='init.m4s'`,
      ).bind(harness.configuration.communityId, broadcast.id).first<Record<string, unknown>>();
      return row?.status === "confirmed";
    }, "initialization upload was not confirmed");
    const ended = await harness.end(broadcast);
    assert.equal(ended!.status, 200);
    const authority = await harness.community.db.prepare(
      `SELECT admission_state,broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?`,
    ).bind(harness.configuration.communityId, broadcast.id).first<Record<string, unknown>>();
    assert.equal(authority?.admission_state, "unpublished");
    assert.equal(JSON.parse(String(authority?.broadcast_json)).state, "ended");
    const publicResponse = await harness.call(`/api/public/live/${broadcast.postId}`);
    assert.equal(publicResponse!.status, 404);
    assert.deepEqual(await liveFeedPosts(harness.community.db, harness.community.media, harness.configuration.communityId), []);
    const nextSetup = await harness.createSetup("fixture-live-after-partial-cancel");
    const nextStart = await harness.call(`/api/live/setup/${nextSetup.id}/go-live`, "POST", undefined, harness.ownerHeaders);
    assert.equal(nextStart!.status, 201);
    const directory = ".local/live-broadcast-product-20261128";
    await mkdir(directory, { recursive: true });
    await writeFile(`${directory}/live-partial-start-release.json`, JSON.stringify({
      schema: "pirate.live-partial-start-release/1",
      endStatus: ended!.status,
      admissionState: authority?.admission_state,
      publicStatus: publicResponse!.status,
      nextStartStatus: nextStart!.status,
    }, null, 2));
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("a confirmed playlist survives an admission authority failure and admission recovers after restart", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const broadcast = await harness.startBroadcast("fixture-live-admission-write-recovery");
    fixture.holdBzz(true);
    await harness.upload(broadcast, "init.m4s", "fixture-init");
    await harness.upload(broadcast, "segment-1.m4s", "fixture-segment");
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n');
    await harness.community.db.prepare(
      `CREATE TRIGGER fixture_admission_write_fault BEFORE UPDATE OF admission_state ON live_broadcasts
       WHEN OLD.admission_state='preparing' AND NEW.admission_state='live'
       BEGIN SELECT RAISE(ABORT,'fixture admission write unavailable'); END`,
    ).run();
    fixture.holdBzz(false);
    await waitFor(
      () => fixture.requests.some((row) => row.startsWith("POST /soc/")),
      "playable playlist feed write did not reach the node fixture",
    );
    const faultUntilMs = Date.now() + 2_000;
    let eventDuringFault: Record<string, unknown> | null | undefined;
    do {
      eventDuringFault = await harness.community.db.prepare(
        `SELECT status,feed_index,reference,attempts FROM live_swarm_publication_events
         WHERE community_id=? AND broadcast_id=? AND kind='playlist'`,
      ).bind(harness.configuration.communityId, broadcast.id).first<Record<string, unknown>>();
      if (eventDuringFault?.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    } while (Date.now() < faultUntilMs);
    harness.replaceTransport();
    await harness.community.db.prepare(`DROP TRIGGER fixture_admission_write_fault`).run();
    let admitted = false;
    const recoveryStartedAtMs = Date.now();
    while (Date.now() - recoveryStartedAtMs < 5_000) {
      if ((await harness.call(`/api/public/live/${broadcast.postId}`))!.status === 200) {
        admitted = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(admitted, true, "confirmed playable playlist admission did not recover after the authority write fault");
    const storedEvent = await harness.community.db.prepare(
      `SELECT status,feed_index,reference,attempts FROM live_swarm_publication_events
       WHERE community_id=? AND broadcast_id=? AND kind='playlist'`,
    ).bind(harness.configuration.communityId, broadcast.id).first<Record<string, unknown>>();
    assert.equal(storedEvent?.status, "confirmed");
    const feedPublications = fixture.requests.filter((row) => row.startsWith("POST /soc/")).length;
    assert.equal(feedPublications, 1);
    const directory = ".local/live-broadcast-product-20261128";
    await mkdir(directory, { recursive: true });
    await writeFile(`${directory}/live-confirmed-feed-admission-recovery.json`, JSON.stringify({
      schema: "pirate.live-confirmed-feed-admission-recovery/1",
      eventDuringFault,
      storedEvent,
      feedPublications,
      admitted,
      admissionRecoveryMs: Date.now() - recoveryStartedAtMs,
    }, null, 2));
  } finally {
    fixture.holdBzz(false);
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("new starts require the admission migration while an upgraded legacy active setup retry returns its original post", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const schemaRows = (await harness.community.db.prepare(
      `SELECT type,sql FROM sqlite_master WHERE tbl_name='live_broadcasts' AND sql IS NOT NULL ORDER BY type DESC`,
    ).all()).results;
    assert.ok(schemaRows.some((row) => row.type === "table"));
    await harness.community.db.prepare(`DROP TABLE live_broadcasts`).run();
    const rejectedSetup = await harness.createSetup("fixture-live-migration-required");
    const rejected = await harness.call(`/api/live/setup/${rejectedSetup.id}/go-live`, "POST", undefined, harness.ownerHeaders);
    assert.equal(rejected!.status, 503);
    assert.deepEqual(await rejected!.json(), { error: "live_admission_migration_required" });
    assert.deepEqual(await liveFeedPosts(harness.community.db, harness.community.media, harness.configuration.communityId), []);

    const upgradedSetup = await harness.createSetup("fixture-live-upgrade-active-retry");
    const suffix = "55".repeat(32), postId = `0x${suffix}`, broadcastId = crypto.randomUUID(),
      slug = `legacy-active-${suffix}`, startedAtMs = Date.now() - 10_000;
    const legacy = {
      schema: "pirate.community-live-broadcast/1", id: broadcastId, setupId: upgradedSetup.id,
      communityId: harness.configuration.communityId, accountId: "legacy-account", postId,
      slug, postPath: `/posts/${slug}/`, title: "Legacy active", state: "live", startedAtMs,
      replayUntilMs: Date.now() + 60_000, playlistPath: "live.m3u8", mediaTransport: "swarm",
      createdAtMs: startedAtMs, updatedAtMs: startedAtMs,
    };
    await harness.community.media.put(
      `live/${harness.configuration.communityId}/broadcast/${broadcastId}/broadcast.json`,
      JSON.stringify(legacy),
    );
    await harness.community.media.put(
      `live/${harness.configuration.communityId}/setup/${upgradedSetup.id}/broadcast.json`,
      JSON.stringify({ id: broadcastId }),
    );
    await harness.community.media.put(
      `live/${harness.configuration.communityId}/post/${postId}/broadcast.json`,
      JSON.stringify({ id: broadcastId }),
    );
    for (const row of schemaRows) await harness.community.db.prepare(String(row.sql)).run();
    const firstRetry = await harness.call(`/api/live/setup/${upgradedSetup.id}/go-live`, "POST", undefined, harness.ownerHeaders);
    assert.equal(firstRetry!.status, 200);
    const firstRetryBody = await firstRetry!.json() as { broadcast: { id: string; postId: string } };
    assert.equal(firstRetryBody.broadcast.id, broadcastId);
    assert.equal(firstRetryBody.broadcast.postId, postId);
    const secondRetry = await harness.call(`/api/live/setup/${upgradedSetup.id}/go-live`, "POST", undefined, harness.ownerHeaders);
    assert.equal(secondRetry!.status, 200);
    const authority = await harness.community.db.prepare(
      `SELECT admission_state,revision FROM live_broadcasts WHERE community_id=? AND broadcast_id=?`,
    ).bind(harness.configuration.communityId, broadcastId).first<Record<string, unknown>>();
    assert.equal(authority?.admission_state, "live");
    const directory = ".local/live-broadcast-product-20261128";
    await mkdir(directory, { recursive: true });
    await writeFile(`${directory}/live-admission-migration-upgrade.json`, JSON.stringify({
      schema: "pirate.live-admission-migration-upgrade/1",
      rejectedStatus: rejected!.status,
      firstRetryStatus: firstRetry!.status,
      secondRetryStatus: secondRetry!.status,
      sameBroadcast: firstRetryBody.broadcast.id === broadcastId,
      samePost: firstRetryBody.broadcast.postId === postId,
      authority,
    }, null, 2));
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("the Linux scheduler restarts unfinished uploads when the saved publisher lease expires", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  const schedulerEnv = {
    DB: harness.community.db,
    MEDIA: harness.community.media,
    JOBS: { send: async () => undefined },
    COMMUNITY_NAME: "live scheduler fixture",
    PLAN_ID: "0".repeat(64),
    APPLICATION_PROFILE_HASH: `0x${"33".repeat(32)}`,
    COMMUNITY_PUBLISHER_PRIVATE_KEY: `0x${"11".repeat(32)}`,
    MANAGED_PROFILE_HASH: "live-scheduler-managed-fixture",
    LIVE_HOST_WALLET: publisher.address,
    LIVE_SWARM_NODE_URL: `http://127.0.0.1:${fixture.port}`,
    LIVE_SWARM_GATEWAY_URL: "https://gateway.fixture",
    LIVE_SWARM_POSTAGE_BATCH_ID: "22".repeat(32),
    LIVE_SWARM_FEED_PRIVATE_KEY: "11".repeat(32),
  } as never;
  try {
    const broadcast = await harness.startBroadcast("fixture-live-scheduler-lease-recovery");
    fixture.holdBzz(true);
    await harness.upload(broadcast, "init.m4s", "fixture-init");
    await harness.upload(broadcast, "segment-1.m4s", "fixture-segment");
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n');
    await waitFor(() => fixture.requests.filter((row) => row === "POST /bzz").length === 2, "initial uploads did not reach the node fixture");
    const eventRows = async () => (await harness.community.db.prepare(
      `SELECT path,status,attempts FROM live_swarm_publication_events
       WHERE community_id=? AND broadcast_id=? ORDER BY sequence`,
    ).bind(harness.configuration.communityId, broadcast.id).all<Record<string,unknown>>()).results;
    const before = await eventRows();
    const expiresAtMs = Date.now() + 1_800;
    await harness.community.db.prepare(
      `UPDATE live_swarm_publications SET lease_expires_at_ms=? WHERE community_id=? AND broadcast_id=?`,
    ).bind(expiresAtMs, harness.configuration.communityId, broadcast.id).run();
    harness.closeTransport();
    fixture.holdBzz(false);

    await new Promise((resolve) => setTimeout(resolve, Math.max(1, expiresAtMs - Date.now() + 25)));
    const schedulerStartedAtMs = Date.now();
    await communityScheduled(schedulerEnv);
    const schedulerReturnedAtMs = Date.now();
    assert.ok(schedulerStartedAtMs >= expiresAtMs, "test did not scan after the saved lease expired");
    const row = await harness.community.db.prepare(
      `SELECT admission_state FROM live_broadcasts WHERE community_id=? AND broadcast_id=?`,
    ).bind(harness.configuration.communityId, broadcast.id).first<Record<string, unknown>>();
    assert.equal(row?.admission_state, "live");
    const publicResponse = await harness.call(`/api/public/live/${broadcast.postId}`);
    assert.equal(publicResponse!.status, 200);
    const after = await eventRows();
    assert.deepEqual(after.map((row) => row.status), ["confirmed", "confirmed", "confirmed"]);
    const feedWrites = fixture.requests.filter((row) => row.startsWith("POST /soc/")).length;
    assert.equal(feedWrites, 1);
    const releasedLease = await harness.community.db.prepare(
      `SELECT lease_owner,lease_expires_at_ms FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?`,
    ).bind(harness.configuration.communityId, broadcast.id).first<Record<string, unknown>>();
    assert.equal(releasedLease?.lease_owner, null);
    assert.equal(Number(releasedLease?.lease_expires_at_ms), 0);
    harness.replaceTransport();
    await harness.upload(broadcast, "segment-2.m4s", "fixture-segment-two");
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n#EXTINF:1.0,\nsegment-2.m4s\n');
    await waitFor(async () => {
      const rows = await eventRows();
      return rows.filter((row) => row.path === "segment-2.m4s" && row.status === "confirmed").length === 1 &&
        rows.filter((row) => row.path === "live.m3u8" && row.status === "confirmed").length === 2;
    }, "host media did not continue after scheduled recovery released its lease");
    const continued = await eventRows();
    const continuedFeedWrites = fixture.requests.filter((row) => row.startsWith("POST /soc/")).length;
    assert.equal(continuedFeedWrites, 2);
    const directory = ".local/live-broadcast-product-20261128";
    await mkdir(directory, { recursive: true });
    await writeFile(`${directory}/live-scheduler-lease-recovery.json`, JSON.stringify({
      schema: "pirate.live-scheduler-lease-recovery/1",
      before,
      after,
      continued,
      continuedFeedWrites,
      schedulerOwnedRecoveryMs: schedulerReturnedAtMs - schedulerStartedAtMs,
      nodeMediaRequests: fixture.requests.filter((row) => row === "POST /bzz").length,
      feedWrites,
      publicStatus: publicResponse!.status,
    }, null, 2));
  } finally {
    fixture.holdBzz(false);
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("a failed final Swarm playlist write does not mark the post ended, and a later End retry confirms replay", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const broadcast = await harness.startBroadcast("fixture-live-swarm-fail-final");
    await harness.upload(broadcast, "init.m4s", "fixture-init");
    await harness.upload(broadcast, "segment-1.m4s", "fixture-segment");
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n');
    await waitFor(async () => (await harness.call(`/api/public/live/${broadcast.postId}`))!.status === 200, "initial playable playlist was not admitted");
    fixture.setFailSoc(true);
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n#EXT-X-ENDLIST\n');
    const firstEnd = await harness.end(broadcast);
    assert.equal(firstEnd!.status, 503);
    assert.deepEqual(await firstEnd!.json(), { error: "live_final_playlist_unconfirmed" });
    const stored = await harness.community.db.prepare(
      `SELECT broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?`,
    ).bind(harness.configuration.communityId, broadcast.id).first<Record<string, unknown>>();
    assert.equal(JSON.parse(String(stored?.broadcast_json)).state, "live");
    fixture.setFailSoc(false);
    const retryEnd = await harness.end(broadcast);
    assert.equal(retryEnd!.status, 200);
    const endedBody = await retryEnd!.json() as { broadcast: { state: string; publication?: Record<string, number> } };
    assert.equal(endedBody.broadcast.state, "ended");
    assert.equal(endedBody.broadcast.publication?.confirmedPlaylistUpdates, 2);
    assert.equal(endedBody.broadcast.publication?.failedFiles, 0);
    const playlist = await harness.call(`/api/public/live/${broadcast.postId}/live.m3u8`);
    assert.equal(playlist!.status, 200);
    assert.match(await playlist!.text(), /#EXT-X-ENDLIST/);
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("a disk that fills during a broadcast ends it, and everything that was sent becomes the replay", { timeout: 60_000 }, async () => {
  const fixture = await startSwarmFixture();
  const h = await swarmServiceHarness(fixture);
  const { db } = h.community;
  try {
    const b = await h.startBroadcast("fixture-live-disk-fills");
    const path = `/api/public/live/${b.postId}`, owner = `/api/live/broadcast/${b.id}`;
    const put = async (file: string, body: string, timing?: string) => {
      const bytes = new TextEncoder().encode(body);
      return (await h.call(`${owner}/file/${file}`, "PUT", bytes, {
        ...h.ownerHeaders, "content-type": "application/octet-stream", "content-length": String(bytes.length),
        "x-live-upload-order": "contiguous", ...(timing ? { "x-live-segment-timing": timing } : {}),
      }))!;
    };
    const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2.0,\nsegment-1.m4s\n';
    // A server that does not say how much room it has refuses nothing.
    assert.equal((await put("init.m4s", "fixture-init")).status, 201);
    assert.equal((await put("segment-1.m4s", "fixture-first")).status, 201);
    // The page sends the same segment again. A short want of room costs nothing.
    for (const [room, status] of [[-1, 507], [0, 201]] as const) {
      h.setRoom("fixture-second".length + room);
      assert.equal((await put("segment-2.m4s", "fixture-second", "2.0,2026-12-13T03:00:01.231Z")).status, status);
    }
    const objects = async () => (await h.community.media.list()).objects.length;
    const before = await objects();
    h.setRoom(0);
    const refused = await put("segment-3.m4s", "fixture-third", "2.0,2026-12-13T03:00:03.231Z");
    assert.deepEqual([refused.status, await refused.json()], [507, { error: "live_disk_full" }]);
    assert.equal(await objects(), before);
    // The list of what was sent and the replay fit into the reserve.
    assert.equal((await put("live.m3u8", playlist)).status, 201);
    await waitFor(async () => (await h.call(path))?.status === 200, "never admitted");
    await waitFor(async () => !(await db.prepare(
      "SELECT 1 FROM live_swarm_publication_events WHERE broadcast_id=? AND status!='confirmed'",
    ).bind(b.id).first()), "never confirmed");
    await waitFor(async () => !(await db.prepare(
      "SELECT lease_owner FROM live_swarm_publications WHERE broadcast_id=?",
    ).bind(b.id).first<{ lease_owner: string | null }>())?.lease_owner, "publisher never settled");
    // The page reports its stopped capture. Nobody presses End live.
    assert.equal((await h.call(owner + "/heartbeat", "POST", '{"failed":true}', {
      ...h.ownerHeaders, "content-type": "application/json" }))!.status, 200);
    await db.prepare(
      "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.failedAtMs',?) WHERE broadcast_id=?",
    ).bind(Date.now() - 31_000, b.id).run();
    const recovery = createSwarmLiveTransport(db, h.community.media, h.swarm, { recoverOnStart: false });
    try { await recovery.recover(); } finally { recovery.close(); }
    const ended = await (await h.call(path))!.json() as { broadcast: { state: string } };
    assert.equal(ended.broadcast.state, "ended");
    const replay = await h.call(path + "/live.m3u8");
    assert.equal(replay!.status, 200);
    const text = await replay!.text();
    assert.match(text, /#EXT-X-ENDLIST/);
    assert.equal(text.split("#EXTINF").length, 3);
  } finally {
    h.closeTransport();
    await h.community.dispose();
    await fixture.close();
  }
});

test("a cold publisher restart recovers the journaled final playlist through the same End route", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    fixture.holdSoc(true);
    const broadcast = await harness.startBroadcast("fixture-live-swarm-restart-final");
    await harness.upload(broadcast, "init.m4s", "fixture-init");
    await harness.upload(broadcast, "segment-1.m4s", "fixture-segment");
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n#EXT-X-ENDLIST\n');
    await waitFor(() => fixture.requests.some((row) => row.startsWith("POST /soc/")), "first playlist write did not reach SOC");
    const journal = await harness.community.db.prepare(
      `SELECT status, feed_index, payload_sha256 FROM live_swarm_publication_events
       WHERE community_id=? AND broadcast_id=? AND kind='playlist'`,
    ).bind(harness.configuration.communityId, broadcast.id).first<Record<string, unknown>>();
    assert.equal(journal?.status, "uploading");
    assert.ok(journal?.feed_index);
    assert.ok(journal?.payload_sha256);
    await harness.community.db.prepare(
      `UPDATE live_swarm_publications SET lease_expires_at_ms=0 WHERE community_id=? AND broadcast_id=?`,
    ).bind(harness.configuration.communityId, broadcast.id).run();
    fixture.dropHeldSoc();
    harness.replaceTransport();
    fixture.setFailSoc(false);
    const recoveredEnd = await harness.end(broadcast);
    assert.equal(recoveredEnd!.status, 200);
    const endedBody = await recoveredEnd!.json() as { broadcast: { state: string; publication?: Record<string, number> } };
    assert.equal(endedBody.broadcast.state, "ended");
    assert.equal(endedBody.broadcast.publication?.confirmedPlaylistUpdates, 1);
    assert.equal(fixture.feeds.size, 1);
    const playlist = await harness.call(`/api/public/live/${broadcast.postId}/live.m3u8`);
    assert.equal(playlist!.status, 200);
    assert.match(await playlist!.text(), /#EXT-X-ENDLIST/);
  } finally {
    fixture.releaseHeldSoc();
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("enabling Swarm later preserves playback for a broadcast created in local storage mode", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    harness.setTransportEnabled(false);
    harness.setAllowLocalDiskFixture(true);
    const broadcast = await harness.startBroadcast("fixture-live-local-preserved");
    harness.setAllowLocalDiskFixture(false);
    await harness.upload(broadcast, "init.m4s", "local-init");
    await harness.upload(broadcast, "segment-1.m4s", "local-mode-segment");
    assert.equal((await harness.call(`/api/public/live/${broadcast.postId}`))!.status, 404);
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n');
    harness.setTransportEnabled(true);
    const media = await harness.call(`/api/public/live/${broadcast.postId}/segment-1.m4s`);
    assert.equal(media!.status, 200);
    assert.equal(await media!.text(), "local-mode-segment");
    const ended = await harness.end(broadcast);
    assert.equal(ended!.status, 200);
    const endedBody = await ended!.json() as { broadcast: { mediaTransport?: string; publication?: { mode?: string } } };
    assert.equal(endedBody.broadcast.mediaTransport, "local-service");
    assert.equal(endedBody.broadcast.publication?.mode, "local-service");
    assert.equal(fixture.requests.filter((row) => row === "POST /bzz").length, 0);
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("later media arrivals fill the available upload slots while the first acknowledgement is held", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const broadcast = await harness.startBroadcast("fixture-live-swarm-staggered-media");
    fixture.holdBzz(true);
    await harness.upload(broadcast, "init.m4s", "fixture-init");
    await waitFor(() => fixture.requests.includes("POST /bzz"), "first media request missing");
    const secondUploadAtMs = Date.now();
    await harness.upload(broadcast, "segment-1.m4s", "fixture-segment-1");
    await waitFor(() => fixture.requests.filter((row) => row === "POST /bzz").length === 2, "second upload did not start before the first acknowledgement");
    await harness.upload(broadcast, "segment-2.m4s", "fixture-segment-2");
    await waitFor(() => fixture.requests.filter((row) => row === "POST /bzz").length === 3, "third upload did not start before the first acknowledgement");
    await harness.upload(broadcast, "segment-3.m4s", "fixture-segment-3");
    await waitFor(() => fixture.requests.filter((row) => row === "POST /bzz").length === 4, "fourth upload did not start before the first acknowledgement");
    const rowsBeforeRelease = (await harness.community.db.prepare(
      "SELECT path,status FROM live_swarm_publication_events WHERE broadcast_id=? ORDER BY sequence",
    ).bind(broadcast.id).all()).results;
    assert.equal(rowsBeforeRelease.filter((row) => row.status === "uploading").length, 4);
    const releaseAtMs = Date.now();
    fixture.holdBzz(false);
    await waitFor(() => fixture.requestEvents.filter((event) => event.path === "/bzz" && event.type === "acknowledgement").length === 4, "missing acknowledgements after release");
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2,\nsegment-1.m4s\n#EXTINF:2,\nsegment-2.m4s\n#EXTINF:2,\nsegment-3.m4s\n#EXT-X-ENDLIST\n');
    assert.equal((await harness.end(broadcast))!.status, 200);
    const directory = ".local/live-broadcast-product-20261128";
    await mkdir(directory, { recursive: true });
    await writeFile(`${directory}/staggered-media.json`, JSON.stringify({
      schema: "pirate.live-staggered-media/1",
      secondUploadAtMs,
      releaseAtMs,
      rowsBeforeRelease,
      mediaEvents: fixture.requestEvents.filter((event) => event.path === "/bzz"),
    }, null, 2));
  } finally {
    fixture.holdBzz(false);
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("a media backlog still publishes the newest contiguous playable playlist before final replay completion", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const broadcast = await harness.startBroadcast("fixture-live-swarm-playable-backlog");
    const readback = await harness.call(`/api/live/broadcast/${broadcast.id}`, "GET", undefined, harness.ownerHeaders);
    assert.equal(readback!.status, 200);
    await harness.community.db.prepare(
      `UPDATE live_swarm_publications SET lease_owner='blocked-test', lease_expires_at_ms=? WHERE community_id=? AND broadcast_id=?`,
    ).bind(Date.now() + 60_000, harness.configuration.communityId, broadcast.id).run();
    fixture.holdBzz(true);
    const mediaUploads: Record<string, { captureAtMs: number; serviceAcceptedAtMs: number }> = {};
    const uploadMedia = async (path: string, body: string) => {
      const captureAtMs = Date.now();
      await harness.upload(broadcast, path, body);
      mediaUploads[path] = { captureAtMs, serviceAcceptedAtMs: Date.now() };
    };
    await uploadMedia("init.m4s", "fixture-init");
    await uploadMedia("segment-1.m4s", "fixture-segment-1");
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n');
    await uploadMedia("segment-2.m4s", "fixture-segment-2");
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n#EXTINF:1.0,\nsegment-2.m4s\n');
    await harness.community.db.prepare(
      `UPDATE live_swarm_publications SET lease_owner=NULL, lease_expires_at_ms=0 WHERE community_id=? AND broadcast_id=?`,
    ).bind(harness.configuration.communityId, broadcast.id).run();
    await harness.upload(broadcast, "master.m3u8", "#EXTM3U\n");
    // Concurrent requests can arrive out of order. Hold the second segment
    // specifically so only the first playlist has a contiguous playable prefix.
    await waitFor(() => ["init.m4s", "segment-1.m4s", "segment-2.m4s"].every((name) =>
      fixture.requestEvents.some((event) => event.type === "request" && event.path === "/bzz" && event.name === name)),
      "initial media uploads did not reach the node fixture");
    fixture.releaseBzz("init.m4s");
    fixture.releaseBzz("segment-1.m4s");
    try {
      await waitFor(() => fixture.requests.some((row) => row.startsWith("POST /soc/")), "a playable playlist was not published while the media backlog existed");
    } catch (error) {
      const rows = (await harness.community.db.prepare(
        `SELECT sequence,path,kind,status,attempts,reference,error FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? ORDER BY sequence`,
      ).bind(harness.configuration.communityId, broadcast.id).all()).results;
      console.error("backlog diagnostic", JSON.stringify({ requests: fixture.requests, rows, keys: (await harness.community.media.list()).objects.map((row) => row.key) }, null, 2));
      throw error;
    }
    const backlog = await harness.community.db.prepare(
      `SELECT status FROM live_swarm_publication_events
       WHERE community_id=? AND broadcast_id=? AND path='segment-2.m4s' AND kind='media'`,
    ).bind(harness.configuration.communityId, broadcast.id).first<Record<string, unknown>>();
    assert.equal(backlog?.status, "uploading");
    const liveFeed = [...fixture.feeds.values()].at(-1);
    assert.ok(liveFeed);
    const livePlaylist = liveFeed!.payload.toString("utf8");
    assert.equal((livePlaylist.match(/https:\/\/gateway\.fixture\/bzz\//g) ?? []).length, 2);
    assert.equal(livePlaylist.includes("#EXT-X-ENDLIST"), false);
    fixture.holdBzz(false);
    await waitFor(() => fixture.requests.filter((row) => row.startsWith("POST /soc/")).length >= 2, "the newer two-segment playlist was not published after its media confirmed");
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n#EXTINF:1.0,\nsegment-2.m4s\n#EXT-X-ENDLIST\n');
    const finalizationStartedAtMs = Date.now();
    const ended = await harness.end(broadcast);
    const finalizationMs = Date.now() - finalizationStartedAtMs;
    assert.equal(ended!.status, 200);
    const playlist = await harness.call(`/api/public/live/${broadcast.postId}/live.m3u8`);
    assert.equal(playlist!.status, 200);
    const finalPlaylist = await playlist!.text();
    assert.equal((finalPlaylist.match(/#EXTINF:/g) ?? []).length, 2);
    assert.match(finalPlaylist, /#EXT-X-ENDLIST/);
    const eventRows = (await harness.community.db.prepare(
      `SELECT sequence,path,kind,status,byte_length,received_at_ms,confirmed_at_ms,reference,feed_index,payload_sha256,attempts
       FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? ORDER BY sequence`,
    ).bind(harness.configuration.communityId, broadcast.id).all()).results as Array<Record<string, unknown>>;
    const segments = [];
    for (const row of eventRows.filter((row) => row.kind === "media")) {
      const path = String(row.path), reference = typeof row.reference === "string" ? row.reference : undefined;
      const fetchStartedAtMs = reference ? Date.now() : undefined;
      const publicResponse = reference
        ? await fetch(`http://127.0.0.1:${fixture.port}/bzz/${reference}/`)
        : undefined;
      const firstPublicFetchAtMs = reference ? Date.now() : undefined;
      if (publicResponse) {
        assert.equal(publicResponse.status, 200);
        await publicResponse.arrayBuffer();
      }
      const uploadTiming = mediaUploads[path] ?? { captureAtMs: undefined, serviceAcceptedAtMs: undefined };
      segments.push({
        path,
        sequence: row.sequence,
        bytes: row.byte_length,
        captureAtMs: uploadTiming.captureAtMs,
        serviceAcceptedAtMs: uploadTiming.serviceAcceptedAtMs,
        serviceReceivedAtMs: row.received_at_ms,
        nodeAcknowledgedAtMs: row.confirmed_at_ms,
        firstPublicFetchAtMs,
        publicFetchMs: reference && fetchStartedAtMs ? firstPublicFetchAtMs! - fetchStartedAtMs : undefined,
        reference,
        status: row.status,
      });
    }
    const feedVersions = [];
    for (const row of eventRows.filter((row) => row.kind === "playlist" && (row.status === "confirmed" || row.status === "skipped"))) {
      const key = `live/${harness.configuration.communityId}/broadcast/${broadcast.id}/swarm-version/${String(row.sequence).padStart(8, "0")}/live.m3u8`;
      const originalObject = await harness.community.media.get(key), original = originalObject ? await originalObject.text() : "";
      const segmentNumbers = [...original.matchAll(/segment-(\d+)\.m4s/g)].map((match) => Number(match[1]));
      feedVersions.push({
        sequence: row.sequence,
        status: row.status,
        receivedAtMs: row.received_at_ms,
        confirmedAtMs: row.confirmed_at_ms,
        feedIndex: row.feed_index,
        payloadSha256: row.payload_sha256,
        highestPlayableSegment: segmentNumbers.length ? Math.max(...segmentNumbers) : 0,
      });
    }
    const publication = (await ended!.json() as { broadcast: { publication?: unknown } }).broadcast.publication;
    const directory = ".local/live-broadcast-product-20261128";
    await mkdir(directory, { recursive: true });
    await writeFile(`${directory}/playable-backlog.json`, JSON.stringify({
      schema: "pirate.live-playable-backlog/1",
      broadcastId: broadcast.id,
      finalizationStartedAtMs,
      finalizationMs,
      backlogAtFirstPlaylist: backlog,
      segments,
      feedVersions,
      publication,
      fixtureRequests: fixture.requests,
      fixtureRequestEvents: fixture.requestEvents,
    }, null, 2));
  } finally {
    fixture.holdBzz(false);
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("a viewer retries a stalled feed and verifies a long live playlist before its acknowledgement", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const broadcast = await harness.startBroadcast("fixture-feed-read-deadline");
    const path = `/api/public/live/${broadcast.postId}/live.m3u8`;
    await harness.upload(broadcast, "init.m4s", "init");
    await harness.upload(broadcast, "segment-1.m4s", "first");
    const first = '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1,\nsegment-1.m4s\n';
    await harness.upload(broadcast, "live.m3u8", first);
    await waitFor(async () => (await harness.call(path))?.status === 200, "no first playlist");
    const original = await (await harness.call(path))!.text();
    fixture.stallNextFeedRead();
    const start = Date.now();
    const recovered = await (await harness.call(path))!.text();
    const elapsed = Date.now() - start;
    assert.equal(recovered, original);
    await harness.upload(broadcast, "segment-2.m4s", "second");
    fixture.holdNextAcknowledgement();
    const longer = first + "#" + "x".repeat(3900) + "\n#EXTINF:1,\nsegment-2.m4s\n";
    await harness.upload(broadcast, "live.m3u8", longer);
    await waitFor(() => [...fixture.feeds.values()].some((feed) =>
      feed.payload.includes("pirate.live-playlist-reference/1")), "no visible pointer");
    // Until the write is confirmed, viewers keep the last confirmed playlist.
    assert.equal(await (await harness.call(path))!.text(), original);
    // A search can already find the new one. It matches the journal, so it is accepted.
    fixture.failSlotReads(true);
    const pending = await harness.call(path);
    fixture.failSlotReads(false);
    fixture.releaseHeldSoc();
    await waitFor(async () => (await (await harness.call(path))!.text()) !== original, "no settled playlist");
    assert.deepEqual({ status: pending!.status, bounded: elapsed < 6_000 }, { status: 200, bounded: true });
    const playlist = await pending!.text();
    assert.equal((playlist.match(/#EXTINF:/g) ?? []).length, 2);
    assert.equal(playlist, await (await harness.call(path))!.text());
  } finally {
    fixture.releaseHeldSoc();
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

for (const slots of ["readable", "unreadable"] as const) test(`live viewers receive advancing playlist bytes when every feed lookup takes 5518 ms, slots=${slots}`, { timeout: 45_000 }, async () => {
  let slow = false;
  const fixture = await startSwarmFixture(path => {
    if (!slow) return 0;
    if (path.startsWith("/feeds/")) return 5_518;
    return path.startsWith("/bzz/") ? 692 : 0;
  });
  const harness = await swarmServiceHarness(fixture);
  try {
    const broadcast = await harness.startBroadcast("fixture-live-slow-feed");
    const read = () => harness.call('/api/public/live/' + broadcast.postId + '/live.m3u8');
    await harness.upload(broadcast, "init.m4s", "init");
    let live = '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#' + "x".repeat(3900) + "\n";
    let last = "";
    for (let segment = 1; segment <= 3; segment++) {
      const name = "segment-" + segment + ".m4s";
      await harness.upload(broadcast, name, "media-" + segment);
      live += "#EXTINF:2,\n" + name + "\n";
      await harness.upload(broadcast, "live.m3u8", live);
      await waitFor(() => {
        const feed = [...fixture.feeds.values()][0];
        return !!feed && feed.payload.toString() !== last;
      }, "next live feed update unavailable");
      last = [...fixture.feeds.values()][0]!.payload.toString();
      const { reference } = JSON.parse(last);
      const expected = fixture.uploads.get(reference)!;
      assert.equal((expected.toString().match(/#EXTINF:/g) ?? []).length, segment);
      await waitFor(async () => (await harness.community.db.prepare(
        "SELECT COUNT(*) AS n FROM live_swarm_publication_events WHERE broadcast_id=? AND kind='playlist' AND status='confirmed'",
      ).bind(broadcast.id).first<{ n: number }>())?.n === segment, "playlist was not confirmed");
      if (segment === 1) await waitFor(async () => (await read())?.status === 200, "first post unavailable");
      const start = fixture.requests.length;
      slow = segment > 1;
      fixture.failSlotReads(slots === "unreadable");
      const before = performance.now();
      const response = await read();
      const bytes = Buffer.from(await response!.arrayBuffer());
      const elapsed = performance.now() - before;
      slow = false;
      fixture.failSlotReads(false);
      const gets = fixture.requests.slice(start).filter(row => row.startsWith("GET /feeds/"));
      assert.equal(response!.status, 200, JSON.stringify({segment, status: response!.status, lookups: gets.length, elapsed}));
      assert.ok(elapsed < (slots === "readable" ? 2_000 : 8_100), "live playlist exceeded viewer budget");
      assert.equal(gets.length, slots === "readable" ? 0 : 1);
      assert.deepEqual(bytes, expected);
      if (segment === 3) {
        fixture.uploads.set(reference, Buffer.concat([expected, Buffer.from("\n")]));
        assert.equal((await read())!.status, 503, "changed bytes must fail even on a cached live pointer");
      }
    }
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("a sealed playlist survives cumulative gateway latency, ignores a stale latest entry and rejects a wrong or missing slot", { timeout: 90_000 }, async () => {
  let slow = false;
  const fixture = await startSwarmFixture((path) => {
    if (!slow) return 0;
    if (/^\/(feeds|chunks)\//.test(path)) return 2_300;
    return path.startsWith("/bzz/") ? 2_200 : 0;
  });
  const harness = await swarmServiceHarness(fixture);
  try {
    const broadcast = await harness.startBroadcast("fixture-slow-sealed-reader");
    const read = () => harness.call(`/api/public/live/${broadcast.postId}/live.m3u8`);
    await harness.upload(broadcast, "init.m4s", "init");
    await harness.upload(broadcast, "segment-1.m4s", "first");
    const live = '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1,\nsegment-1.m4s\n#' + "x".repeat(3900) + "\n";
    await harness.upload(broadcast, "live.m3u8", live);
    await waitFor(async () => (await read())?.status === 200, "live pointer unavailable");
    const [owner, prior] = [...fixture.feeds.entries()][0]!;
    await harness.upload(broadcast, "live.m3u8", live + "#EXT-X-ENDLIST\n");
    assert.equal((await harness.end(broadcast))!.status, 200);
    const final = fixture.feeds.get(owner)!;
    assert.ok(final.index > prior.index);
    const { reference } = JSON.parse(final.payload.toString()) as { reference: string };
    const expected = fixture.uploads.get(reference)!;
    assert.ok(expected);
    const start = fixture.requests.length;
    // Delay every attempt, including retries. Each GET fits in four seconds.
    slow = true;
    const replay = await read();
    slow = false;
    const reads = fixture.requests.slice(start);
    assert.equal(replay!.status, 200, reads.join("\n"));
    const [finalSlot, finalChunk] = slotOf(fixture, final.payload);
    assert.ok(reads.includes(`GET /chunks/${finalSlot}`));
    assert.ok(reads.includes(`GET /bzz/${reference}/`));
    const text = await replay!.text();
    assert.equal(text, expected.toString());
    assert.match(text, /#EXT-X-ENDLIST/);
    assert.equal(text.split("/bzz/").length - 1, 2);

    fixture.feeds.set(owner, prior);
    assert.equal(await (await read())!.text(), text, "a stale latest entry does not matter");
    fixture.slots.set(finalSlot, slotOf(fixture, prior.payload)[1]);
    assert.equal((await read())!.status, 503, "a signed pre-End version cannot serve as replay");
    fixture.feeds.set(owner, final);
    fixture.slots.delete(finalSlot);
    assert.equal((await read())!.status, 503, "a replay without its slot cannot come from a search");
    assert.ok(!fixture.requests.slice(start).some(row => row.startsWith("GET /feeds/")));
    fixture.slots.set(finalSlot, finalChunk);
    assert.equal(await (await read())!.text(), text);
    fixture.uploads.set(reference, Buffer.from("#EXTM3U\n#EXT-X-ENDLIST\n"));
    assert.equal((await read())!.status, 503, "the verified digest must still cover fresh bytes");
    assert.ok(!fixture.requests.slice(start).some(row => row.startsWith("POST ")));
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("sealed replay returns exact ENDLIST bytes after a 5518 ms slot read and 692 ms playlist read", { timeout: 90_000 }, async () => {
  const delays = new Map<string, number>();
  let immediateSlot: string | undefined;
  const fixture = await startSwarmFixture(path => {
    if (path === immediateSlot) {
      immediateSlot = undefined;
      return 0;
    }
    return delays.get(path) ?? 0;
  });
  const harness = await swarmServiceHarness(fixture);
  try {
    const broadcast = await harness.startBroadcast("fixture-sealed-feed-latency");
    const read = () => harness.call(`/api/public/live/${broadcast.postId}/live.m3u8`);
    await harness.upload(broadcast, "init.m4s", "init");
    await harness.upload(broadcast, "segment-1.m4s", "first");
    const live = '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1,\nsegment-1.m4s\n#' + "x".repeat(3900) + "\n";
    await harness.upload(broadcast, "live.m3u8", live);
    await waitFor(async () => (await read())?.status === 200, "live pointer unavailable");
    await harness.upload(broadcast, "live.m3u8", live + "#EXT-X-ENDLIST\n");
    assert.equal((await harness.end(broadcast))!.status, 200);
    const final = [...fixture.feeds.values()][0]!;
    const slotPath = `/chunks/${slotOf(fixture, final.payload)[0]}`;
    const pointer = JSON.parse(final.payload.toString());
    assert.equal(pointer.schema, "pirate.live-playlist-reference/1");
    const playlistPath = `/bzz/${pointer.reference}/`;
    const expected = fixture.uploads.get(pointer.reference);
    assert.ok(expected);
    assert.match(expected.toString(), /#EXT-X-ENDLIST\s*$/);

    // Delay every attempt only after sealing. A fast retry must not mask a timeout.
    delays.set(slotPath, 5_518);
    delays.set(playlistPath, 692);
    const start = fixture.requests.length;
    const before = performance.now();
    const replay = await read();
    const bytes = Buffer.from(await replay!.arrayBuffer());
    const elapsed = performance.now() - before;
    const reads = fixture.requests.slice(start);
    assert.equal(replay!.status, 200, reads.join("\n"));
    assert.ok(elapsed <= 8_100, `sealed replay took ${elapsed} ms`);
    assert.ok(reads.includes(`GET ${slotPath}`));
    assert.ok(reads.indexOf(`GET ${playlistPath}`) > reads.indexOf(`GET ${slotPath}`));
    assert.deepEqual(bytes, expected);

    // Return an immediate 503, then apply the same delays to the retry and object.
    fixture.failFeedReads(1);
    immediateSlot = slotPath;
    const retryStart = fixture.requests.length;
    const retryBefore = performance.now();
    const retry = await read();
    const retryBytes = Buffer.from(await retry!.arrayBuffer());
    const retryElapsed = performance.now() - retryBefore;
    const retryReads = fixture.requests.slice(retryStart);
    assert.equal(retry!.status, 200, retryReads.join("\n"));
    assert.ok(retryElapsed <= 8_100, `sealed replay with retry took ${retryElapsed} ms`);
    assert.deepEqual(retryReads.filter(row => /^GET \/(feeds|chunks|bzz)\//.test(row)),
      [`GET ${slotPath}`, `GET ${slotPath}`, `GET ${playlistPath}`]);
    assert.deepEqual(retryBytes, expected);

    delays.clear();
    fixture.uploads.set(pointer.reference, Buffer.concat([expected, Buffer.from("\n")]));
    assert.equal((await read())!.status, 503, "even a trailing byte changes the sealed digest");
    assert.ok(!fixture.requests.slice(start).some(row => row.startsWith("POST ")));
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("a sealed replay retry spends only the remaining viewer budget", { timeout: 35_000 }, async () => {
  let measured = false, feedReads = 0;
  const fixture = await startSwarmFixture((path) => {
    if (!measured) return 0;
    // Let stallNextFeedRead consume the first four seconds without a fixture delay.
    if (/^\/(feeds|chunks)\//.test(path)) return ++feedReads === 1 ? 0 : 3_631;
    return path.startsWith("/bzz/") ? 739 : 0;
  });
  const harness = await swarmServiceHarness(fixture);
  try {
    const broadcast = await harness.startBroadcast("fixture-sealed-retry-budget");
    await harness.upload(broadcast, "init.m4s", "init");
    await harness.upload(broadcast, "segment-1.m4s", "first");
    const playlist = '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1,\nsegment-1.m4s\n#' +
      "x".repeat(3900) + "\n#EXT-X-ENDLIST\n";
    await harness.upload(broadcast, "live.m3u8", playlist);
    assert.equal((await harness.end(broadcast))!.status, 200);
    const { reference } = JSON.parse([...fixture.feeds.values()][0]!.payload.toString());
    const expected = fixture.uploads.get(reference)!;
    assert.match(expected.toString(), /#EXT-X-ENDLIST/);

    const read = () => harness.call(`/api/public/live/${broadcast.postId}/live.m3u8`);
    const start = fixture.requests.length;
    fixture.stallNextFeedRead();
    measured = true;
    // After the stall and backoff, at most 369 ms remain for the 739 ms object.
    const retry = await read();
    assert.equal(retry?.status, 503);
    assert.equal(feedReads, 2);
    assert.deepEqual(fixture.requests.slice(start).filter(row => row.startsWith("GET /bzz/")),
      [`GET /bzz/${reference}/`]);

    measured = false;
    const fresh = await read();
    assert.equal(fresh?.status, 200);
    assert.equal(await fresh!.text(), expected.toString());
    assert.ok(fixture.requests.slice(start).every(row => row.startsWith("GET ")));
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("a long Swarm replay playlist is carried by reference while the feed payload stays bounded", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const broadcast = await harness.startBroadcast("fixture-live-swarm-long-playlist");
    await harness.upload(broadcast, "init.m4s", "fixture-init");
    const segmentCount = 45;
    const lines: string[] = [];
    for (let index = 1; index <= segmentCount; index++) {
      const path = `segment-${index}.m4s`;
      await harness.upload(broadcast, path, `fixture-segment-${index}`);
      lines.push(`#EXTINF:1.0,\n${path}`);
      await harness.upload(
        broadcast, "live.m3u8",
        `#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n${lines.join("\n")}\n${index === segmentCount ? "#EXT-X-ENDLIST\n" : ""}`,
      );
    }
    const ended = await harness.end(broadcast);
    assert.equal(ended!.status, 200);
    const body = await ended!.json() as { broadcast: { publication?: Record<string, number> } };
    assert.equal(body.broadcast.publication?.confirmedFiles, segmentCount + 1);
    assert.equal(body.broadcast.publication?.failedFiles, 0);
    const feed = [...fixture.feeds.values()].at(-1);
    assert.ok(feed);
    assert.ok(feed!.payload.byteLength < 3_800, `feed payload was ${feed!.payload.byteLength} bytes`);
    const payload = JSON.parse(feed!.payload.toString("utf8")) as { schema?: string; reference?: string };
    assert.equal(payload.schema, "pirate.live-playlist-reference/1");
    assert.match(payload.reference ?? "", /^[0-9a-f]{64}$/);
    const playlist = await harness.call(`/api/public/live/${broadcast.postId}/live.m3u8`);
    assert.equal(playlist!.status, 200);
    const text = await playlist!.text();
    assert.equal((text.match(/#EXTINF:/g) ?? []).length, segmentCount);
    assert.match(text, /#EXT-X-ENDLIST/);

    const read = () => harness.call(`/api/public/live/${broadcast.postId}/live.m3u8`);
    const reference = payload.reference!;
    const original = fixture.uploads.get(reference)!;
    assert.ok(original);
    const writes = () => fixture.requests.filter((request) => request.startsWith("POST ")).length;
    const before = writes();
    fixture.uploads.delete(reference);
    const missing = await read();
    assert.equal(missing!.status, 503, "a missing playlist cannot expose the feed pointer as HLS");
    fixture.uploads.set(reference, Buffer.from("#EXTM3U\n#EXT-X-ENDLIST\n"));
    assert.equal((await read())!.status, 503, "a truncated playlist cannot replace the sealed replay");
    fixture.uploads.set(reference, original);
    fixture.failFeedReads(1);
    assert.equal(await (await read())!.text(), text, "one failed feed read recovers without changing the replay");
    fixture.failFeedReads(10);
    assert.equal((await read())!.status, 503, "unavailable replay must be retryable");
    fixture.failFeedReads(0);
    assert.equal(await (await read())!.text(), text);
    assert.equal(writes(), before, "viewer reads must not republish");
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("a recovered feed write first accepts an already-written matching payload without a second SOC write", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    fixture.holdSoc(true);
    const broadcast = await harness.startBroadcast("fixture-live-swarm-lost-ack");
    await harness.upload(broadcast, "init.m4s", "fixture-init");
    await harness.upload(broadcast, "segment-1.m4s", "fixture-segment");
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n#EXT-X-ENDLIST\n');
    await waitFor(() => fixture.requests.some((row) => row.startsWith("POST /soc/")), "playlist write did not reach SOC");
    await harness.community.db.prepare(
      `UPDATE live_swarm_publications SET lease_expires_at_ms=0 WHERE community_id=? AND broadcast_id=?`,
    ).bind(harness.configuration.communityId, broadcast.id).run();
    fixture.acceptHeldSocAndLoseAck();
    harness.replaceTransport();
    const writesBeforeRecovery = fixture.requests.filter((row) => row.startsWith("POST /soc/")).length;
    const recoveredEnd = await harness.end(broadcast);
    assert.equal(recoveredEnd!.status, 200);
    assert.equal(fixture.requests.filter((row) => row.startsWith("POST /soc/")).length, writesBeforeRecovery);
    const body = await recoveredEnd!.json() as { broadcast: { state: string } };
    assert.equal(body.broadcast.state, "ended");
  } finally {
    fixture.releaseHeldSoc();
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("a lost ordinary upload acknowledgement retries the same logical segment and leaves later uploads recoverable", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const broadcast = await harness.startBroadcast("fixture-live-swarm-lost-media-ack");
    await harness.upload(broadcast, "init.m4s", "fixture-init");
    fixture.loseBzzAck("segment-1.m4s");
    await harness.upload(broadcast, "segment-1.m4s", "fixture-segment-one");
    await harness.upload(broadcast, "segment-2.m4s", "fixture-segment-two");
    await waitFor(async () => {
      const rows = (await harness.community.db.prepare(
        `SELECT path,status,attempts FROM live_swarm_publication_events
         WHERE community_id=? AND broadcast_id=? AND kind='media' ORDER BY sequence`,
      ).bind(harness.configuration.communityId, broadcast.id).all<Record<string, unknown>>()).results;
      return rows.length === 3 && rows.every((row) => row.status === "confirmed");
    }, "lost ordinary upload acknowledgement was not retried");
    await harness.community.db.prepare(
      `UPDATE live_swarm_publications SET lease_expires_at_ms=0 WHERE community_id=? AND broadcast_id=?`,
    ).bind(harness.configuration.communityId, broadcast.id).run();
    harness.replaceTransport();
    await harness.upload(broadcast, "segment-1.m4s", "fixture-segment-one");
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n#EXTINF:1.0,\nsegment-2.m4s\n');
    await waitFor(async () => (await harness.community.db.prepare(
      `SELECT status FROM live_swarm_publication_events
       WHERE community_id=? AND broadcast_id=? AND kind='playlist' ORDER BY sequence DESC LIMIT 1`,
    ).bind(harness.configuration.communityId, broadcast.id).first<Record<string, unknown>>())?.status === "confirmed", "playlist publication did not finish after the retried media uploads");
    await waitFor(async () => (await harness.community.db.prepare(
      `SELECT admission_state FROM live_broadcasts WHERE community_id=? AND broadcast_id=?`,
    ).bind(harness.configuration.communityId, broadcast.id).first<Record<string, unknown>>())?.admission_state === "live", "admission did not finish after the retried media uploads");
    const rows = (await harness.community.db.prepare(
      `SELECT path,status,attempts,reference,byte_length FROM live_swarm_publication_events
       WHERE community_id=? AND broadcast_id=? AND kind='media' ORDER BY sequence`,
    ).bind(harness.configuration.communityId, broadcast.id).all<Record<string, unknown>>()).results;
    const segmentOneRequests = fixture.requestEvents.filter((row) => row.type === "request" && row.method === "POST" && row.path === "/bzz" && row.name === "segment-1.m4s");
    const segmentTwoRequests = fixture.requestEvents.filter((row) => row.type === "request" && row.method === "POST" && row.path === "/bzz" && row.name === "segment-2.m4s");
    const segmentOneAcknowledgements = fixture.requestEvents.filter((row) => row.type === "acknowledgement" && row.method === "POST" && row.path === "/bzz" && row.name === "segment-1.m4s");
    assert.equal(segmentOneRequests.length, 2);
    assert.equal(segmentTwoRequests.length, 1);
    assert.equal(segmentOneRequests[0]?.bytes, segmentOneRequests[1]?.bytes);
    assert.equal(segmentOneAcknowledgements.length, 2);
    assert.ok(segmentOneAcknowledgements[0]?.reference);
    assert.equal(segmentOneAcknowledgements[0]?.reference, segmentOneAcknowledgements[1]?.reference);
    assert.equal(rows.filter((row) => row.path === "segment-1.m4s").length, 1);
    assert.equal(rows.find((row) => row.path === "segment-2.m4s")?.attempts, 1);
    const directory = ".local/live-broadcast-product-20261128";
    await mkdir(directory, { recursive: true });
    await writeFile(`${directory}/live-upload-retry.json`, JSON.stringify({
      schema: "pirate.live-upload-retry/1",
      rows,
      segmentOneLogicalRows: rows.filter((row) => row.path === "segment-1.m4s").length,
      segmentOneRequestBytes: segmentOneRequests.map((row) => row.bytes),
      segmentOneAcknowledgementReferences: segmentOneAcknowledgements.map((row) => row.reference),
      segmentTwoRequestBytes: segmentTwoRequests.map((row) => row.bytes),
      feedWrites: fixture.requests.filter((row) => row.startsWith("POST /soc/")).length,
    }, null, 2));
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

/** Fail chosen publication worker reads the way a dropped Miniflare D1 socket does. */
function faultyPublicationReads() {
  let mediaPath: string | undefined, failLeaseRead = false, eventFailures = 0, failPlaylistConfirm = false;
  let settled: Promise<void> | undefined, settle: () => void = () => {};
  let loseConfirmReply = false;
  const counts = { lease: 0, event: 0, confirm: 0, lostReply: 0 };
  const dropped = () => new TypeError("fetch failed", {
    cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
  });
  const wrap = (db: D1Database) => ({
    ...db,
    batch: db.batch.bind(db),
    exec: db.exec.bind(db),
    dump: db.dump.bind(db),
    withSession: db.withSession.bind(db),
    prepare(query: string) {
      const statement = db.prepare(query);
      const isLease = query.startsWith("SELECT * FROM live_swarm_publications WHERE");
      // Only publication workers read one event by its sequence.
      const isEvent = query.startsWith("SELECT * FROM live_swarm_publication_events WHERE") && query.endsWith("AND sequence=?");
      const isJournal = query.startsWith("SELECT * FROM live_swarm_publication_events WHERE") && query.endsWith("ORDER BY sequence");
      const isActionable = query.includes("status IN ('pending','uploading')") && query.includes("LIMIT 100");
      const isFinish = query.startsWith("UPDATE live_swarm_publication_events SET status=?, reference=COALESCE");
      if (!isLease && !isEvent && !isJournal && !isActionable && !isFinish) return statement;
      const wrapStatement = (target: D1PreparedStatement, bound: unknown[] = []): D1PreparedStatement => ({
        ...target,
        bind: (...values: unknown[]) => wrapStatement(target.bind(...values), values),
        raw: target.raw.bind(target),
        async run() {
          // Only playlist confirmations carry a feed index.
          if (isFinish && failPlaylistConfirm && bound[0] === "confirmed" && bound[2]) {
            failPlaylistConfirm = false;
            counts.confirm++;
            // The worker's own error handling loses its next read too, so the worker rejects.
            eventFailures = 1;
            throw dropped();
          }
          if (isFinish && loseConfirmReply && bound[0] === "confirmed") {
            loseConfirmReply = false;
            await target.run();
            counts.lostReply++;
            throw dropped();
          }
          return target.run();
        },
        async first() {
          if (isLease && failLeaseRead) {
            failLeaseRead = false;
            counts.lease++;
            // Keep the pump away from its race until an unhandled rejection would be reported.
            setTimeout(settle, 50);
            throw dropped();
          }
          if (isEvent && eventFailures > 0) {
            eventFailures--;
            counts.event++;
            throw dropped();
          }
          return target.first();
        },
        async all() {
          if (isJournal) await settled;
          const result = await target.all<Record<string, unknown>>();
          if (isActionable && mediaPath && result.results.some((row) => row.path === mediaPath)) {
            // The pump starts this upload next, so its lease check is the next publication read.
            mediaPath = undefined;
            failLeaseRead = true;
            settled = new Promise<void>((resolve) => { settle = resolve; });
          }
          return result;
        },
      } as D1PreparedStatement);
      return wrapStatement(statement);
    },
  }) as unknown as D1Database;
  return {
    wrap,
    counts,
    failLeaseReadFor(path: string) { mediaPath = path; },
    failEventReads(count: number) { eventFailures = count; },
    failNextPlaylistConfirmation() { failPlaylistConfirm = true; },
    /** Commit the next confirmation, then drop its reply. */
    loseNextConfirmationReply() { loseConfirmReply = true; },
  };
}

for (const stale of ["missing", "old"] as const) {
  test(`a stale feed lookup never reuses a confirmed playlist slot, lookup=${stale}`, { timeout: 35_000 }, async () => {
    const fixture = await startSwarmFixture();
    const harness = await swarmServiceHarness(fixture);
    try {
      const broadcast = await harness.startBroadcast(`fixture-live-stale-feed-lookup-${stale}`);
      const slots = async () => (await harness.community.db.prepare(
        `SELECT status,feed_index FROM live_swarm_publication_events
         WHERE community_id=? AND broadcast_id=? AND kind='playlist' ORDER BY sequence`,
      ).bind(harness.configuration.communityId, broadcast.id).all<Record<string, unknown>>()).results
        .map((row) => [row.status, row.feed_index == null ? null : Number.parseInt(String(row.feed_index), 16)]);
      await harness.upload(broadcast, "init.m4s", "fixture-init");
      let playlist = '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n';
      for (const segment of [1, 2, 3]) {
        await harness.upload(broadcast, `segment-${segment}.m4s`, `fixture-segment-${segment}`);
        playlist += `#EXTINF:1.0,\nsegment-${segment}.m4s\n`;
        if (segment === 3) fixture.staleNextFeedRead(stale);
        await harness.upload(broadcast, "live.m3u8", playlist);
        await waitFor(async () => (await slots()).filter(([status]) => status === "confirmed").length === segment,
          `playlist ${segment} was not confirmed`);
      }
      assert.deepEqual(await slots(), [["confirmed", 0], ["confirmed", 1], ["confirmed", 2]]);
      await harness.upload(broadcast, "live.m3u8", playlist + "#EXT-X-ENDLIST\n");
      assert.equal((await harness.end(broadcast))!.status, 200);
      assert.equal(fixture.requests.filter((row) => row.startsWith("POST /soc/")).length, 4);
    } finally {
      harness.closeTransport();
      await harness.community.dispose();
      await fixture.close();
    }
  });
}

test("End moves a playlist past a slot holding different bytes, but not past an unreadable slot", { timeout: 35_000 }, async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const live = await heldFeedWriteWithNewerPlaylist(fixture, harness, "fixture-live-occupied-feed-slot");
    fixture.dropHeldSoc();
    await waitFor(async () => (await live.playlists())[1]?.[0] === "failed", "the rejected feed write did not exhaust its retries");
    await waitFor(async () => await live.leaseOwner() === null, "the publisher did not settle");
    fixture.setFailSoc(false);
    const { feed_topic: topic } = (await harness.community.db.prepare(
      `SELECT feed_topic FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?`,
    ).bind(harness.configuration.communityId, live.broadcast.id).first<{ feed_topic: string }>())!;
    await new Bee(harness.swarm.nodeUrl).feed.makeWriter(new Topic(topic), new PrivateKey(harness.swarm.feedPrivateKey))
      .uploadPayload(harness.swarm.postageBatchId, "different bytes", { index: FeedIndex.fromBigInt(1n) });
    assert.equal(live.feedWrites(), 5);

    fixture.failSlotReads(true);
    await harness.upload(live.broadcast, "live.m3u8", live.playlist(3, true));
    assert.equal((await harness.end(live.broadcast))!.status, 503);
    assert.deepEqual(await live.playlists(), [["confirmed", 0], ["failed", 1], ["pending", null], ["pending", null]],
      "an unreadable slot stays journaled for reconciliation");
    assert.equal(live.feedWrites(), 5);

    fixture.failSlotReads(false);
    assert.equal((await harness.end(live.broadcast))!.status, 200);
    assert.deepEqual(await live.playlists(), [["confirmed", 0], ["confirmed", 2], ["skipped", null], ["confirmed", 3]]);
    assert.equal(live.feedWrites(), 7);
    const replay = await harness.call(`/api/public/live/${live.broadcast.postId}/live.m3u8`);
    assert.equal(replay!.status, 200);
    assert.match(await replay!.text(), /#EXT-X-ENDLIST/);
  } finally {
    fixture.releaseHeldSoc();
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("a confirmation that commits but loses its reply stays confirmed and is not written again", { timeout: 35_000 }, async () => {
  const fixture = await startSwarmFixture();
  const faults = faultyPublicationReads();
  const harness = await swarmServiceHarness(fixture, undefined, faults.wrap);
  try {
    const broadcast = await harness.startBroadcast("fixture-live-lost-confirmation-reply");
    const { db } = harness.community;
    const publisherSettled = () => waitFor(async () => (await db.prepare(
      `SELECT lease_owner FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?`,
    ).bind(harness.configuration.communityId, broadcast.id).first<Record<string, unknown>>())?.lease_owner === null,
    "the publisher did not settle");
    faults.loseNextConfirmationReply();
    await harness.upload(broadcast, "init.m4s", "fixture-init");
    await waitFor(() => faults.counts.lostReply === 1, "the media confirmation reply was not lost");
    await publisherSettled();
    await harness.upload(broadcast, "segment-1.m4s", "fixture-segment-1");
    await waitFor(() => fixture.requests.filter((row) => row === "POST /bzz").length === 2, "the second upload did not reach the node fixture");
    await publisherSettled();
    faults.loseNextConfirmationReply();
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n');
    await waitFor(() => faults.counts.lostReply === 2, "the playlist confirmation reply was not lost");
    await publisherSettled();
    const rows = (await db.prepare(
      `SELECT path,status,attempts FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? ORDER BY sequence`,
    ).bind(harness.configuration.communityId, broadcast.id).all<Record<string, unknown>>()).results;
    assert.deepEqual(rows.map((row) => [row.path, row.status, row.attempts]), [
      ["init.m4s", "confirmed", 1], ["segment-1.m4s", "confirmed", 1], ["live.m3u8", "confirmed", 1],
    ]);
    assert.equal(fixture.requests.filter((row) => row === "POST /bzz").length, 2);
    assert.equal(fixture.requests.filter((row) => row.startsWith("POST /soc/")).length, 1);
    await waitFor(async () => (await db.prepare(
      `SELECT admission_state FROM live_broadcasts WHERE community_id=? AND broadcast_id=?`,
    ).bind(harness.configuration.communityId, broadcast.id).first<Record<string, unknown>>())?.admission_state === "live",
    "the confirmed playlist was not admitted");
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

/** Admit a broadcast, then hold the second playlist's feed write with a third version waiting. */
async function heldFeedWriteWithNewerPlaylist(
  fixture: SwarmFixtureControls, harness: Awaited<ReturnType<typeof swarmServiceHarness>>, requestId: string,
) {
  const broadcast = await harness.startBroadcast(requestId);
  const playlist = (segments: number, closing = false) => '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n' +
    Array.from({ length: segments }, (_, index) => `#EXTINF:1.0,\nsegment-${index + 1}.m4s\n`).join("") +
    (closing ? "#EXT-X-ENDLIST\n" : "");
  const rows = async () => (await harness.community.db.prepare(
    `SELECT path,kind,status,feed_index FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? ORDER BY sequence`,
  ).bind(harness.configuration.communityId, broadcast.id).all<Record<string, unknown>>()).results;
  /** Status and feed slot of each playlist version, oldest first. */
  const playlists = async () => (await rows()).filter((row) => row.kind === "playlist")
    .map((row) => [row.status, row.feed_index == null ? null : Number.parseInt(String(row.feed_index), 16)]);
  const feedWrites = () => fixture.requests.filter((row) => row.startsWith("POST /soc/")).length;
  const leaseOwner = async () => (await harness.community.db.prepare(
    `SELECT lease_owner FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?`,
  ).bind(harness.configuration.communityId, broadcast.id).first<Record<string, unknown>>())?.lease_owner;

  await harness.upload(broadcast, "init.m4s", "fixture-init");
  await harness.upload(broadcast, "segment-1.m4s", "fixture-segment-1");
  await harness.upload(broadcast, "live.m3u8", playlist(1));
  await waitFor(async () => (await harness.call(`/api/public/live/${broadcast.postId}`))!.status === 200, "the first playlist was not admitted");
  fixture.holdSoc(true);
  await harness.upload(broadcast, "segment-2.m4s", "fixture-segment-2");
  await harness.upload(broadcast, "live.m3u8", playlist(2));
  await waitFor(() => feedWrites() === 2, "the second playlist did not reach the feed");
  await harness.upload(broadcast, "segment-3.m4s", "fixture-segment-3");
  await harness.upload(broadcast, "live.m3u8", playlist(3));
  await waitFor(async () => (await rows()).find((row) => row.path === "segment-3.m4s")?.status === "confirmed", "the third segment was not confirmed");
  return { broadcast, playlist, playlists, feedWrites, leaseOwner };
}

test("an accepted feed write whose confirmation is lost is reconciled before a newer playlist is written", { timeout: 35_000 }, async () => {
  const fixture = await startSwarmFixture();
  const faults = faultyPublicationReads();
  const harness = await swarmServiceHarness(fixture, undefined, faults.wrap);
  try {
    const live = await heldFeedWriteWithNewerPlaylist(fixture, harness, "fixture-live-indexed-feed-order");
    faults.failNextPlaylistConfirmation();
    fixture.releaseHeldSoc();
    await waitFor(() => faults.counts.confirm === 1 && faults.counts.event === 1, "the playlist confirmation was not interrupted");
    await waitFor(async () => (await live.playlists()).at(-1)?.[0] === "confirmed", "the newer playlist was not published");
    assert.deepEqual(await live.playlists(), [["confirmed", 0], ["confirmed", 1], ["confirmed", 2]],
      "the accepted write keeps its slot and is confirmed, never skipped");
    assert.equal(live.feedWrites(), 3, "the accepted write is read back, not repeated");

    await harness.upload(live.broadcast, "live.m3u8", live.playlist(3, true));
    assert.equal((await harness.end(live.broadcast))!.status, 200);
    const replay = await harness.call(`/api/public/live/${live.broadcast.postId}/live.m3u8`);
    assert.equal(replay!.status, 200);
    assert.match(await replay!.text(), /#EXT-X-ENDLIST/);
  } finally {
    fixture.releaseHeldSoc();
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("an exhausted feed write stops newer playlists until it is reconciled in order", { timeout: 35_000 }, async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const live = await heldFeedWriteWithNewerPlaylist(fixture, harness, "fixture-live-exhausted-feed-order");
    fixture.dropHeldSoc();
    await waitFor(async () => (await live.playlists())[1]?.[0] === "failed", "the rejected feed write did not exhaust its retries");
    await waitFor(async () => await live.leaseOwner() === null, "the publisher did not settle");
    assert.deepEqual(await live.playlists(), [["confirmed", 0], ["failed", 1], ["pending", null]]);
    assert.equal(live.feedWrites(), 4, "only the first playlist and three attempts at the second reach the feed");

    // A new version renews the blocked write's retries. End adds one bounded retry, then reports the failure.
    await harness.upload(live.broadcast, "live.m3u8", live.playlist(3, true));
    const blocked = await harness.end(live.broadcast);
    assert.equal(blocked!.status, 503);
    assert.deepEqual(await blocked!.json(), { error: "live_final_playlist_unconfirmed" });
    assert.deepEqual(await live.playlists(), [["confirmed", 0], ["failed", 1], ["pending", null], ["pending", null]]);
    assert.equal(live.feedWrites(), 10);

    fixture.setFailSoc(false);
    assert.equal((await harness.end(live.broadcast))!.status, 200);
    assert.deepEqual(await live.playlists(), [["confirmed", 0], ["confirmed", 1], ["skipped", null], ["confirmed", 2]]);
    assert.equal(live.feedWrites(), 12);
    const replay = await harness.call(`/api/public/live/${live.broadcast.postId}/live.m3u8`);
    assert.equal(replay!.status, 200);
    assert.match(await replay!.text(), /#EXT-X-ENDLIST/);
  } finally {
    fixture.releaseHeldSoc();
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

for (const expired of [false, true]) {
  test(`an exhausted row leaves an overlapping upload its lease, lease expired=${expired}`, { timeout: 35_000 }, async (t) => {
    const fixture = await startSwarmFixture();
    const faults = faultyPublicationReads();
    const harness = await swarmServiceHarness(fixture, undefined, faults.wrap);
    const reported = t.mock.method(console, "error", () => {});
    try {
      const broadcast = await harness.startBroadcast(`fixture-live-exhausted-overlap-${expired}`);
      const { db } = harness.community;
      const rows = async () => (await db.prepare(
        `SELECT path,status FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? ORDER BY sequence`,
      ).bind(harness.configuration.communityId, broadcast.id).all<Record<string, unknown>>()).results.map((row) => [row.path, row.status]);
      const leaseOwner = async () => (await db.prepare(
        `SELECT lease_owner FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?`,
      ).bind(harness.configuration.communityId, broadcast.id).first<Record<string, unknown>>())?.lease_owner;
      const nodeUploads = (name: string) => fixture.requestEvents.filter((row) =>
        row.type === "request" && row.method === "POST" && row.path === "/bzz" && row.name === name).length;

      fixture.holdBzz(true);
      await harness.upload(broadcast, "init.m4s", "fixture-init");
      await waitFor(() => nodeUploads("init.m4s") === 1, "the overlapping upload did not reach the node fixture");
      faults.failEventReads(Number.POSITIVE_INFINITY);
      await harness.upload(broadcast, "segment-1.m4s", "fixture-segment-1");
      await waitFor(() => reported.mock.calls.some((call) =>
        String(call.arguments[0]).includes("live_publication_worker_failed")), "exhausted publication retries were not reported");
      assert.equal(faults.counts.event, 3);
      if (expired) await db.prepare(
        `UPDATE live_swarm_publications SET lease_expires_at_ms=0 WHERE community_id=? AND broadcast_id=?`,
      ).bind(harness.configuration.communityId, broadcast.id).run();
      else assert.ok(await leaseOwner(), "the lease was released under an active upload");
      fixture.holdBzz(false);
      await waitFor(async () => await leaseOwner() === null, "the publisher kept its lease after its uploads settled");
      assert.deepEqual(await rows(), [["init.m4s", expired ? "uploading" : "confirmed"], ["segment-1.m4s", "pending"]],
        "only a publisher whose lease is still valid may confirm");

      faults.failEventReads(0);
      await harness.upload(broadcast, "segment-1.m4s", "fixture-segment-1");
      await waitFor(async () => (await rows()).every(([, status]) => status === "confirmed"), "the next wake did not recover the remaining work");
      assert.equal(nodeUploads("init.m4s"), expired ? 2 : 1);
      assert.equal(nodeUploads("segment-1.m4s"), 1);
    } finally {
      fixture.holdBzz(false);
      harness.closeTransport();
      await harness.community.dispose();
      await fixture.close();
    }
  });
}

test("a dropped publication read recovers media and playlist workers without a new upload or duplicate writes", { timeout: 35_000 }, async () => {
  const fixture = await startSwarmFixture();
  const faults = faultyPublicationReads();
  const harness = await swarmServiceHarness(fixture, undefined, faults.wrap);
  try {
    const broadcast = await harness.startBroadcast("fixture-live-dropped-publication-read");
    const rows = async () => (await harness.community.db.prepare(
      `SELECT path,status,attempts FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? ORDER BY sequence`,
    ).bind(harness.configuration.communityId, broadcast.id).all<Record<string, unknown>>()).results.map((row) => ({ ...row }));
    const nodeUploads = (name: string) => fixture.requestEvents.filter((row) =>
      row.type === "request" && row.method === "POST" && row.path === "/bzz" && row.name === name).length;
    const feedWrites = () => fixture.requests.filter((row) => row.startsWith("POST /soc/")).length;

    // An upload already in flight must keep its lease while its neighbour's read fails.
    fixture.holdBzz(true);
    await harness.upload(broadcast, "init.m4s", "fixture-init");
    await waitFor(() => nodeUploads("init.m4s") === 1, "the first upload did not reach the node fixture");
    faults.failLeaseReadFor("segment-1.m4s");
    await harness.upload(broadcast, "segment-1.m4s", "fixture-segment-1");
    await waitFor(() => faults.counts.lease === 1, "the media worker's publication read was not interrupted");
    await waitFor(() => nodeUploads("segment-1.m4s") === 1, "the media worker did not recover from the dropped read");
    fixture.holdBzz(false);
    await waitFor(async () => (await rows()).every((row) => row.status === "confirmed"), "media was not confirmed after the dropped read");
    assert.deepEqual(await rows(), [
      { path: "init.m4s", status: "confirmed", attempts: 1 },
      { path: "segment-1.m4s", status: "confirmed", attempts: 1 },
    ]);

    // The ordered feed chain must survive a dropped read as well.
    const open = '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n';
    faults.failEventReads(1);
    await harness.upload(broadcast, "live.m3u8", open);
    await waitFor(() => faults.counts.event === 1, "the playlist worker's read was not interrupted");
    await waitFor(async () => (await rows()).at(-1)?.status === "confirmed", "the playlist worker did not recover from the dropped read");
    assert.equal(feedWrites(), 1);

    await harness.upload(broadcast, "live.m3u8", open + "#EXT-X-ENDLIST\n");
    const ended = await harness.end(broadcast);
    assert.equal(ended!.status, 200);
    const body = await ended!.json() as { broadcast: { publication?: Record<string, number> } };
    assert.equal(body.broadcast.publication?.failedFiles, 0);
    assert.equal(body.broadcast.publication?.confirmedFiles, 2);
    assert.equal(body.broadcast.publication?.confirmedPlaylistUpdates, 2);
    assert.equal(feedWrites(), 2, "each playlist version is written to the feed once");
    assert.equal(nodeUploads("init.m4s"), 1, "an upload in flight during the failure is not repeated");
    assert.equal(nodeUploads("segment-1.m4s"), 1);
  } finally {
    fixture.holdBzz(false);
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("persistently dropped publication reads stop after bounded retries and the file stays recoverable", { timeout: 35_000 }, async (t) => {
  const fixture = await startSwarmFixture();
  const faults = faultyPublicationReads();
  const harness = await swarmServiceHarness(fixture, undefined, faults.wrap);
  const reported = t.mock.method(console, "error", () => {});
  try {
    const broadcast = await harness.startBroadcast("fixture-live-persistent-publication-read");
    const rows = async () => (await harness.community.db.prepare(
      `SELECT path,status FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? ORDER BY sequence`,
    ).bind(harness.configuration.communityId, broadcast.id).all<Record<string, unknown>>()).results.map((row) => ({ ...row }));
    const failures = () => reported.mock.calls.map((call) => String(call.arguments[0]))
      .filter((line) => line.includes("live_publication_worker_failed"));
    faults.failEventReads(Number.POSITIVE_INFINITY);
    await harness.upload(broadcast, "init.m4s", "fixture-init");
    await waitFor(() => failures().length === 1, "exhausted publication retries were not reported");
    await waitFor(async () => (await harness.community.db.prepare(
      `SELECT lease_owner FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?`,
    ).bind(harness.configuration.communityId, broadcast.id).first<Record<string, unknown>>())?.lease_owner === null,
    "the stopped publisher kept its lease");
    assert.equal(faults.counts.event, 3, "worker restarts must be bounded");
    assert.match(failures()[0]!, /fetch failed/);
    assert.deepEqual(await rows(), [{ path: "init.m4s", status: "pending" }]);
    assert.equal(fixture.requests.filter((row) => row === "POST /bzz").length, 0);

    faults.failEventReads(0);
    await harness.upload(broadcast, "init.m4s", "fixture-init");
    await waitFor(async () => (await rows()).at(-1)?.status === "confirmed", "the pending file was not recovered by the next wake");
    assert.deepEqual(await rows(), [{ path: "init.m4s", status: "confirmed" }]);
    assert.equal(fixture.requests.filter((row) => row === "POST /bzz").length, 1);
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("a wake arriving during lease release waits for release and still publishes the new playlist", async () => {
  const fixture = await startSwarmFixture();
  const community = await communityRuntime();
  let holdRelease = false;
  let releaseInFlight = false;
  let releasePausedResolve: () => void = () => {};
  let releaseResumeResolve: () => void = () => {};
  let acquiresDuringHeldRelease = 0;
  const leaseReleasePaused = new Promise<void>((resolve) => { releasePausedResolve = resolve; });
  const leaseReleaseResume = new Promise<void>((resolve) => { releaseResumeResolve = resolve; });
  const wrappedDb = {
    ...community.db,
    batch: community.db.batch.bind(community.db),
    exec: community.db.exec.bind(community.db),
    dump: community.db.dump.bind(community.db),
    prepare(query: string) {
      const statement = community.db.prepare(query);
      const isLeaseRelease = query.includes("UPDATE live_swarm_publications SET lease_owner=NULL");
      const isLeaseAcquire = query.includes("UPDATE live_swarm_publications SET lease_owner=?");
      if (!isLeaseRelease && !isLeaseAcquire) return statement;
      const wrapStatement = (target: D1PreparedStatement): D1PreparedStatement => ({
        ...target,
        bind(...values: unknown[]) {
          return wrapStatement(target.bind(...values));
        },
        first: target.first.bind(target),
        all: target.all.bind(target),
        raw: target.raw.bind(target),
        async run() {
          if (isLeaseAcquire && releaseInFlight) acquiresDuringHeldRelease++;
          if (isLeaseRelease && holdRelease) {
            releaseInFlight = true;
            releasePausedResolve();
            await leaseReleaseResume;
            releaseInFlight = false;
          }
          return target.run();
        },
      });
      return wrapStatement(statement);
    },
  } as unknown as D1Database;
  const swarm = swarmConfiguration({
    LIVE_HOST_WALLET: publisher.address,
    LIVE_SWARM_NODE_URL: `http://127.0.0.1:${fixture.port}`,
    LIVE_SWARM_GATEWAY_URL: "https://gateway.fixture",
    LIVE_SWARM_POSTAGE_BATCH_ID: "22".repeat(32),
    LIVE_SWARM_FEED_PRIVATE_KEY: "11".repeat(32),
  })!;
  const transport = createSwarmLiveTransport(wrappedDb, community.media, swarm);
  try {
    const broadcastId = crypto.randomUUID();
    const postId = `0x${"66".repeat(32)}`;
    const now = Date.now();
    const broadcast = {
      schema: "pirate.community-live-broadcast/1" as const,
      id: broadcastId,
      setupId: crypto.randomUUID(),
      communityId: baselineConfiguration.communityId,
      accountId: "host-account",
      postId,
      slug: `live-release-race-${broadcastId}`,
      postPath: `/posts/live-release-race-${broadcastId}/`,
      title: "Lease release race",
      state: "live" as const,
      startedAtMs: now,
      replayUntilMs: now + 60_000,
      playlistPath: "live.m3u8" as const,
      mediaTransport: "swarm" as const,
      createdAtMs: now,
      updatedAtMs: now,
    };
    const put = async (path: string, content: string) => {
      const bytes = new TextEncoder().encode(content);
      await transport.accept({ broadcast, path, bytes, contentType: "application/octet-stream" });
    };
    await put("init.m4s", "fixture-init");
    await put("segment-1.m4s", "fixture-segment-one");
    await transport.drain(broadcast);
    // Pause the next lease release UPDATE, trigger a duplicate upload so pump()
    // exits into finally, then accept live.m3u8 while the release is in flight.
    holdRelease = true;
    await put("segment-1.m4s", "fixture-segment-one");
    await leaseReleasePaused;
    await put("live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(acquiresDuringHeldRelease, 0, "a second pump must not acquire the lease before the prior lease release commits");
    holdRelease = false;
    releaseResumeResolve();
    await waitFor(async () => (await community.db.prepare(
      `SELECT status FROM live_swarm_publication_events
       WHERE community_id=? AND broadcast_id=? AND kind='playlist' ORDER BY sequence DESC LIMIT 1`,
    ).bind(broadcast.communityId, broadcast.id).first<Record<string, unknown>>())?.status === "confirmed",
    "playlist publication did not finish after wake during lease release");
    assert.equal(fixture.requests.filter((row) => row.startsWith("POST /soc/")).length, 1);
  } finally {
    holdRelease = false;
    releaseResumeResolve();
    transport.close();
    await community.dispose();
    await fixture.close();
  }
});

test("an in-flight confirmation does not resurrect an expired lease and block a replacement transport", async () => {
  const fixture = await startSwarmFixture();
  const community = await communityRuntime();
  let holdTouch = false;
  let touchPausedResolve: () => void = () => {};
  let touchResumeResolve: () => void = () => {};
  const touchPaused = new Promise<void>((resolve) => { touchPausedResolve = resolve; });
  const touchResume = new Promise<void>((resolve) => { touchResumeResolve = resolve; });
  const wrappedDb = {
    ...community.db,
    batch: community.db.batch.bind(community.db),
    exec: community.db.exec.bind(community.db),
    dump: community.db.dump.bind(community.db),
    prepare(query: string) {
      const statement = community.db.prepare(query);
      const isTouchLease = query.includes("UPDATE live_swarm_publications SET lease_expires_at_ms=?, updated_at_ms=?");
      if (!isTouchLease) return statement;
      const wrapStatement = (target: D1PreparedStatement): D1PreparedStatement => ({
        ...target,
        bind(...values: unknown[]) {
          return wrapStatement(target.bind(...values));
        },
        first: target.first.bind(target),
        all: target.all.bind(target),
        raw: target.raw.bind(target),
        async run() {
          if (holdTouch) {
            holdTouch = false;
            touchPausedResolve();
            await touchResume;
          }
          return target.run();
        },
      });
      return wrapStatement(statement);
    },
  } as unknown as D1Database;
  const swarm = swarmConfiguration({
    LIVE_HOST_WALLET: publisher.address,
    LIVE_SWARM_NODE_URL: `http://127.0.0.1:${fixture.port}`,
    LIVE_SWARM_GATEWAY_URL: "https://gateway.fixture",
    LIVE_SWARM_POSTAGE_BATCH_ID: "22".repeat(32),
    LIVE_SWARM_FEED_PRIVATE_KEY: "11".repeat(32),
  })!;
  const transportOne = createSwarmLiveTransport(wrappedDb, community.media, swarm);
  let transportTwo: ReturnType<typeof createSwarmLiveTransport> | null = null;
  try {
    const broadcastId = crypto.randomUUID();
    const postId = `0x${"77".repeat(32)}`;
    const now = Date.now();
    const broadcast = {
      schema: "pirate.community-live-broadcast/1" as const,
      id: broadcastId,
      setupId: crypto.randomUUID(),
      communityId: baselineConfiguration.communityId,
      accountId: "host-account",
      postId,
      slug: `live-touch-expired-${broadcastId}`,
      postPath: `/posts/live-touch-expired-${broadcastId}/`,
      title: "Expired lease touch race",
      state: "live" as const,
      startedAtMs: now,
      replayUntilMs: now + 60_000,
      playlistPath: "live.m3u8" as const,
      mediaTransport: "swarm" as const,
      createdAtMs: now,
      updatedAtMs: now,
    };
    const put = async (target: ReturnType<typeof createSwarmLiveTransport>, path: string, content: string) => {
      const bytes = new TextEncoder().encode(content);
      await target.accept({ broadcast, path, bytes, contentType: "application/octet-stream" });
    };
    await put(transportOne, "init.m4s", "fixture-init");
    await transportOne.drain(broadcast);
    // Pause transportOne's touchLease() after segment-1.m4s confirms, expire the lease,
    // let the paused touchLease() SQL execute, then replace the transport and publish live.m3u8.
    holdTouch = true;
    await put(transportOne, "segment-1.m4s", "fixture-segment-one");
    await touchPaused;
    await community.db.prepare(
      `UPDATE live_swarm_publications SET lease_expires_at_ms=0 WHERE community_id=? AND broadcast_id=?`,
    ).bind(broadcast.communityId, broadcast.id).run();
    touchResumeResolve();
    await new Promise((resolve) => setTimeout(resolve, 40));
    const leaseRow = await community.db.prepare(
      `SELECT lease_expires_at_ms FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?`,
    ).bind(broadcast.communityId, broadcast.id).first<Record<string, unknown>>();
    assert.equal(Number(leaseRow?.lease_expires_at_ms ?? 0), 0, "touchLease must not extend an already-expired lease");
    transportOne.close();
    transportTwo = createSwarmLiveTransport(community.db, community.media, swarm);
    await put(transportTwo, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n');
    await waitFor(async () => (await community.db.prepare(
      `SELECT status FROM live_swarm_publication_events
       WHERE community_id=? AND broadcast_id=? AND kind='playlist' ORDER BY sequence DESC LIMIT 1`,
    ).bind(broadcast.communityId, broadcast.id).first<Record<string, unknown>>())?.status === "confirmed",
    "replacement transport did not publish playlist after in-flight touchLease");
    assert.equal(fixture.requests.filter((row) => row.startsWith("POST /soc/")).length, 1);
  } finally {
    holdTouch = false;
    touchResumeResolve();
    transportOne.close();
    transportTwo?.close();
    await community.dispose();
    await fixture.close();
  }
});

test("closing during an in-flight lease acquisition releases the lease for prompt replacement publication", async () => {
  const fixture = await startSwarmFixture();
  const community = await communityRuntime();
  let holdAcquire = false;
  let acquirePausedResolve: () => void = () => {};
  let acquireResumeResolve: () => void = () => {};
  const acquirePaused = new Promise<void>((resolve) => { acquirePausedResolve = resolve; });
  const acquireResume = new Promise<void>((resolve) => { acquireResumeResolve = resolve; });
  const wrappedDb = {
    ...community.db,
    batch: community.db.batch.bind(community.db),
    exec: community.db.exec.bind(community.db),
    dump: community.db.dump.bind(community.db),
    prepare(query: string) {
      const statement = community.db.prepare(query);
      const isAcquireLease = query.includes("UPDATE live_swarm_publications SET lease_owner=?, lease_expires_at_ms=?");
      if (!isAcquireLease) return statement;
      const wrapStatement = (target: D1PreparedStatement): D1PreparedStatement => ({
        ...target,
        bind(...values: unknown[]) {
          return wrapStatement(target.bind(...values));
        },
        first: target.first.bind(target),
        all: target.all.bind(target),
        raw: target.raw.bind(target),
        async run() {
          if (holdAcquire) {
            holdAcquire = false;
            acquirePausedResolve();
            await acquireResume;
          }
          return target.run();
        },
      });
      return wrapStatement(statement);
    },
  } as unknown as D1Database;
  const swarm = swarmConfiguration({
    LIVE_HOST_WALLET: publisher.address,
    LIVE_SWARM_NODE_URL: `http://127.0.0.1:${fixture.port}`,
    LIVE_SWARM_GATEWAY_URL: "https://gateway.fixture",
    LIVE_SWARM_POSTAGE_BATCH_ID: "22".repeat(32),
    LIVE_SWARM_FEED_PRIVATE_KEY: "11".repeat(32),
  })!;
  const transportOne = createSwarmLiveTransport(wrappedDb, community.media, swarm);
  let transportTwo: ReturnType<typeof createSwarmLiveTransport> | null = null;
  try {
    const broadcastId = crypto.randomUUID();
    const postId = `0x${"88".repeat(32)}`;
    const now = Date.now();
    const broadcast = {
      schema: "pirate.community-live-broadcast/1" as const,
      id: broadcastId,
      setupId: crypto.randomUUID(),
      communityId: baselineConfiguration.communityId,
      accountId: "host-account",
      postId,
      slug: `live-close-during-acquire-${broadcastId}`,
      postPath: `/posts/live-close-during-acquire-${broadcastId}/`,
      title: "Close during lease acquire",
      state: "live" as const,
      startedAtMs: now,
      replayUntilMs: now + 60_000,
      playlistPath: "live.m3u8" as const,
      mediaTransport: "swarm" as const,
      createdAtMs: now,
      updatedAtMs: now,
    };
    const put = async (target: ReturnType<typeof createSwarmLiveTransport>, path: string, content: string) => {
      const bytes = new TextEncoder().encode(content);
      await target.accept({ broadcast, path, bytes, contentType: "application/octet-stream" });
    };
    holdAcquire = true;
    await put(transportOne, "init.m4s", "fixture-init");
    await acquirePaused;
    transportOne.close();
    acquireResumeResolve();
    await transportOne.drain(broadcast);
    const leaseAfterClose = await community.db.prepare(
      `SELECT lease_owner, lease_expires_at_ms FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?`,
    ).bind(broadcast.communityId, broadcast.id).first<Record<string, unknown>>();
    assert.equal(leaseAfterClose?.lease_owner ?? null, null, "closed transport must release a lease acquired after close");
    assert.equal(Number(leaseAfterClose?.lease_expires_at_ms ?? 0), 0, "closed transport must clear lease expiry");
    assert.equal(fixture.requests.length, 0, "closed transport must not start any upload after acquiring late");

    transportTwo = createSwarmLiveTransport(community.db, community.media, swarm);
    await put(transportTwo, "segment-1.m4s", "fixture-segment-one");
    await put(transportTwo, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n');
    await waitFor(async () => (await community.db.prepare(
      `SELECT status FROM live_swarm_publication_events
       WHERE community_id=? AND broadcast_id=? AND kind='playlist' ORDER BY sequence DESC LIMIT 1`,
    ).bind(broadcast.communityId, broadcast.id).first<Record<string, unknown>>())?.status === "confirmed",
    "replacement transport did not promptly publish playlist after close-during-acquire");
    assert.equal(fixture.requests.filter((row) => row.startsWith("POST /soc/")).length, 1);
  } finally {
    holdAcquire = false;
    acquireResumeResolve();
    transportOne.close();
    transportTwo?.close();
    await community.dispose();
    await fixture.close();
  }
});

test("overlapping and late retry uploads keep one durable ingest identity per path revision", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const broadcast = await harness.startBroadcast("fixture-live-ingest-identity");
    const base = Date.now();
    const rows = async () => (await harness.community.db.prepare(
      `SELECT sequence,path,status FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? ORDER BY sequence`,
    ).bind(harness.configuration.communityId, broadcast.id).all<Record<string, unknown>>()).results;
    const confirmed = async (path: string) => waitFor(async () =>
      (await rows()).filter((row) => row.path === path).at(-1)?.status === "confirmed", `missing confirmation for ${path}`);
    await harness.upload(broadcast, "init.m4s", "fixture-init", base);
    await confirmed("init.m4s");
    await Promise.all([
      harness.upload(broadcast, "segment-1.m4s", "original-media", base + 1),
      harness.upload(broadcast, "segment-1.m4s", "original-media", base + 1),
    ]);
    await confirmed("segment-1.m4s");
    const mediaRows = (await rows()).filter((row) => row.path === "segment-1.m4s");
    assert.equal(mediaRows.length, 1, "overlapping identical media uploads must share one journal row");
    const openPlaylist = '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2.0,\nsegment-1.m4s\n';
    const closingPlaylist = openPlaylist + "#EXT-X-ENDLIST\n";
    await harness.upload(broadcast, "live.m3u8", openPlaylist, base + 2);
    await confirmed("live.m3u8");
    await harness.upload(broadcast, "live.m3u8", closingPlaylist, base + 3);
    await confirmed("live.m3u8");
    const writesWhenClosed = fixture.requests.filter((row) => row.startsWith("POST /soc/")).length;
    const rowsWhenClosed = (await rows()).filter((row) => row.path === "live.m3u8").length;
    await harness.upload(broadcast, "live.m3u8", openPlaylist, base + 2);
    await new Promise((resolve) => setTimeout(resolve, 750));
    const rowsAfterRetry = (await rows()).filter((row) => row.path === "live.m3u8").length;
    assert.equal(rowsAfterRetry, rowsWhenClosed, "a byte-identical late retry must not add a journal row");
    const end = await harness.end(broadcast);
    const endBody = await end!.json() as { broadcast?: { state?: string }, error?: string };
    const feedWritesAfterRetry = fixture.requests.filter((row) => row.startsWith("POST /soc/")).length;
    const directory = ".local/live-broadcast-product-20261128";
    await mkdir(directory, { recursive: true });
    await writeFile(`${directory}/live-ingest-identity.json`, JSON.stringify({
      schema: "pirate.live-ingest-identity/1",
      mediaRowCount: mediaRows.length,
      playlistRowsWhenClosed: rowsWhenClosed,
      playlistRowsAfterRetry: rowsAfterRetry,
      writesWhenClosed,
      feedWritesAfterRetry,
      endStatus: end!.status,
      endState: endBody.broadcast?.state,
      rows: await rows(),
    }, null, 2));
    assert.equal(end!.status, 200);
    assert.equal(endBody.broadcast?.state, "ended");
    assert.equal(feedWritesAfterRetry, writesWhenClosed, "the late older retry must not publish again");
    const olderRetryRequests = fixture.requestEvents.filter((row) =>
      row.type === "request" && row.method === "POST" && row.path === "/bzz" && String(row.name).startsWith("segment-1"));
    assert.equal(olderRetryRequests.length, 1, "the shared media row must upload to the node once");
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("a stale playlist revision cannot replace a newer confirmed revision", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const broadcast = await harness.startBroadcast("fixture-live-stale-revision");
    const base = Date.now();
    const rows = async () => (await harness.community.db.prepare(
      `SELECT sequence,path,status FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? ORDER BY sequence`,
    ).bind(harness.configuration.communityId, broadcast.id).all<Record<string, unknown>>()).results;
    const confirmed = async (path: string) => waitFor(async () =>
      (await rows()).filter((row) => row.path === path).at(-1)?.status === "confirmed", `missing confirmation for ${path}`);
    await harness.upload(broadcast, "init.m4s", "fixture-init", base);
    await harness.upload(broadcast, "segment-1.m4s", "fixture-segment", base + 1);
    const openPlaylist = '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2.0,\nsegment-1.m4s\n';
    const closingPlaylist = openPlaylist + "#EXT-X-ENDLIST\n";
    await harness.upload(broadcast, "live.m3u8", openPlaylist, base + 2);
    await confirmed("live.m3u8");
    await harness.upload(broadcast, "live.m3u8", closingPlaylist, base + 3);
    await confirmed("live.m3u8");
    const rowsBefore = (await rows()).length;
    const variedOlder = openPlaylist.replace("2.0", "1.9");
    await harness.upload(broadcast, "live.m3u8", variedOlder, base + 2);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal((await rows()).length, rowsBefore, "an older capture revision must not create a journal row");
    const end = await harness.end(broadcast);
    assert.equal(end!.status, 200);
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("a slow feed write publishes the newest queued playlist and skips the versions it superseded", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const broadcast = await harness.startBroadcast("fixture-live-coalesced-feed");
    const rows = async () => (await harness.community.db.prepare(
      `SELECT sequence,path,status FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? ORDER BY sequence`,
    ).bind(harness.configuration.communityId, broadcast.id).all<Record<string, unknown>>()).results;
    const playlist = (segments: number, closing = false) => '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n' +
      Array.from({ length: segments }, (_, index) => `#EXTINF:2.0,\nsegment-${index + 1}.m4s\n`).join("") +
      (closing ? "#EXT-X-ENDLIST\n" : "");
    fixture.holdSoc(true);
    await harness.upload(broadcast, "init.m4s", "fixture-init");
    await harness.upload(broadcast, "segment-1.m4s", "fixture-segment-1");
    await harness.upload(broadcast, "live.m3u8", playlist(1));
    await waitFor(() => fixture.requests.some((row) => row.startsWith("POST /soc/")), "first playlist write did not reach SOC");
    for (const segment of [2, 3, 4]) {
      await harness.upload(broadcast, `segment-${segment}.m4s`, `fixture-segment-${segment}`);
      await harness.upload(broadcast, "live.m3u8", playlist(segment));
    }
    await waitFor(async () => (await rows()).filter((row) => row.path === "segment-4.m4s").at(-1)?.status === "confirmed",
      "segment 4 was not confirmed");
    await new Promise((resolve) => setTimeout(resolve, 300));
    fixture.releaseHeldSoc();
    await waitFor(async () => {
      const playlists = (await rows()).filter((row) => row.path === "live.m3u8");
      return playlists.at(-1)?.status === "confirmed" && playlists.every((row) => row.status === "confirmed" || row.status === "skipped");
    }, "the newest playlist was not published");
    const statuses = (await rows()).filter((row) => row.path === "live.m3u8").map((row) => row.status);
    assert.deepEqual(statuses, ["confirmed", "skipped", "skipped", "confirmed"]);
    assert.equal(fixture.requests.filter((row) => row.startsWith("POST /soc/")).length, 2,
      "only the held write and the newest playlist reach the feed");
    await harness.upload(broadcast, "live.m3u8", playlist(4, true));
    const end = await harness.end(broadcast);
    assert.equal(end!.status, 200);
    const finalStatuses = (await rows()).filter((row) => row.path === "live.m3u8").map((row) => row.status);
    assert.equal(finalStatuses.at(-1), "confirmed", "the closing playlist is never skipped");
  } finally {
    fixture.releaseHeldSoc();
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

for (const failure of ["stall", "gateway"] as const) {
  test(`Swarm segment remains retryable after a ${failure} failure`, { timeout: 15_000 }, async (t) => {
    const fixture = await startSwarmFixture();
    let harnessRef: Awaited<ReturnType<typeof swarmServiceHarness>> | undefined;
    let cleanupPromise: Promise<void> | undefined;
    const cleanup = () => (cleanupPromise ??= (async () => {
      harnessRef?.closeTransport();
      try {
        await fixture.close();
      } finally {
        await harnessRef?.community.dispose();
      }
    })());
    t.after(cleanup);
    const h = await swarmServiceHarness(fixture);
    harnessRef = h;
    try {
      const b = await h.startBroadcast("fixture-media-deadline");
      const viewer = "/api/public/live/" + b.postId;
      await h.upload(b, "init.m4s", "init");
      await h.upload(b, "segment-1.m4s", "first");
      await h.upload(b, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2,\nsegment-1.m4s\n');
      await waitFor(async () => (await h.call(viewer))?.status === 200, "not admitted");
      const missing = await h.call(viewer + "/segment-2.m4s");
      assert.equal(missing?.status, 404);
      assert.deepEqual(await missing!.json(), { error: "live_media_not_found" });
      fixture.failNextMediaRead(failure);
      const start = performance.now();
      const unavailable = await h.call(viewer + "/segment-1.m4s");
      assert.ok(performance.now() - start < 6_000, "media read outlived the viewer deadline");
      assert.equal(unavailable?.status, 503);
      assert.deepEqual(await unavailable!.json(), { error: "live_media_unavailable" });
      assert.doesNotMatch(unavailable!.headers.get("cache-control") ?? "", /immutable/);
      assert.equal(await (await h.call(viewer + "/segment-1.m4s"))!.text(), "first");
    } finally {
      await cleanup();
    }
  });
}

test("a live-only playlist cannot finalize as replay until the closing playlist arrives", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const broadcast = await harness.startBroadcast("fixture-live-missing-closing-playlist");
    await harness.upload(broadcast, "init.m4s", "fixture-init");
    await harness.upload(broadcast, "segment-1.m4s", "fixture-segment");
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n');
    const firstEnd = await harness.end(broadcast);
    assert.equal(firstEnd!.status, 503);
    const firstBody = await firstEnd!.json() as { error?: string };
    assert.equal(firstBody.error, "live_closing_playlist_unconfirmed");
    const stored = await harness.community.db.prepare(
      `SELECT broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?`,
    ).bind(harness.configuration.communityId, broadcast.id).first<Record<string, unknown>>();
    assert.equal(JSON.parse(String(stored?.broadcast_json)).state, "live");
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n#EXT-X-ENDLIST\n');
    const retryEnd = await harness.end(broadcast);
    assert.equal(retryEnd!.status, 200);
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("packaged Live requires all five settings, hides Go live and refuses direct requests on partial config, reports privately, and keeps the community up", async (t) => {
  const fixture = await startSwarmFixture();
  const community = await communityRuntime({ installed: true });
  let envToClose: CommunityEnv | undefined;
  try {
  const designatedHost = privateKeyToAccount(`0x${"44".repeat(32)}`);
  const feedSecret = "99".repeat(32);
  const configuration = validateConfig({
    ...baselineConfiguration,
    controller: ownerController.address.toLowerCase(),
    publisher: publisher.address.toLowerCase(),
    policies: {
      ...baselineConfiguration.policies,
      admission: {
        version: UNREGISTERED_OWNER_POLICY_VERSION,
        sha256: UNREGISTERED_OWNER_POLICY_HASH,
      },
    },
  });
  const context = {
    communityId: configuration.communityId,
    origin: configuration.app.origin,
  };
  const completeSettings = {
    LIVE_HOST_WALLET: designatedHost.address,
    LIVE_SWARM_NODE_URL: `http://127.0.0.1:${fixture.port}`,
    LIVE_SWARM_GATEWAY_URL: `http://127.0.0.1:${fixture.port}`,
    LIVE_SWARM_POSTAGE_BATCH_ID: "22".repeat(32),
    LIVE_SWARM_FEED_PRIVATE_KEY: feedSecret,
  } as const;
  const makeEnv = (liveSettings: Partial<Record<keyof typeof completeSettings, string>>) =>
    ({
      DB: community.db,
      MEDIA: community.media,
      JOBS: { send: async () => undefined },
      ASSETS: {
        fetch: async () =>
          new Response("<main>Community</main>", {
            headers: { "content-type": "text/html" },
          }),
      },
      COMMUNITY_NAME: "Packaged Live Guard Community",
      PLAN_ID: "plan-live-guard",
      APPLICATION_PROFILE_HASH: `0x${"a".repeat(64)}`,
      COMMUNITY_PUBLISHER_PRIVATE_KEY: `0x${"12".repeat(32)}`,
      MANAGED_PROFILE_HASH: "managed-live-guard-fixture",
      ...liveSettings,
    }) as unknown as CommunityEnv;
  const posts = releasePostsFixture(publisher, configuration);
  const ports: CommunityDependencies = {
    deployment: {
      ...firstSong,
      origin: configuration.app.origin,
      posts: { ...firstSong.posts, address: configuration.postsContract },
      directoryProfile: {
        ...firstSong.directoryProfile,
        communityId: configuration.communityId,
        directory: configuration.directory,
        registry: configuration.registry,
      },
    },
    configuration: async () => configuration,
    freshConfiguration: async () => configuration,
    verifyLogin: verifyLoginOffline,
    creatorHealth: async () => false,
    publicReads: { client: posts.client, profile: posts.profile },
  };
  const signIn = async (account: typeof publisher) => {
    const challenge = await loginChallenge(community.db, context, account.address);
    const login = await loginVerify(
      community.db,
      context,
      challenge.id,
      await account.signMessage({ message: challenge.message }),
      verifyLoginOffline,
    );
    const cookie = login.cookie.split(";")[0]!;
    const session = await accountSession(
      new Request(context.origin + "/api/session", { headers: { cookie } }),
      community.db,
      context,
    );
    return {
      cookie,
      "x-csrf-token": login.csrf,
      origin: context.origin,
      accountId: session.account_id,
      account,
    };
  };
  const ownerAuth = await signIn(publisher);
  const hostAuth = await signIn(designatedHost);
  const otherAuth = await signIn(learner);
  const preExistingSetupId = crypto.randomUUID();
  await community.media.put(
    `live/${configuration.communityId}/setup/${preExistingSetupId}.json`,
    JSON.stringify({
      schema: "pirate.community-live/1",
      id: preExistingSetupId,
      communityId: configuration.communityId,
      accountId: hostAuth.accountId,
      title: "Pre-existing setup",
      replayHours: 72,
      createdAtMs: Date.now() - 1_000,
      updatedAtMs: Date.now() - 1_000,
    }),
    { httpMetadata: { contentType: "application/json" } },
  );
  const callApp = (
    env: CommunityEnv,
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ) =>
    communityFetch(
      new Request(context.origin + path, {
        method: init.method ?? "GET",
        headers: init.headers,
        body: init.body,
      }),
      env,
      ports,
    );
  const capturePrivateErrors = async (fn: () => Promise<void>) => {
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map((value) => String(value)).join(" "));
    };
    try {
      await fn();
    } finally {
      console.error = originalError;
    }
    return logged;
  };
  const assertCommunityHealthy = async (env: CommunityEnv) => {
    assert.equal((await callApp(env, "/")).status, 200);
    assert.equal((await callApp(env, "/health")).status, 200);
    assert.equal((await callApp(env, "/api/feed")).status, 200);
    assert.equal((await callApp(env, "/api/public/community")).status, 200);
    await communityScheduled(env, ports);
  };
    // 1. All five settings absent: supported install with Live off and no config error.
    const allAbsentEnv = makeEnv({});
    const absentLogs = await capturePrivateErrors(async () => {
      await assertCommunityHealthy(allAbsentEnv);
      for (const auth of [hostAuth, ownerAuth, otherAuth]) {
        const session = (await (
          await callApp(allAbsentEnv, "/api/session", { headers: { cookie: auth.cookie } })
        ).json()) as { communityId?: string; liveHost?: boolean };
        assert.equal(session.communityId, configuration.communityId);
        assert.equal(session.liveHost, false);
        const setup = await callApp(allAbsentEnv, "/api/live/setup", {
          method: "POST",
          headers: {
            cookie: auth.cookie,
            "x-csrf-token": auth["x-csrf-token"],
            origin: auth.origin,
            "content-type": "application/json",
          },
          body: JSON.stringify({ requestId: `absent-${auth.accountId.slice(0, 12)}`, title: "Off" }),
        });
        assert.equal(setup.status, 403);
        assert.deepEqual(await setup.json(), { error: "live_unavailable" });
      }
      const goLive = await callApp(allAbsentEnv, `/api/live/setup/${preExistingSetupId}/go-live`, {
        method: "POST",
        headers: {
          cookie: hostAuth.cookie,
          "x-csrf-token": hostAuth["x-csrf-token"],
          origin: hostAuth.origin,
        },
      });
      assert.equal(goLive.status, 403);
      assert.deepEqual(await goLive.json(), { error: "live_unavailable" });
    });
    assert.equal(absentLogs.length, 0, "all-absent install must not log a configuration error");

    // 2. Wallet-only: must never switch Live on or store media on community disk.
    const walletOnlyEnv = makeEnv({ LIVE_HOST_WALLET: designatedHost.address });
    const walletOnlyLogs = await capturePrivateErrors(async () => {
      await assertCommunityHealthy(walletOnlyEnv);
      const hostSession = (await (
        await callApp(walletOnlyEnv, "/api/session", { headers: { cookie: hostAuth.cookie } })
      ).json()) as { liveHost?: boolean };
      assert.equal(hostSession.liveHost, false);
      const setup = await callApp(walletOnlyEnv, "/api/live/setup", {
        method: "POST",
        headers: {
          cookie: hostAuth.cookie,
          "x-csrf-token": hostAuth["x-csrf-token"],
          origin: hostAuth.origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ requestId: "wallet-only-setup-refused", title: "Wallet only" }),
      });
      assert.equal(setup.status, 403);
      assert.deepEqual(await setup.json(), { error: "live_unavailable" });
      const goLive = await callApp(walletOnlyEnv, `/api/live/setup/${preExistingSetupId}/go-live`, {
        method: "POST",
        headers: {
          cookie: hostAuth.cookie,
          "x-csrf-token": hostAuth["x-csrf-token"],
          origin: hostAuth.origin,
        },
      });
      assert.equal(goLive.status, 403);
      assert.deepEqual(await goLive.json(), { error: "live_unavailable" });
    });
    assert.equal(walletOnlyLogs.length, 1);
    const walletOnlyEvent = JSON.parse(walletOnlyLogs[0]!) as {
      event: string;
      code: string;
      missing: string[];
      invalid: string[];
    };
    assert.equal(walletOnlyEvent.event, "live_configuration_error");
    assert.equal(walletOnlyEvent.code, "live_configuration_incomplete");
    assert.deepEqual(walletOnlyEvent.missing, [
      "LIVE_SWARM_NODE_URL",
      "LIVE_SWARM_GATEWAY_URL",
      "LIVE_SWARM_POSTAGE_BATCH_ID",
      "LIVE_SWARM_FEED_PRIVATE_KEY",
    ]);
    assert.deepEqual(walletOnlyEvent.invalid, []);

    // 3. Each individual missing setting out of the five.
    for (const omitted of Object.keys(completeSettings) as Array<keyof typeof completeSettings>) {
      const partial = { ...completeSettings };
      delete partial[omitted];
      const partialEnv = makeEnv(partial);
      const logs = await capturePrivateErrors(async () => {
        await assertCommunityHealthy(partialEnv);
        const hostSession = (await (
          await callApp(partialEnv, "/api/session", { headers: { cookie: hostAuth.cookie } })
        ).json()) as { liveHost?: boolean };
        assert.equal(hostSession.liveHost, false, `missing ${omitted} must hide Go live`);
        const setup = await callApp(partialEnv, "/api/live/setup", {
          method: "POST",
          headers: {
            cookie: hostAuth.cookie,
            "x-csrf-token": hostAuth["x-csrf-token"],
            origin: hostAuth.origin,
            "content-type": "application/json",
          },
          body: JSON.stringify({ requestId: `missing-${omitted.toLowerCase()}`, title: "Partial" }),
        });
        assert.equal(setup.status, 403, `missing ${omitted} must refuse setup`);
        assert.deepEqual(await setup.json(), { error: "live_unavailable" });
        const goLive = await callApp(partialEnv, `/api/live/setup/${preExistingSetupId}/go-live`, {
          method: "POST",
          headers: {
            cookie: hostAuth.cookie,
            "x-csrf-token": hostAuth["x-csrf-token"],
            origin: hostAuth.origin,
          },
        });
        assert.equal(goLive.status, 403, `missing ${omitted} must refuse go-live`);
        assert.deepEqual(await goLive.json(), { error: "live_unavailable" });
      });
      assert.equal(logs.length, 1, `missing ${omitted} must report one private configuration error`);
      assert.ok(!logs[0]!.includes(feedSecret), "private diagnostic must never print secret values");
      const event = JSON.parse(logs[0]!) as { code: string; missing: string[]; invalid: string[] };
      assert.equal(event.code, "live_configuration_incomplete");
      assert.deepEqual(event.missing, [omitted]);
      assert.deepEqual(event.invalid, []);
    }

    // 4. Invalid setting values: malformed, semantic key rejection (all-zero & >= curve order),
    // all-zero wallet/batch, non-loopback HTTP, and packaging-boundary HTTPS-only enforcement.
    const invalidCases: Array<{
      label: string;
      overrides: Partial<Record<keyof typeof completeSettings, string>>;
      expectedInvalid: string[];
      forbiddenLogSubstring?: string;
    }> = [
      {
        label: "malformed gateway URL and feed key",
        overrides: {
          LIVE_SWARM_GATEWAY_URL: "not-a-valid-url",
          LIVE_SWARM_FEED_PRIVATE_KEY: "bad-secret-value-never-printed",
        },
        expectedInvalid: ["LIVE_SWARM_GATEWAY_URL", "LIVE_SWARM_FEED_PRIVATE_KEY"],
        forbiddenLogSubstring: "bad-secret-value-never-printed",
      },
      {
        label: "all-zero 32-byte secp256k1 feed key",
        overrides: {
          LIVE_SWARM_FEED_PRIVATE_KEY: "00".repeat(32),
        },
        expectedInvalid: ["LIVE_SWARM_FEED_PRIVATE_KEY"],
        forbiddenLogSubstring: "00".repeat(32),
      },
      {
        label: "out-of-range secp256k1 feed key (>= curve order)",
        overrides: {
          LIVE_SWARM_FEED_PRIVATE_KEY: "ff".repeat(32),
        },
        expectedInvalid: ["LIVE_SWARM_FEED_PRIVATE_KEY"],
        forbiddenLogSubstring: "ff".repeat(32),
      },
      {
        label: "all-zero wallet and all-zero postage batch",
        overrides: {
          LIVE_HOST_WALLET: `0x${"00".repeat(20)}`,
          LIVE_SWARM_POSTAGE_BATCH_ID: "00".repeat(32),
        },
        expectedInvalid: ["LIVE_HOST_WALLET", "LIVE_SWARM_POSTAGE_BATCH_ID"],
      },
      {
        label: "non-loopback HTTP endpoints",
        overrides: {
          LIVE_SWARM_NODE_URL: "http://swarm-node.example",
          LIVE_SWARM_GATEWAY_URL: "http://swarm-gateway.example",
        },
        expectedInvalid: ["LIVE_SWARM_NODE_URL", "LIVE_SWARM_GATEWAY_URL"],
      },
      {
        label: "query-bearing Swarm base URLs",
        overrides: {
          LIVE_SWARM_NODE_URL: "https://swarm-node.example/base?region=test",
          LIVE_SWARM_GATEWAY_URL: "https://swarm-gateway.example/base?region=test",
        },
        expectedInvalid: ["LIVE_SWARM_NODE_URL", "LIVE_SWARM_GATEWAY_URL"],
      },
    ];
    for (const item of invalidCases) {
      const invalidEnv = makeEnv({ ...completeSettings, ...item.overrides });
      assert.equal(swarmConfiguration(invalidEnv), null, `${item.label} must not return a Swarm config`);
      const invalidLogs = await capturePrivateErrors(async () => {
        await assertCommunityHealthy(invalidEnv);
        const hostSession = (await (
          await callApp(invalidEnv, "/api/session", { headers: { cookie: hostAuth.cookie } })
        ).json()) as { liveHost?: boolean };
        assert.equal(hostSession.liveHost, false, `${item.label} must hide Go live`);
        const setup = await callApp(invalidEnv, "/api/live/setup", {
          method: "POST",
          headers: {
            cookie: hostAuth.cookie,
            "x-csrf-token": hostAuth["x-csrf-token"],
            origin: hostAuth.origin,
            "content-type": "application/json",
          },
          body: JSON.stringify({ requestId: `invalid-${item.expectedInvalid[0]!.toLowerCase()}`, title: "Invalid" }),
        });
        assert.equal(setup.status, 403, `${item.label} must refuse setup`);
        assert.deepEqual(await setup.json(), { error: "live_unavailable" });
      });
      // swarmConfiguration above already logged the private error for invalidEnv; check fresh env capture too.
      assert.equal(invalidLogs.length, 0);
      const freshInvalidEnv = makeEnv({ ...completeSettings, ...item.overrides });
      const freshLogs = await capturePrivateErrors(async () => {
        await assertCommunityHealthy(freshInvalidEnv);
        const hostSession = (await (
          await callApp(freshInvalidEnv, "/api/session", { headers: { cookie: hostAuth.cookie } })
        ).json()) as { liveHost?: boolean };
        assert.equal(hostSession.liveHost, false);
      });
      assert.equal(freshLogs.length, 1, `${item.label} must log one private configuration error`);
      if (item.forbiddenLogSubstring) {
        assert.ok(!freshLogs[0]!.includes(item.forbiddenLogSubstring), `${item.label} must never print secret bytes`);
      }
      assert.ok(!freshLogs[0]!.includes(feedSecret), "private diagnostic must never print feed secret");
      const invalidEvent = JSON.parse(freshLogs[0]!) as {
        code: string;
        missing: string[];
        invalid: string[];
      };
      assert.equal(invalidEvent.code, "live_configuration_invalid");
      assert.deepEqual(invalidEvent.missing, []);
      assert.deepEqual(invalidEvent.invalid, item.expectedInvalid);
    }
    // Shared semantic key validation in createSwarmLiveTransport and HTTPS-only packaging boundary.
    assert.throws(
      () =>
        createSwarmLiveTransport(community.db, community.media, {
          nodeUrl: completeSettings.LIVE_SWARM_NODE_URL,
          gatewayUrl: completeSettings.LIVE_SWARM_GATEWAY_URL,
          postageBatchId: completeSettings.LIVE_SWARM_POSTAGE_BATCH_ID,
          feedPrivateKey: "00".repeat(32),
        }),
      /invalid_swarm_feed_key/,
    );
    const httpsOnlyCheck = inspectLiveConfiguration(completeSettings, { allowLoopbackHttp: false });
    assert.equal(httpsOnlyCheck.status, "incomplete");
    assert.deepEqual(httpsOnlyCheck.invalid, ["LIVE_SWARM_NODE_URL", "LIVE_SWARM_GATEWAY_URL"]);
    const fourSwarmOnly = {
      LIVE_SWARM_NODE_URL: completeSettings.LIVE_SWARM_NODE_URL,
      LIVE_SWARM_GATEWAY_URL: completeSettings.LIVE_SWARM_GATEWAY_URL,
      LIVE_SWARM_POSTAGE_BATCH_ID: completeSettings.LIVE_SWARM_POSTAGE_BATCH_ID,
      LIVE_SWARM_FEED_PRIVATE_KEY: completeSettings.LIVE_SWARM_FEED_PRIVATE_KEY,
    };
    assert.equal(swarmConfiguration(fourSwarmOnly), null, "four Swarm settings without host wallet must not return a transport config");
    // Even with an unfinished expired Swarm publication in D1, four Swarm settings without host wallet
    // or an all-zero feed key must not start background publication traffic.
    const pendingBroadcastId = crypto.randomUUID();
    const pendingNow = Date.now() - 10_000;
    await community.db
      .prepare(
        `INSERT INTO live_swarm_publications
         (community_id,broadcast_id,feed_owner,feed_topic,gateway_url,next_sequence,lease_expires_at_ms,created_at_ms,updated_at_ms)
         VALUES (?,?,?,?,?,2,0,?,?)`,
      )
      .bind(
        configuration.communityId,
        pendingBroadcastId,
        "11".repeat(20),
        "22".repeat(32),
        completeSettings.LIVE_SWARM_GATEWAY_URL,
        pendingNow,
        pendingNow,
      )
      .run();
    await community.db
      .prepare(
        `INSERT INTO live_swarm_publication_events
         (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,attempts)
         VALUES (?,?,1,'init.m4s','media','pending',12,?,0)`,
      )
      .bind(configuration.communityId, pendingBroadcastId, pendingNow)
      .run();
    await capturePrivateErrors(async () => {
      await communityScheduled(makeEnv(fourSwarmOnly), ports);
      await communityScheduled(
        makeEnv({ ...completeSettings, LIVE_SWARM_FEED_PRIVATE_KEY: "00".repeat(32) }),
        ports,
      );
    });
    assert.equal(fixture.requests.length, 0, "partial or invalid Live config must never send background publication traffic to the node");
    await community.db
      .prepare(`DELETE FROM live_swarm_publication_events WHERE broadcast_id=?`)
      .bind(pendingBroadcastId)
      .run();
    await community.db
      .prepare(`DELETE FROM live_swarm_publications WHERE broadcast_id=?`)
      .bind(pendingBroadcastId)
      .run();

    // 5. Complete valid configuration: designated host goes live on Swarm; community owner and other wallets are refused.
    const completeEnv = makeEnv(completeSettings);
    envToClose = completeEnv;
    // A paid installation must not silently use the fixed-batch path, even
    // with an authenticated host and an existing setup.
    const selected: CommunityEnv = { ...completeEnv, LIVE_PAID_OWNER: "0x" + "2".repeat(40) };
    delete selected.LIVE_SWARM_POSTAGE_BATCH_ID;
    const missingReader = await communityFetch(new Request(
      context.origin + "/api/live/setup/" + preExistingSetupId + "/go-live", {
        method: "POST", headers: {
          cookie: hostAuth.cookie, origin: context.origin, "x-csrf-token": hostAuth["x-csrf-token"],
          "x-live-capture": crypto.randomUUID(),
        },
      },
    ), selected, ports);
    assert.equal(missingReader.status, 503);
    assert.deepEqual(await missingReader.json(), { error: "live_paid_reader_unavailable" });
    // A stray paid reader must never fall back to the fixed stamp.
    const partialPaid = { ...completeEnv, LIVE_PAID_RPC_A: "https://reader-a.invalid" };
    const partialSession = await callApp(partialPaid, "/api/session", { headers: { cookie: hostAuth.cookie } });
    assert.equal((await partialSession.json() as { liveHost: boolean }).liveHost, false);
    assert.equal((await callApp(partialPaid, "/api/live/setup", {
      method: "POST",
      headers: { cookie: hostAuth.cookie, origin: hostAuth.origin, "x-csrf-token": hostAuth["x-csrf-token"],
        "content-type": "application/json" },
      body: JSON.stringify({ requestId: "partial-paid-settings", title: "Incomplete" }),
    })).status, 503);
    const completeLogs = await capturePrivateErrors(async () => {
      await assertCommunityHealthy(completeEnv);
      const hostSession = (await (
        await callApp(completeEnv, "/api/session", { headers: { cookie: hostAuth.cookie } })
      ).json()) as { liveHost?: boolean; expiresAt?: number };
      assert.equal(hostSession.liveHost, true);
      assert.equal(typeof hostSession.expiresAt, "number");
      assert.ok(hostSession.expiresAt! > Date.now());
      for (const nonHost of [ownerAuth, otherAuth]) {
        const nonHostSession = (await (
          await callApp(completeEnv, "/api/session", { headers: { cookie: nonHost.cookie } })
        ).json()) as { liveHost?: boolean };
        assert.equal(nonHostSession.liveHost, false);
        const denied = await callApp(completeEnv, "/api/live/setup", {
          method: "POST",
          headers: {
            cookie: nonHost.cookie,
            "x-csrf-token": nonHost["x-csrf-token"],
            origin: nonHost.origin,
            "content-type": "application/json",
          },
          body: JSON.stringify({ requestId: `denied-${nonHost.accountId.slice(0, 12)}`, title: "Denied" }),
        });
        assert.equal(denied.status, 403);
        assert.deepEqual(await denied.json(), { error: "live_host_only" });
      }
      const capture = crypto.randomUUID();
      const created = await callApp(completeEnv, "/api/live/setup", {
        method: "POST",
        headers: {
          cookie: hostAuth.cookie,
          "x-csrf-token": hostAuth["x-csrf-token"],
          origin: hostAuth.origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ requestId: "complete-live-config-setup-1", title: "Designated musician live" }),
      });
      assert.equal(created.status, 201);
      const setup = ((await created.json()) as { setup: { id: string } }).setup;
      const started = await callApp(completeEnv, `/api/live/setup/${setup.id}/go-live`, {
        method: "POST",
        headers: {
          cookie: hostAuth.cookie,
          "x-csrf-token": hostAuth["x-csrf-token"],
          origin: hostAuth.origin,
          "x-live-capture": capture,
        },
      });
      assert.equal(started.status, 201);
      const broadcast = ((await started.json()) as { broadcast: { id: string; mediaTransport?: string } }).broadcast;
      assert.equal(broadcast.mediaTransport, "swarm");
      const ended = await callApp(completeEnv, `/api/live/broadcast/${broadcast.id}/end`, {
        method: "POST",
        headers: {
          cookie: hostAuth.cookie,
          "x-csrf-token": hostAuth["x-csrf-token"],
          origin: hostAuth.origin,
          "x-live-capture": capture,
          "content-type": "application/json",
        },
        body: "{}",
      });
      assert.equal(ended.status, 200);
    });
    assert.equal(completeLogs.length, 0, "complete valid configuration must not log errors");
    await checkPaidOrders(selected, ports, hostAuth, otherAuth, ownerAuth,
      learner.address.toLowerCase(), context.communityId, waitFor);
    await t.test("a committed host PUT stays retryable while a confirmed feed awaits admission", async (step) => {
      // Exercise the mounted owner route, including its normal configured writer.
      const capture = crypto.randomUUID();
      const account = {
        cookie: hostAuth.cookie, origin: hostAuth.origin,
        "x-csrf-token": hostAuth["x-csrf-token"],
      };
      const headers = { ...account, "x-live-capture": capture };
      const json = { ...account, "content-type": "application/json" };
      const created = await callApp(completeEnv, "/api/live/setup", {
        method: "POST", headers: json,
        body: JSON.stringify({ requestId: "capture-admission-outage", title: "Admission recovery" }),
      });
      assert.equal(created.status, 201);
      const { setup } = await created.json() as { setup: { id: string } };
      const started = await callApp(completeEnv, `/api/live/setup/${setup.id}/go-live`, { method: "POST", headers });
      assert.equal(started.status, 201);
      const { broadcast } = await started.json() as { broadcast: { id: string; postId: string } };
      const root = "/api/live/broadcast/" + broadcast.id;
      const publicPath = "/api/public/live/" + broadcast.postId;
      const put = (file: string, body: string, epoch: string = capture) => callApp(completeEnv, root + "/file/" + file, {
        method: "PUT", body, headers: {
          ...headers, "x-live-capture": epoch, "x-live-upload-order": "contiguous",
          "content-type": "application/octet-stream", "content-length": String(new TextEncoder().encode(body).length),
        },
      });
      const visible = async () => {
        const feed = await callApp(completeEnv, "/api/feed");
        assert.equal(feed.status, 200);
        const { livePosts } = await feed.json() as { livePosts: Array<{ postId: string }> };
        return livePosts.filter(row => row.postId === broadcast.postId).length;
      };
      const confirmed = async () => (await community.db.prepare(
        "SELECT path FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? AND status='confirmed' ORDER BY sequence",
      ).bind(context.communityId, broadcast.id).all<{ path: string }>()).results.map(row => row.path);
      const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2,\nsegment-1.m4s\n';
      // Only the transition to public visibility fails. The media store,
      // version journal, publisher and capture fences remain operational.
      await community.db.prepare(
        `CREATE TRIGGER hold_host_admission BEFORE UPDATE OF admission_state ON live_broadcasts
         WHEN OLD.admission_state='preparing' AND NEW.admission_state='live'
         BEGIN SELECT RAISE(ABORT,'admission temporarily unavailable'); END`,
      ).run();
      const first = ["init.m4s", "segment-1.m4s", "live.m3u8"];
      try {
        assert.equal((await put("init.m4s", "init")).status, 201);
        assert.equal((await put("segment-1.m4s", "one")).status, 201);
        assert.equal((await put("live.m3u8", playlist)).status, 201);
        await waitFor(async () => (await confirmed()).includes("live.m3u8"), "playlist did not confirm");
        assert.deepEqual(await confirmed(), first);
        const stale = await put("segment-1.m4s", "one", crypto.randomUUID());
        assert.equal(stale.status, 409);
        assert.deepEqual(await stale.json(), { error: "live_capture_changed" });
        assert.equal((await put("segment-1.m4s", "one")).status, 201);
        const conflict = await put("segment-1.m4s", "replacement");
        assert.equal(conflict.status, 409);
        assert.deepEqual(await conflict.json(), { error: "live_media_conflict" });
        assert.deepEqual(await confirmed(), first);
        assert.equal((await callApp(completeEnv, publicPath)).status, 404);
        assert.equal(await visible(), 0);
      } finally {
        await community.db.prepare("DROP TRIGGER hold_host_admission").run();
      }
      const status = await callApp(completeEnv, root, { headers: { cookie: hostAuth.cookie } });
      assert.equal(status.status, 200);
      const view = (await status.json() as { broadcast: { publication: { confirmedPlaylistUpdates: number } } }).broadcast;
      assert.equal(view.publication.confirmedPlaylistUpdates, 1);
      assert.equal((await callApp(completeEnv, publicPath)).status, 200);
      assert.equal(await visible(), 1);
      assert.equal((await put("live.m3u8", playlist + "#EXT-X-ENDLIST\n")).status, 201);
      const ended = await callApp(completeEnv, root + "/end", { method: "POST", headers: { ...json, "x-live-capture": capture }, body: "{}" });
      assert.equal(ended.status, 200);
      assert.equal((await put("segment-1.m4s", "one")).status, 409);
      const replay = await callApp(completeEnv, publicPath);
      assert.equal(replay.status, 200);
      const state = (await replay.json() as { broadcast: { state: string } }).broadcast.state;
      assert.equal(state, "ended");
      const paths = await confirmed();
      assert.deepEqual(paths, [...first, "live.m3u8"]);
      step.diagnostic(JSON.stringify({ schema: "live-admission-recovery/1", paths, state }));
    });
  } finally {
    if (envToClose) configuredSwarmLiveTransport(envToClose)?.close();
    await community.dispose();
    await fixture.close();
  }
});

for (const admitted of [true, false]) {
  test(`End fences an in-flight segment on a ${admitted ? "live" : "preparing"} broadcast`, { timeout: 35_000 }, async (t) => {
    const fixture = await startSwarmFixture();
    let pending: Promise<Response | null> | undefined;
    let held = false, release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let harnessRef: Awaited<ReturnType<typeof swarmServiceHarness>> | undefined;
    let cleanupPromise: Promise<void> | undefined;
    const cleanup = () => (cleanupPromise ??= (async () => {
      release();
      harnessRef?.closeTransport();
      try {
        await fixture.close();
      } finally {
        await pending?.catch(() => undefined);
        await harnessRef?.community.dispose();
      }
    })());
    t.after(cleanup);
    const harness = await swarmServiceHarness(fixture, async (operation, key) => {
      if (operation === "put" && key.includes("/swarm-version/") && key.endsWith("/segment-2.m4s")) {
        held = true;
        await gate;
      }
    });
    harnessRef = harness;
    try {
      const b = await harness.startBroadcast("fixture-live-upload-at-end");
      const base = Date.now();
      const playlist = '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2.0,\nsegment-1.m4s\n';
      if (admitted) {
        await harness.upload(b, "init.m4s", "fixture-init", base);
        await harness.upload(b, "segment-1.m4s", "fixture-first", base + 1);
        await harness.upload(b, "live.m3u8", playlist, base + 2);
        await waitFor(async () => (await harness.call("/api/public/live/" + b.postId))?.status === 200, "never admitted");
      }
      const bytes = new TextEncoder().encode("fixture-late");
      const put = () => harness.call(`/api/live/broadcast/${b.id}/file/segment-2.m4s`, "PUT", bytes, {
        ...harness.ownerHeaders, "content-type": "application/octet-stream", "content-length": String(bytes.length),
      });
      pending = put();
      await waitFor(async () => held, "media write never reached storage");
      if (admitted) await harness.upload(b, "live.m3u8", playlist + "#EXT-X-ENDLIST\n", base + 3);
      assert.equal((await harness.end(b))!.status, 200);
      release();
      const response = (await pending)!;
      const late = () => harness.community.db.prepare(
        "SELECT status FROM live_swarm_publication_events WHERE broadcast_id=? AND path='segment-2.m4s'",
      ).bind(b.id).first<{ status: string }>();
      const row = await late();
      if (row) await waitFor(async () => (await late())?.status === "confirmed", "unexpected late write never settled");
      assert.deepEqual({ delayed: response.status, journaled: !!row, fresh: (await put())!.status },
        { delayed: 409, journaled: false, fresh: 409 });
      assert.deepEqual(await response.json(), { error: "live_broadcast_ended" });
      assert.equal((await harness.call("/api/public/live/" + b.postId))!.status, admitted ? 200 : 404);
    } finally {
      await cleanup();
    }
  });
}

test("a sealed replay rejects uploads while End awaits an authority write retry", { timeout: 35_000 }, async (t) => {
  const fixture = await startSwarmFixture();
  let harnessRef: Awaited<ReturnType<typeof swarmServiceHarness>> | undefined;
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () => (cleanupPromise ??= (async () => {
    harnessRef?.closeTransport();
    try {
      await fixture.close();
    } finally {
      await harnessRef?.community.dispose();
    }
  })());
  t.after(cleanup);
  const harness = await swarmServiceHarness(fixture);
  harnessRef = harness;
  try {
    const b = await harness.startBroadcast("fixture-live-sealed-retry");
    await harness.upload(b, "init.m4s", "fixture-init");
    await harness.upload(b, "segment-1.m4s", "fixture-first");
    await harness.upload(b, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2.0,\nsegment-1.m4s\n#EXT-X-ENDLIST\n');
    await waitFor(async () => (await harness.call("/api/public/live/" + b.postId))?.status === 200, "never admitted");
    const { db } = harness.community;
    await db.prepare(
      `CREATE TRIGGER fixture_end_write_fault BEFORE UPDATE OF admission_state ON live_broadcasts
       WHEN NEW.admission_state='ended' BEGIN SELECT RAISE(ABORT,'fixture end unavailable'); END`,
    ).run();
    await assert.rejects(harness.end(b), /fixture end unavailable/);
    const seal = () => db.prepare(
      `SELECT final_sequence, final_feed_index, final_payload_sha256, final_confirmed_at_ms
       FROM live_swarm_publications WHERE broadcast_id=?`,
    ).bind(b.id).first<{ final_sequence: number }>();
    const before = await seal();
    assert.equal(before?.final_sequence, 3);
    const writes = () => fixture.requests.filter((row) => row.startsWith("POST /soc/")).length;
    const published = writes();
    assert.ok(published > 0);
    await db.prepare("DROP TRIGGER fixture_end_write_fault").run();
    harness.replaceTransport();
    const bytes = new TextEncoder().encode("fixture-late");
    const rejected = await harness.call(`/api/live/broadcast/${b.id}/file/segment-2.m4s`, "PUT", bytes, {
      ...harness.ownerHeaders, "content-type": "application/octet-stream", "content-length": String(bytes.length),
    });
    assert.equal(rejected!.status, 409);
    assert.equal((await harness.end(b))!.status, 200);
    assert.deepEqual(await seal(), before);
    assert.equal(writes(), published);
  } finally {
    await cleanup();
  }
});

test("End cannot seal a playlist superseded during verification", { timeout: 35_000 }, async (t) => {
  const fixture = await startSwarmFixture();
  let pending: Promise<Response | null> | undefined;
  let arm = false, held = false, release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let harnessRef: Awaited<ReturnType<typeof swarmServiceHarness>> | undefined;
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () => (cleanupPromise ??= (async () => {
    arm = false;
    release();
    harnessRef?.closeTransport();
    try {
      await fixture.close();
    } finally {
      await pending?.catch(() => undefined);
      await harnessRef?.community.dispose();
    }
  })());
  t.after(cleanup);
  const harness = await swarmServiceHarness(fixture, async (operation, key) => {
    if (arm && operation === "get" && key.endsWith("/00000003/live.m3u8")) {
      arm = false;
      held = true;
      await gate;
    }
  });
  harnessRef = harness;
  try {
    const b = await harness.startBroadcast("fixture-live-superseded-end");
    const playlist = '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2.0,\nsegment-1.m4s\n';
    await harness.upload(b, "init.m4s", "fixture-init");
    await harness.upload(b, "segment-1.m4s", "fixture-first");
    await harness.upload(b, "live.m3u8", playlist + "#EXT-X-ENDLIST\n");
    await waitFor(async () => (await harness.call("/api/public/live/" + b.postId))?.status === 200, "never admitted");
    arm = true;
    pending = harness.end(b);
    await waitFor(async () => held, "closing playlist never read");
    await harness.upload(b, "segment-2.m4s", "fixture-second");
    await harness.upload(b, "live.m3u8", playlist + "#EXTINF:2.0,\nsegment-2.m4s\n#EXT-X-ENDLIST\n");
    release();
    const rejected = (await pending)!;
    assert.equal(rejected.status, 503);
    assert.deepEqual(await rejected.json(), { error: "live_final_playlist_unconfirmed" });
    assert.equal((await harness.end(b))!.status, 200);
    const replay = await harness.call(`/api/public/live/${b.postId}/live.m3u8`);
    assert.equal(replay!.status, 200);
    const text = await replay!.text();
    assert.equal(text.match(/#EXTINF:/g)?.length, 2);
    assert.match(text, /#EXT-X-ENDLIST/);
  } finally {
    await cleanup();
  }
});

// Let a concurrent operation commit after host authorization but before the body arrives.
function delayedLiveBody(json: string, beforeRead: () => Promise<void>) {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      await beforeRead();
      controller.enqueue(new TextEncoder().encode(json));
      controller.close();
    },
  }, { highWaterMark: 0 });
}

for (const failed of [false, true]) {
  test(`Live heartbeat clock rollback preserves the capture deadline, failed=${failed}`, async (t) => {
    const fixture = await startSwarmFixture();
    const h = await swarmServiceHarness(fixture);
    try {
      const setup = await h.createSetup("fixture-clock-rollback");
      const headers = { ...h.ownerHeaders, "x-live-capture": crypto.randomUUID(), "content-type": "application/json" };
      const start = await h.call("/api/live/setup/" + setup.id + "/go-live", "POST", undefined, headers);
      const { broadcast } = await start!.json() as { broadcast: { id: string } };
      const host = "/api/live/broadcast/" + broadcast.id;
      const pulse = (failure: boolean) => h.call(host + "/heartbeat", "POST", JSON.stringify({ failed: failure }), headers);
      const row = () => h.community.db.prepare(
        "SELECT broadcast_json, revision, updated_at_ms FROM live_broadcasts WHERE broadcast_id=?",
      ).bind(broadcast.id).first<{ broadcast_json: string; revision: number; updated_at_ms: number }>();
      const last = Date.now() + 1_000;
      let now = last;
      t.mock.method(Date, "now", () => now);
      assert.equal((await pulse(false))?.status, 200);
      const before = await row();
      if (!failed) {
        now = last - 250;
        assert.equal((await pulse(false))?.status, 200);
        assert.deepEqual(await row(), before);
      }
      now = last - 5_000;
      assert.equal((await pulse(failed))?.status, 200);
      const after = await row();
      const capture = JSON.parse(after!.broadcast_json).hostCapture;
      assert.equal(capture.lastAtMs, last);
      assert.equal(capture.failedAtMs, failed ? now : undefined);
      assert.equal(after!.revision, before!.revision + Number(failed));
      assert.equal(after!.updated_at_ms, last);
      if (failed) {
        now += 1_000;
        const duplicate = await pulse(true);
        assert.equal(duplicate?.status, 200);
        assert.deepEqual(await duplicate!.json(), { received: true });
        assert.deepEqual(await row(), after);
        assert.equal((await pulse(false))?.status, 409);
      } else {
        now = last;
        assert.equal((await pulse(false))?.status, 200);
        assert.deepEqual(await row(), before);
      }
      now = failed ? capture.failedAtMs + 30_000 : last + 40_000;
      for (const suffix of ["/heartbeat", "/end"]) {
        const expired = await h.call(host + suffix, "POST", suffix === "/end" ? "{}" : '{"failed":false}', headers);
        assert.equal(expired?.status, 409);
        assert.deepEqual(await expired!.json(), { error: "live_capture_expired" });
      }
    } finally {
      h.closeTransport();
      await h.community.dispose();
      await fixture.close();
    }
  });
}

test("Live failed pulse uses the latest committed heartbeat to bound interruption", async (t) => {
  const fixture = await startSwarmFixture();
  const h = await swarmServiceHarness(fixture);
  try {
    const setup = await h.createSetup("fixture-delayed-failure");
    const headers = { ...h.ownerHeaders, "x-live-capture": crypto.randomUUID(), "content-type": "application/json" };
    const start = await h.call("/api/live/setup/" + setup.id + "/go-live", "POST", undefined, headers);
    const { broadcast } = await start!.json() as { broadcast: { id: string; startedAtMs: number } };
    const heartbeat = "/api/live/broadcast/" + broadcast.id + "/heartbeat";
    const last = broadcast.startedAtMs + 15_000;
    let now = last;
    t.mock.method(Date, "now", () => now);
    const failure = delayedLiveBody('{"failed":true}', async () => {
      assert.equal((await h.call(heartbeat, "POST", '{"failed":false}', headers))?.status, 200);
      now += 12_000;
    });
    assert.equal((await h.call(heartbeat, "POST", failure, headers))?.status, 200);
    const row = await h.community.db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
      .bind(broadcast.id).first<{ broadcast_json: string }>();
    const capture = JSON.parse(row!.broadcast_json).hostCapture;
    assert.equal(capture.lastAtMs, last);
    assert.equal(capture.failedAtMs, last + 10_000);
  } finally {
    h.closeTransport();
    await h.community.dispose();
    await fixture.close();
  }
});

function pauseLivePlaylist() {
  const pause = {
    next: undefined as (() => Promise<void>) | undefined,
    async afterStorage(operation: "get" | "put", key: string) {
      if (operation !== "get" || !key.endsWith("/live.m3u8") || !pause.next) return;
      const compete = pause.next;
      pause.next = undefined;
      await compete();
    },
  };
  return pause;
}

async function interruptedLive(h: Awaited<ReturnType<typeof swarmServiceHarness>>) {
  const setup = await h.createSetup("fixture-end-resume");
  const old = crypto.randomUUID(), fresh = crypto.randomUUID();
  const headers = (id: string) => ({ ...h.ownerHeaders, "x-live-capture": id, "content-type": "application/json" });
  const start = await h.call("/api/live/setup/" + setup.id + "/go-live", "POST", undefined, headers(old));
  const { broadcast: b } = await start!.json() as { broadcast: { id: string; postId: string } };
  const host = "/api/live/broadcast/" + b.id;
  const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2,\nsegment-1.m4s\n';
  const publish = async (id: string, content: string) => {
    for (const [file, bytes] of [["init.m4s", "init"], ["segment-1.m4s", content], ["live.m3u8", playlist]]) {
      const response = await h.call(host + "/file/" + file, "PUT", bytes, {
        ...headers(id), "content-type": "application/octet-stream", "content-length": String(bytes.length),
      });
      assert.equal(response?.status, 201);
    }
  };
  await publish(old, "first");
  await waitFor(async () => (await h.call("/api/public/live/" + b.postId))?.status === 200, "not admitted");
  const db = h.community.db;
  await waitFor(async () => !!await db.prepare(
    "SELECT 1 FROM live_swarm_publications WHERE broadcast_id=? AND lease_owner IS NULL",
  ).bind(b.id).first(), "publisher did not settle");
  assert.equal((await h.call(host + "/heartbeat", "POST", '{"failed":true}', headers(old)))?.status, 200);
  const active = await h.call("/api/live/active", "GET", undefined, headers(fresh));
  const { active: { revision } } = await active!.json() as { active: { revision: number } };
  const expire = () => db.prepare(
    "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.failedAtMs',?) WHERE broadcast_id=?",
  ).bind(Date.now() - 31_000, b.id).run();
  const recover = async () => {
    await expire();
    const recovery = createSwarmLiveTransport(db, h.community.media, h.swarm, { recoverOnStart: false });
    try { await recovery.recover(); } finally { recovery.close(); }
  };
  return { host, old, fresh, headers, publish, db, b, revision, expire, recover };
}

for (const race of ["duplicate", "competitor", "grace recovery", "database expiry"] as const) {
  test(`Live Resume race with ${race} preserves the winning authority`, { timeout: 35_000 }, async (t) => {
    const fixture = await startSwarmFixture();
    const pause = pauseLivePlaylist();
    let harnessRef: Awaited<ReturnType<typeof swarmServiceHarness>> | undefined;
    let cleanupPromise: Promise<void> | undefined;
    const cleanup = () => (cleanupPromise ??= (async () => {
      pause.next = undefined;
      harnessRef?.closeTransport();
      try {
        await fixture.close();
      } finally {
        await harnessRef?.community.dispose();
      }
    })());
    t.after(cleanup);
    const h = await swarmServiceHarness(fixture, pause.afterStorage);
    harnessRef = h;
    try {
      const { host, old, fresh, headers, db, b, revision, expire, recover } = await interruptedLive(h);
      const resume = (id: string) => h.call(host + "/resume", "POST", JSON.stringify({ revision }), headers(id));
      const authority = () => db.prepare(
        "SELECT broadcast_json,revision,admission_state FROM live_broadcasts WHERE broadcast_id=?",
      ).bind(b.id).first<{ broadcast_json: string; revision: number; admission_state: string }>();
      const winner = race === "competitor" ? crypto.randomUUID() : fresh;
      if (race === "database expiry") {
        // The service clock still sees grace. The database is already past the deadline.
        const behind = Date.now() - 2_000;
        await expire();
        t.mock.method(Date, "now", () => behind);
      } else if (race === "grace recovery") {
        pause.next = recover;
      } else {
        pause.next = async () => { assert.equal((await resume(winner))?.status, 200); };
      }
      const result = await resume(fresh);
      assert.equal(pause.next, undefined);
      const row = await authority();
      const saved = JSON.parse(row!.broadcast_json);
      if (race === "duplicate" || race === "competitor") {
        assert.equal(row!.revision, revision + 1);
        assert.equal(saved.hostCapture.id, winner);
        assert.equal(saved.hostCapture.continuation.revision, revision);
        if (race === "duplicate") {
          assert.equal(result?.status, 200);
          assert.deepEqual(await result!.json(), await (await resume(fresh))!.json());
        } else {
          assert.equal(result?.status, 409);
          assert.deepEqual(await result!.json(), { error: "live_capture_changed" });
        }
      } else {
        assert.equal(result?.status, 409);
        assert.deepEqual(await result!.json(), { error: "live_capture_expired" });
        assert.equal(saved.hostCapture.id, old);
        assert.equal(row!.admission_state, race === "grace recovery" ? "ended" : "live");
      }
    } finally {
      await cleanup();
    }
  });
}

for (const winner of ["Resume", "grace expiry", "replacement failure"] as const) {
  test(`End racing ${winner} respects the winning capture`, { timeout: 25_000 }, async (t) => {
    const fixture = await startSwarmFixture();
    const pause = pauseLivePlaylist();
    let harnessRef: Awaited<ReturnType<typeof swarmServiceHarness>> | undefined;
    let cleanupPromise: Promise<void> | undefined;
    const cleanup = () => (cleanupPromise ??= (async () => {
      pause.next = undefined;
      harnessRef?.closeTransport();
      try {
        await fixture.close();
      } finally {
        await harnessRef?.community.dispose();
      }
    })());
    t.after(cleanup);
    const h = await swarmServiceHarness(fixture, pause.afterStorage);
    harnessRef = h;
    try {
      const { host, old, fresh, headers, publish, db, b, revision, recover } = await interruptedLive(h);
      const resume = async () => {
        const resumed = await h.call(host + "/resume", "POST", JSON.stringify({ revision }), headers(fresh));
        assert.equal(resumed?.status, 200);
      };
      let body: BodyInit = "{}";
      if (winner === "replacement failure") {
        // The old request was authorized before Resume. Its finalizer will see the new failed playlist.
        body = delayedLiveBody("{}", async () => {
          await resume();
          fixture.setFailSoc(true);
          await publish(fresh, "second");
          await waitFor(async () => !!await db.prepare(
            "SELECT 1 FROM live_swarm_publication_events WHERE broadcast_id=? AND kind='playlist' AND status='failed'",
          ).bind(b.id).first(), "replacement playlist did not fail");
        });
      } else if (winner === "Resume") {
        pause.next = resume;
      } else {
        pause.next = recover;
      }
      const ended = await h.call(host + "/end", "POST", body, headers(old));
      assert.equal(pause.next, undefined);
      if (winner === "grace expiry") {
        assert.equal(ended?.status, 200);
        const { broadcast } = await ended!.json() as { broadcast: { state: string; endReason: string } };
        assert.equal(broadcast.state, "ended");
        assert.equal(broadcast.endReason, "grace_expired");
        const retry = await h.call(host + "/end", "POST", "{}", headers(old));
        assert.equal(retry?.status, 200);
        assert.deepEqual(await retry!.json(), { broadcast });
        const expired = await h.call(host + "/heartbeat", "POST", '{"failed":true}', headers(old));
        assert.equal(expired?.status, 409);
        assert.deepEqual(await expired!.json(), { error: "live_capture_expired" });
      } else {
        assert.equal(ended?.status, 409);
        assert.deepEqual(await ended!.json(), { error: "live_capture_changed" });
        const state = await db.prepare("SELECT final_error, final_sequence FROM live_swarm_publications WHERE broadcast_id=?")
          .bind(b.id).first<{ final_error: string | null; final_sequence: number | null }>();
        assert.equal(state!.final_error, null);
        assert.equal(state!.final_sequence, null);
        const stale = await h.call(host + "/heartbeat", "POST", '{"failed":false}', headers(old));
        assert.equal(stale?.status, 409);
        assert.deepEqual(await stale!.json(), { error: "live_capture_changed" });
        assert.equal((await h.call(host + "/heartbeat", "POST", '{"failed":false}', headers(fresh)))?.status, 200);
      }
    } finally {
      await cleanup();
    }
  });
}

test("Live host interruption survives transport replacement and only its capture can resume inside grace", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const setup = await harness.createSetup("fixture-heartbeat-interruption");
    const capture = crypto.randomUUID();
    const headers = { ...harness.ownerHeaders, "x-live-capture": capture };
    const started = await harness.call(`/api/live/setup/${setup.id}/go-live`, "POST", undefined, headers);
    assert.equal(started!.status, 201);
    const { broadcast: b } = await started!.json() as { broadcast: { id: string; postId: string } };
    const pulse = (id = capture, failed = false) => harness.call(`/api/live/broadcast/${b.id}/heartbeat`, "POST",
      JSON.stringify({ failed }), { ...headers, "content-type": "application/json", "x-live-capture": id });
    assert.equal((await pulse())?.status, 200);
    const send = async (path: string, value: string, id = capture) => {
      const bytes = new TextEncoder().encode(value);
      return harness.call(`/api/live/broadcast/${b.id}/file/${path}`, "PUT", bytes, {
        ...headers, "x-live-capture": id, "content-type": "application/octet-stream", "content-length": String(bytes.length),
      });
    };
    assert.equal((await send("init.m4s", "fixture-init"))!.status, 201);
    assert.equal((await send("segment-1.m4s", "fixture-first"))!.status, 201);
    const playlist = '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2.0,\nsegment-1.m4s\n';
    assert.equal((await send("live.m3u8", playlist))!.status, 201);
    const path = "/api/public/live/" + b.postId;
    await waitFor(async () => (await harness.call(path))?.status === 200, "never admitted");
    const view = async () => {
      const { broadcast } = await (await harness.call(path))!.json() as { broadcast: Record<string, unknown> };
      assert.equal(broadcast.state, "live");
      assert.equal(JSON.stringify(broadcast).includes(capture), false);
      assert.equal("hostCapture" in broadcast, false);
      return broadcast.interrupted;
    };
    const age = async (ms: number) => {
      await harness.community.db.prepare(
        "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?",
      ).bind(Date.now() - ms, b.id).run();
    };
    assert.equal(await view(), false);
    await age(11_000);
    harness.replaceTransport();
    assert.equal(await view(), true);
    const other = crypto.randomUUID();
    assert.equal((await pulse(other))!.status, 409);
    assert.equal((await send("segment-2.m4s", "other", other))!.status, 409);
    assert.equal((await harness.end(b))!.status, 409);
    assert.equal(await view(), true);
    assert.equal((await pulse())!.status, 200);
    assert.equal(await view(), false);
    await age(41_000);
    assert.equal((await pulse())!.status, 409);
    assert.equal((await send("segment-2.m4s", "late"))!.status, 409);
    assert.equal(await view(), true);
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

// The host's microphone, as viewers are told. Ways to fail, before the code:
// 1. Off is not shown, or stays after the host turned it on again.
// 2. A page from before this field is refused, and its live ends.
// 3. An interrupted live says the microphone is off, as if that were the cause.
// 4. The private capture leaks with it.
// 5. A value that is not true or false is stored.
test("viewers read that the host's microphone is off, until it is on again", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const setup = await harness.createSetup("fixture-live-mic-off");
    const capture = crypto.randomUUID();
    const headers = { ...harness.ownerHeaders, "x-live-capture": capture };
    const started = await harness.call(`/api/live/setup/${setup.id}/go-live`, "POST", undefined, headers);
    assert.equal(started!.status, 201);
    const { broadcast: b } = await started!.json() as { broadcast: { id: string; postId: string } };
    const beat = async (body: object) => (await harness.call(`/api/live/broadcast/${b.id}/heartbeat`, "POST",
      JSON.stringify(body), { ...headers, "content-type": "application/json" }))!.status;
    for (const [name, value] of [["init.m4s", "fixture-init"], ["segment-1.m4s", "fixture-first"],
      ["live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2.0,\nsegment-1.m4s\n']] as const) {
      const bytes = new TextEncoder().encode(value);
      assert.equal((await harness.call(`/api/live/broadcast/${b.id}/file/${name}`, "PUT", bytes, {
        ...headers, "content-type": "application/octet-stream", "content-length": String(bytes.length) }))!.status, 201);
    }
    const path = "/api/public/live/" + b.postId;
    await waitFor(async () => (await harness.call(path))?.status === 200, "never admitted");
    const micOff = async () => {
      const { broadcast } = await (await harness.call(path))!.json() as { broadcast: Record<string, unknown> };
      assert.equal(JSON.stringify(broadcast).includes(capture), false);
      assert.equal("hostCapture" in broadcast, false);
      return broadcast.micOff;
    };
    assert.equal(await beat({ failed: false }), 200);
    assert.equal(await micOff(), undefined);
    assert.equal(await beat({ failed: false, micOff: true }), 200);
    assert.equal(await micOff(), true);
    assert.equal(await beat({ failed: false, micOff: "yes" }), 400);
    assert.equal(await micOff(), true);
    assert.equal(await beat({ failed: false }), 200);
    assert.equal(await micOff(), undefined);
    assert.equal(await beat({ failed: false, micOff: true }), 200);
    assert.equal(await beat({ failed: true }), 200);
    assert.equal(await micOff(), undefined);
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

test("a reported Live capture failure interrupts immediately and a stale heartbeat cannot undo it", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    const setup = await harness.createSetup("fixture-live-capture-failed");
    const headers = { ...harness.ownerHeaders, "x-live-capture": crypto.randomUUID(), "content-type": "application/json" };
    const start = await harness.call(`/api/live/setup/${setup.id}/go-live`, "POST", undefined, headers);
    const { broadcast } = await start!.json() as { broadcast: { id: string } };
    const path = "/api/live/broadcast/" + broadcast.id;
    const beat = (failed: boolean) => harness.call(path + "/heartbeat", "POST", JSON.stringify({ failed }), headers);
    assert.equal((await beat(true))?.status, 200);
    assert.equal((await beat(false))?.status, 409);
    const read = await harness.call(path, "GET", undefined, headers);
    assert.equal((await read!.json() as { broadcast: { interrupted: boolean } }).broadcast.interrupted, true);
    assert.equal((await harness.call(path + "/end", "POST", "{}", headers))?.status, 200);
    const ended = await beat(true);
    assert.equal(ended?.status, 409);
    assert.deepEqual(await ended!.json(), { error: "live_broadcast_ended" });
    assert.equal((await beat(false))?.status, 409);
    await harness.startBroadcast("fixture-live-after-failure");
  } finally {
    harness.closeTransport();
    await harness.community.dispose();
    await fixture.close();
  }
});

for (const shape of ["empty", "missing", "stream", "closed", "unknown", "short", "tail", "gap", "long"] as const) {
  test(`host grace expiry preserves the recording boundary for ${shape}`, { timeout: 35_000 }, async (t) => {
    const fixture = await startSwarmFixture();
    let harnessRef: Awaited<ReturnType<typeof swarmServiceHarness>> | undefined;
    let activeRecovery: ReturnType<typeof createSwarmLiveTransport> | undefined;
    let cleanupPromise: Promise<void> | undefined;
    const cleanup = () => (cleanupPromise ??= (async () => {
      activeRecovery?.close();
      harnessRef?.closeTransport();
      try {
        await fixture.close();
      } finally {
        await harnessRef?.community.dispose();
      }
    })());
    t.after(cleanup);
    const h = await swarmServiceHarness(fixture);
    harnessRef = h;
    const { db, media } = h.community;
    const recover = async () => {
      const transport = createSwarmLiveTransport(db, media, h.swarm, { recoverOnStart: false });
      activeRecovery = transport;
      try {
        await transport.recover();
      } finally {
        transport.close();
        if (activeRecovery === transport) activeRecovery = undefined;
      }
    };
    try {
      const setup = await h.createSetup("fixture-grace-expiry-" + shape);
      const headers = { ...h.ownerHeaders, "x-live-capture": crypto.randomUUID() };
      const start = await h.call(`/api/live/setup/${setup.id}/go-live`, "POST", undefined, headers);
      const { broadcast: b } = await start!.json() as { broadcast: { id: string; postId: string } };
      const ownerPath = "/api/live/broadcast/" + b.id;
      const path = "/api/public/live/" + b.postId;
      const write = async (file: string, content: string, timing?: string) => {
        const bytes = new TextEncoder().encode(content);
        return h.call(ownerPath + "/file/" + file, "PUT", bytes, {
          ...headers, ...(timing ? { "x-live-segment-timing": timing } : {}), "content-type": "application/octet-stream", "content-length": String(bytes.byteLength),
        });
      };
      const feeds = () => fixture.requests.filter((request) => request.startsWith("POST /soc/")).length;
      let original = "";
      if (shape === "missing") {
        assert.equal((await write("live.m3u8", "#EXTM3U\n#EXTINF:2.0,\nsegment-1.m4s\n"))!.status, 201);
        await waitFor(async () => !(await db.prepare(
          "SELECT lease_owner FROM live_swarm_publications WHERE broadcast_id=?",
        ).bind(b.id).first<{ lease_owner: string | null }>())?.lease_owner, "publisher never settled");
      } else if (shape !== "empty") {
        assert.equal((await write("init.m4s", "fixture-init"))!.status, 201);
        assert.equal((await write("segment-1.m4s", "fixture-first"))!.status, 201);
        if (shape === "short") assert.equal((await write("segment-2.m4s", "fixture-second"))!.status, 201);
        const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2.0,\nsegment-1.m4s\n';
        assert.equal((await write("live.m3u8", playlist + (shape === "closed" ? "#EXT-X-ENDLIST\n" : "")))!.status, 201);
        await waitFor(async () => (await h.call(path))?.status === 200, "never admitted");
        original = await (await h.call(path + "/live.m3u8"))!.text();
        assert.match(original, /#EXTINF:2.0/);
        if (shape === "tail" || shape === "gap" || shape === "long") {
          if (shape === "gap") assert.equal((await write("segment-2.m4s", "ignored", "1.5,invalid"))!.status, 400);
          const segment = shape === "gap" ? "segment-3.m4s" : "segment-2.m4s";
          assert.equal((await write(segment, "fixture-tail", (shape === "long" ? "2.6" : "1.987123456789") + ",2026-12-13T03:00:01.231Z"))!.status, 201);
          await waitFor(async () => (await db.prepare(
            "SELECT status FROM live_swarm_publication_events WHERE broadcast_id=? AND path=?",
          ).bind(b.id, segment).first<{ status: string }>())?.status === "confirmed", "last segment never confirmed");
        }
        await waitFor(async () => !(await db.prepare(
          "SELECT lease_owner FROM live_swarm_publications WHERE broadcast_id=?",
        ).bind(b.id).first<{ lease_owner: string | null }>())?.lease_owner, "publisher never settled");
      }
      const age = (elapsed: number) => db.prepare(
        "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?",
      ).bind(Date.now() - elapsed, b.id).run();
      const owner = async () => (await (await h.call(ownerPath, "GET", undefined, headers))!.json() as {
        broadcast: { state: string; endReason?: string; replayPending?: boolean };
      }).broadcast;
      await age(15_000);
      await recover();
      assert.equal((await owner()).state, "live");
      const before = feeds();
      await age(41_000);
      fixture.setFailSoc(shape === "unknown");
      await recover();
      const ended = await owner();
      assert.equal(ended.state, "ended");
      assert.equal(ended.endReason, "grace_expired");
      assert.equal((await write("segment-2.m4s", "late"))!.status, 409);
      const after = feeds();
      assert.equal(after, before + Number(shape === "unknown" || shape === "stream" || shape === "tail" || shape === "long"));
      fixture.setFailSoc(false);
      await recover();
      assert.equal(feeds(), after, "ambiguous final feed writes are read back, never repeated");
      if (shape === "empty" || shape === "missing") {
        assert.equal((await h.call(path))!.status, 404);
      } else if (shape === "unknown" || shape === "short" || shape === "gap") {
        assert.equal((await owner()).replayPending, true);
        assert.equal((await h.call(path + "/live.m3u8"))!.status, 503);
      } else {
        const replay = await h.call(path + "/live.m3u8");
        assert.equal(replay!.status, 200);
        const text = await replay!.text();
        if (shape === "tail") {
          assert.ok(text.startsWith(original));
          assert.match(text.slice(original.length), /^#EXTINF:1\.987123456789,\n#EXT-X-PROGRAM-DATE-TIME:2026-12-13T03:00:01\.231Z\nhttps:\/\/gateway\.fixture\/bzz\/[a-f0-9]{64}\/\n#EXT-X-ENDLIST\n$/);
          assert.equal(await (await h.call(path + "/segment-2.m4s"))!.text(), "fixture-tail");
        } else if (shape === "long") {
          // One piece above the target must not cost the whole replay. The target names it.
          const raised = original.replace("#EXT-X-TARGETDURATION:2\n", "#EXT-X-TARGETDURATION:3\n");
          assert.notEqual(raised, original);
          assert.ok(text.startsWith(raised));
          assert.match(text.slice(raised.length), /^#EXTINF:2\.6,\n#EXT-X-PROGRAM-DATE-TIME:2026-12-13T03:00:01\.231Z\nhttps:\/\/gateway\.fixture\/bzz\/[a-f0-9]{64}\/\n#EXT-X-ENDLIST\n$/);
          assert.equal(await (await h.call(path + "/segment-2.m4s"))!.text(), "fixture-tail");
        } else {
          assert.equal(text, original + (shape === "closed" ? "" : "#EXT-X-ENDLIST\n"));
        }
        assert.ok(!(await owner()).replayPending);
      }
      await h.startBroadcast("fixture-next-after-expiry-" + shape);
    } finally {
      await cleanup();
    }
  });
}

for (const [tail, lostInit] of [[false, false], [true, false], [false, true]] as const) {
  test(`an interrupted host resumes the same Live post across cameras, confirmed tail=${tail}, missing init=${lostInit}`, { timeout: 45_000 }, async (t) => {
    const fixture = await startSwarmFixture();
    let pending: Promise<Response | null> | undefined;
    let held = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let harnessRef: Awaited<ReturnType<typeof swarmServiceHarness>> | undefined;
    let activeRecovery: ReturnType<typeof createSwarmLiveTransport> | undefined;
    let cleanupPromise: Promise<void> | undefined;
    const cleanup = () => (cleanupPromise ??= (async () => {
      release();
      activeRecovery?.close();
      harnessRef?.closeTransport();
      try {
        await fixture.close();
      } finally {
        await pending?.catch(() => undefined);
        await harnessRef?.community.dispose();
      }
    })());
    t.after(cleanup);
    const h = await swarmServiceHarness(fixture, async (operation, key) => {
      if (operation === "put" && key.includes("/swarm-version/") && key.endsWith("/segment-9.m4s")) {
        held = true;
        await gate;
      }
    });
    harnessRef = h;
    try {
      const setup = await h.createSetup("fixture-return-live-" + tail);
      const old = crypto.randomUUID(), fresh = crypto.randomUUID();
      const headers = (id: string) => ({ ...h.ownerHeaders, "x-live-capture": id, "content-type": "application/json" });
      const start = await h.call("/api/live/setup/" + setup.id + "/go-live", "POST", undefined, headers(old));
      const { broadcast: b } = await start!.json() as { broadcast: { id: string; postId: string } };
      const host = "/api/live/broadcast/" + b.id, viewer = "/api/public/live/" + b.postId;
      const send = (id: string, path: string, content: string) => {
        const bytes = new TextEncoder().encode(content);
        return h.call(host + "/file/" + path, "PUT", bytes, {
          ...headers(id), "content-length": String(bytes.length), "content-type": "application/octet-stream",
          "x-live-capture-completed-at-ms": String(id === old ? 9000 : 4000),
          ...(path.startsWith("segment-") ? { "x-live-segment-timing": "2,2026-12-13T04:00:02.000Z" } : {}),
        });
      };
      const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2,\nsegment-1.m4s\n';
      if (tail) assert.equal((await send(old, "live.m3u8", playlist + "#EXTINF:2,\nsegment-8.m4s\n"))?.status, 201);
      const read = () => h.call("/api/live/active", "GET", undefined, headers(fresh));
      const active = async () => {
        const result = await read();
        assert.equal(result?.status, 200);
        const text = await result!.text();
        assert.ok(!text.includes(old) && !text.includes(fresh));
        return JSON.parse(text).active;
      };
      const resume = (id: string, revision: number) => h.call(host + "/resume", "POST", JSON.stringify({ revision }), headers(id));
      const post = (id: string, action: string, body: string) => h.call(host + action, "POST", body, headers(id));
      const visible = async () => (await h.call(viewer + "/live.m3u8"))!.text();
      for (const [path, content] of [["init.m4s", "old-init"], ["segment-1.m4s", "first"], ["live.m3u8", playlist]] as const)
        assert.equal((await send(old, path, content))?.status, 201);
      await waitFor(async () => (await h.call(viewer))?.status === 200, "not admitted");
      const first = await visible();
      assert.equal((await h.call("/api/live/active"))?.status, 401);
      assert.equal((await active()).interrupted, false);
      assert.equal((await resume(fresh, (await active()).revision))?.status, 409);
      if (tail) assert.equal((await send(old, "segment-2.m4s", "second"))?.status, 201);
      pending = send(old, "segment-9.m4s", "stale");
      await waitFor(async () => held, "no delayed PUT");
      const db = h.community.db;
      await waitFor(async () => !!await db.prepare(
        "SELECT 1 FROM live_swarm_publications WHERE broadcast_id=? AND lease_owner IS NULL",
      ).bind(b.id).first(), "publisher did not settle");
      assert.equal((await post(old, "/heartbeat", '{"failed":true}'))?.status, 200);
      const item = await active();
      assert.ok(item.interrupted && item.id === b.id);
      assert.equal((await resume(fresh, item.revision - 1))?.status, 409);
      assert.equal((await resume(fresh, item.revision))?.status, 200);
      assert.equal((await resume(fresh, item.revision))?.status, 200);
      assert.equal((await resume(crypto.randomUUID(), item.revision))?.status, 409);
      release();
      assert.equal((await pending)?.status, 409);
      assert.equal(await db.prepare("SELECT 1 FROM live_swarm_publication_events WHERE broadcast_id=? AND path='segment-9.m4s'").bind(b.id).first(), null);
      assert.equal((await post(old, "/end", "{}"))?.status, 409);
      assert.equal((await post(old, "/heartbeat", '{"failed":false}'))?.status, 409);
      assert.equal((await active()).interrupted, false);
      h.replaceTransport();
      if (lostInit) {
        assert.equal((await send(fresh, "segment-1.m4s", "new-first"))?.status, 201);
        await waitFor(async () => !!await db.prepare(
          "SELECT 1 FROM live_swarm_publication_events WHERE broadcast_id=? AND path='segment-2.m4s' AND status='confirmed'",
        ).bind(b.id).first(), "missing segment");
        await db.prepare(
          "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?",
        ).bind(Date.now()-45_000, b.id).run();
        const recovery = createSwarmLiveTransport(db, h.community.media, h.swarm, { recoverOnStart: false });
        activeRecovery = recovery;
        try {
          await waitFor(async () => {
            await recovery.recover();
            return (await (await h.call(viewer))!.json() as { broadcast: { state: string } }).broadcast.state === "ended";
          }, "not ended");
        } finally {
          recovery.close();
          if (activeRecovery === recovery) activeRecovery = undefined;
        }
        assert.equal((await h.call(viewer + "/live.m3u8"))?.status, 503);
        return;
      }
      for (const [path, content] of [["init.m4s", "new-init"], ["segment-1.m4s", "new-first"], ["live.m3u8", playlist]] as const)
        assert.equal((await send(fresh, path, content))?.status, 201);
      await waitFor(async () => (await visible()).includes("#EXT-X-DISCONTINUITY"), "no continued playlist");
      const continued = await visible();
      assert.ok(continued.startsWith(first));
      assert.equal(continued.match(/#EXT-X-MAP:/g)?.length, 2);
      assert.equal(continued.match(/#EXTINF:/g)?.length, tail ? 3 : 2);
      assert.equal(await (await h.call(viewer + "/segment-1.m4s"))!.text(), "first");
      assert.equal(await (await h.call(viewer + (tail ? "/segment-3.m4s" : "/segment-2.m4s")))!.text(), "new-first");
      assert.equal((await send(fresh, "live.m3u8", playlist + "#EXT-X-ENDLIST\n"))?.status, 201);
      assert.equal((await post(fresh, "/end", "{}"))?.status, 200);
      assert.equal(await active(), null);
      assert.equal(await visible(), continued + "#EXT-X-ENDLIST\n");
    } finally {
      await cleanup();
    }
  });
}

test("go live rejects a host session ending within LIVE_MIN_SESSION_MS without touching a running Live", { timeout: 45_000 }, async (t) => {
  const fixture = await startSwarmFixture();
  const h = await swarmServiceHarness(fixture);
  t.after(async () => {
    h.closeTransport();
    await fixture.close();
    await h.community.dispose();
  });
  const setExpiry = (expiresAt: number) =>
    h.community.db.prepare("UPDATE community_sessions SET expires_at=?").bind(expiresAt).run();
  const capture = crypto.randomUUID();
  const headers = { ...h.ownerHeaders, "x-live-capture": capture, "content-type": "application/json" };

  // Ending inside LIVE_MIN_SESSION_MS: setup is refused before anything is paid.
  await setExpiry(Date.now() + LIVE_MIN_SESSION_MS - 60_000);
  const shortSetup = await h.call("/api/live/setup", "POST", JSON.stringify({ requestId: "expiring-live-setup-1", title: "Too short" }), headers);
  assert.equal(shortSetup?.status, 401);
  assert.deepEqual(await shortSetup!.json(), { error: "live_session_expiring" });

  // Enough remaining lifetime: setup succeeds.
  await setExpiry(Date.now() + LIVE_MIN_SESSION_MS + 60_000);
  const setup = await h.createSetup("expiring-live-setup-ok");

  // If the session later falls inside LIVE_MIN_SESSION_MS before go-live, starting a new broadcast is refused.
  await setExpiry(Date.now() + LIVE_MIN_SESSION_MS - 60_000);
  const shortStart = await h.call(`/api/live/setup/${setup.id}/go-live`, "POST", undefined, headers);
  assert.equal(shortStart?.status, 401);
  assert.deepEqual(await shortStart!.json(), { error: "live_session_expiring" });

  // Fresh sign-in allows starting the broadcast.
  await setExpiry(Date.now() + LIVE_MIN_SESSION_MS + 60_000);
  const started = await h.call(`/api/live/setup/${setup.id}/go-live`, "POST", undefined, headers);
  assert.equal(started?.status, 201);
  const { broadcast } = (await started!.json()) as { broadcast: { id: string } };

  // Once live, a session ending soon is never cut off: active, uploads, heartbeat and end still work.
  await setExpiry(Date.now() + 60_000);
  assert.equal((await h.call("/api/live/active", "GET", undefined, headers))?.status, 200);
  const put = (path: string, content: string) => {
    const bytes = new TextEncoder().encode(content);
    return h.call(`/api/live/broadcast/${broadcast.id}/file/${path}`, "PUT", bytes, {
      ...headers, "content-length": String(bytes.length), "content-type": "application/octet-stream",
    });
  };
  const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2,\nsegment-1.m4s\n#EXT-X-ENDLIST\n';
  assert.equal((await put("init.m4s", "init"))?.status, 201);
  assert.equal((await put("segment-1.m4s", "seg"))?.status, 201);
  assert.equal((await put("live.m3u8", playlist))?.status, 201);
  assert.equal((await h.call(`/api/live/broadcast/${broadcast.id}/heartbeat`, "POST", '{"failed":false}', headers))?.status, 200);
  assert.equal((await h.call(`/api/live/broadcast/${broadcast.id}/end`, "POST", "{}", headers))?.status, 200);
});
