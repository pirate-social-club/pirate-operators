// Authenticated owner authority and anonymous public readback for the local
// live service. D1, R2, cookies, CSRF and owner-message cryptography are real;
// funding progression and media publication remain local fixtures.
import test from "node:test";
import http from "node:http";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { keccak256, type Hex } from "viem";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { CommunityError, hashJson } from "../packages/community/common.ts";
import { validateConfig } from "../packages/community/config-manifest.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { communityLiveApi, liveFeedPosts } from "../services/community-live.ts";
import { communityScheduled } from "../services/community-application.ts";
import { createSwarmLiveTransport, swarmConfiguration } from "../services/community-live-swarm.ts";
import { communityRuntime } from "./community-runtime.ts";
import {
  configuration as baselineConfiguration,
  publisher,
} from "./fixtures/release-admission.ts";
import { ownerController } from "./fixtures/owner-song-job.ts";

const learner = privateKeyToAccount(`0x${"33".repeat(32)}`);

test("live publication requires the authorized community owner and the post URL reads live then replay anonymously", async () => {
  const community = await communityRuntime();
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
    const ownerHeaders = await signIn(publisher),
      learnerHeaders = await signIn(learner);
    const authority = async () => ({
      config: configuration,
      ports: { ownerAuthorization },
    });
    const call = async (
      path: string,
      method = "GET",
      body?: BodyInit,
      headers: Record<string, string> = {},
    ) => {
      try {
        return await communityLiveApi(
          new Request(context.origin + path, { method, headers, body }),
          { DB: community.db, MEDIA: community.media },
          context,
          (value, status = 200) => Response.json(value, { status }),
          authority,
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
    assert.deepEqual(await learnerResponse!.json(), { error: "owner_publication_only" });
    const created = await call(
      "/api/live/setup",
      "POST",
      createBody,
      jsonHeaders(ownerHeaders),
    );
    assert.equal(created!.status, 201);
    const createdBody = await created!.json() as { setup: { id: string; phase: string } };
    assert.equal(createdBody.setup.phase, "waiting");

    const setupKey = `live/${configuration.communityId}/setup/${createdBody.setup.id}.json`,
      storedObject = await community.media.get(setupKey);
    assert.ok(storedObject);
    const stored = JSON.parse(await storedObject.text()) as { createdAtMs: number };
    stored.createdAtMs -= 9_000;
    await community.media.put(setupKey, JSON.stringify(stored));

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

    const failedCreate = await call(
      "/api/live/setup",
      "POST",
      JSON.stringify({ requestId: "fixture-live-create-unplayable", title: "Unplayable live" }),
      jsonHeaders(ownerHeaders),
    );
    assert.equal(failedCreate!.status, 201);
    const failedSetup = (await failedCreate!.json() as { setup: { id: string } }).setup;
    const failedSetupKey = `live/${configuration.communityId}/setup/${failedSetup.id}.json`;
    const failedSetupObject = JSON.parse(await (await community.media.get(failedSetupKey))!.text()) as { createdAtMs: number };
    failedSetupObject.createdAtMs -= 9_000;
    await community.media.put(failedSetupKey, JSON.stringify(failedSetupObject));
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
    };
    const swarm = swarmConfiguration({
      LIVE_SWARM_NODE_URL: `http://127.0.0.1:${(bee.address() as { port: number }).port}`,
      LIVE_SWARM_GATEWAY_URL: "https://gateway.fixture",
      LIVE_SWARM_POSTAGE_BATCH_ID: "22".repeat(32),
      LIVE_SWARM_FEED_PRIVATE_KEY: "11".repeat(32),
    })!;
    const liveTransport = createSwarmLiveTransport(community.db, community.media, swarm);
    const authority = async () => ({ config: configuration, ports: { ownerAuthorization, liveTransport } });
    const call = async (path: string, method = "GET", body?: BodyInit, headers: Record<string, string> = {}) => {
      try {
        return await communityLiveApi(
          new Request(context.origin + path, { method, headers, body }),
          { DB: community.db, MEDIA: community.media }, context,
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
    const setupKey = `live/${configuration.communityId}/setup/${setup.id}.json`;
    const storedObject = await community.media.get(setupKey);
    const storedSetup = JSON.parse(await storedObject!.text()) as { createdAtMs: number };
    storedSetup.createdAtMs -= 9_000;
    await community.media.put(setupKey, JSON.stringify(storedSetup));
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
    await community.dispose();
    bee.closeAllConnections();
    await new Promise<void>((resolve) => bee.close(() => resolve()));
  }
});

interface SwarmFixtureControls {
  readonly port: number;
  readonly requests: string[];
  readonly requestEvents: Array<Record<string, unknown>>;
  readonly feeds: Map<string, { payload: Buffer; index: number }>;
  setFailSoc(value: boolean): void;
  holdSoc(value: boolean): void;
  holdBzz(value: boolean): void;
  releaseBzz(count: number): void;
  loseBzzAck(name: string): void;
  dropHeldSoc(): void;
  acceptHeldSocAndLoseAck(): void;
  close(): Promise<void>;
}
async function startSwarmFixture(): Promise<SwarmFixtureControls> {
  const uploads = new Map<string, Buffer>(), socChunks = new Map<string, Buffer>(),
    feeds = new Map<string, { payload: Buffer; index: number }>(), requests: string[] = [],
    requestEvents: Array<Record<string, unknown>> = [];
  let failSoc = false, holdSoc = false, holdBzzUploads = false, loseAcceptedSoc = false;
  const held: Array<() => void> = [], heldBzz: Array<() => void> = [], lostBzzNames = new Set<string>();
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
        requestEvents.push({
          type: "request", atMs: Date.now(), method: request.method, path: url.pathname,
          name: url.searchParams.get("name") ?? undefined, bytes: body.byteLength,
        });
        if (request.method === "POST" && url.pathname === "/bzz") {
          if (holdBzzUploads) await new Promise<void>((resolve) => heldBzz.push(resolve));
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
          requestEvents.push({
            type: "public-fetch", atMs: Date.now(), method: request.method, path: url.pathname,
            reference, status: data ? 200 : 404, bytes: data?.byteLength ?? 0,
          });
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
          else send();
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
    setFailSoc(value) { failSoc = value; },
    holdSoc(value) { holdSoc = value; },
    holdBzz(value) {
      holdBzzUploads = value;
      if (!value) while (heldBzz.length) heldBzz.shift()!();
    },
    releaseBzz(count) {
      for (let index = 0; index < count && heldBzz.length; index++) heldBzz.shift()!();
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
      while (heldBzz.length) heldBzz.shift()!();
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
async function swarmServiceHarness(fixture: SwarmFixtureControls) {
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
  const ownerHeaders = {
    cookie: login.cookie.split(";")[0]!,
    "x-csrf-token": login.csrf,
    origin: context.origin,
  };
  const swarm = swarmConfiguration({
    LIVE_SWARM_NODE_URL: `http://127.0.0.1:${fixture.port}`,
    LIVE_SWARM_GATEWAY_URL: "https://gateway.fixture",
    LIVE_SWARM_POSTAGE_BATCH_ID: "22".repeat(32),
    LIVE_SWARM_FEED_PRIVATE_KEY: "11".repeat(32),
  })!;
  let liveTransport = createSwarmLiveTransport(community.db, community.media, swarm), transportEnabled = true;
  const authority = async () => ({ config: configuration, ports: { ownerAuthorization, liveTransport: transportEnabled ? liveTransport : undefined } });
  const call = async (path: string, method = "GET", body?: BodyInit, headers: Record<string, string> = {}) => {
    try {
      return await communityLiveApi(
        new Request(context.origin + path, { method, headers, body }),
        { DB: community.db, MEDIA: community.media }, context,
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
    const setupKey = `live/${configuration.communityId}/setup/${setup.id}.json`;
    const storedObject = await community.media.get(setupKey);
    const storedSetup = JSON.parse(await storedObject!.text()) as { createdAtMs: number };
    storedSetup.createdAtMs -= 9_000;
    await community.media.put(setupKey, JSON.stringify(storedSetup));
    return setup;
  };
  const startBroadcast = async (requestId: string) => {
    const setup = await createSetup(requestId);
    const started = await call(`/api/live/setup/${setup.id}/go-live`, "POST", undefined, ownerHeaders);
    assert.equal(started!.status, 201);
    return (await started!.json() as { broadcast: { id: string; postId: string } }).broadcast;
  };
  const upload = async (broadcast: { id: string }, path: string, body: string) => {
    const bytes = new TextEncoder().encode(body);
    const response = await call(`/api/live/broadcast/${broadcast.id}/file/${path}`, "PUT", bytes, {
      ...ownerHeaders, "content-type": "application/octet-stream", "content-length": String(bytes.byteLength),
    });
    assert.equal(response!.status, 201);
  };
  const end = async (broadcast: { id: string }) => call(
    `/api/live/broadcast/${broadcast.id}/end`, "POST", "{}",
    { ...ownerHeaders, "content-type": "application/json" },
  );
  return {
    community, configuration, swarm, call, createSetup, startBroadcast, upload, end, ownerHeaders,
    replaceTransport() {
      liveTransport.close();
      liveTransport = createSwarmLiveTransport(community.db, community.media, swarm);
    },
    closeTransport() {
      liveTransport.close();
    },
    setTransportEnabled(value: boolean) {
      transportEnabled = value;
    },
  };
}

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
    await harness.community.dispose();
    await fixture.close();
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
    await harness.community.dispose();
    await fixture.close();
  }
});

test("one active broadcast is enforced and an empty unpublished start releases the community", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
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
    const directory = ".local/live-broadcast-product-20261128";
    await mkdir(directory, { recursive: true });
    await writeFile(`${directory}/live-scheduler-lease-recovery.json`, JSON.stringify({
      schema: "pirate.live-scheduler-lease-recovery/1",
      before,
      after,
      schedulerOwnedRecoveryMs: schedulerReturnedAtMs - schedulerStartedAtMs,
      nodeMediaRequests: fixture.requests.filter((row) => row === "POST /bzz").length,
      feedWrites,
      publicStatus: publicResponse!.status,
    }, null, 2));
  } finally {
    fixture.holdBzz(false);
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
    await harness.community.dispose();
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
    await harness.community.dispose();
    await fixture.close();
  }
});

test("enabling Swarm later preserves playback for a broadcast created in local storage mode", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    harness.setTransportEnabled(false);
    const broadcast = await harness.startBroadcast("fixture-live-local-preserved");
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
    await waitFor(() => fixture.requests.filter((row) => row === "POST /bzz").length >= 2, "initial media uploads did not reach the node fixture");
    fixture.releaseBzz(2);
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
  } finally {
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
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n#EXTINF:1.0,\nsegment-2.m4s\n');
    await waitFor(async () => {
      const rows = (await harness.community.db.prepare(
        `SELECT path,status,attempts FROM live_swarm_publication_events
         WHERE community_id=? AND broadcast_id=? AND kind='media' ORDER BY sequence`,
      ).bind(harness.configuration.communityId, broadcast.id).all<Record<string, unknown>>()).results;
      return rows.length === 3 && rows.every((row) => row.status === "confirmed");
    }, "lost ordinary upload acknowledgement was not retried");
    const rows = (await harness.community.db.prepare(
      `SELECT path,status,attempts,reference,byte_length FROM live_swarm_publication_events
       WHERE community_id=? AND broadcast_id=? AND kind='media' ORDER BY sequence`,
    ).bind(harness.configuration.communityId, broadcast.id).all<Record<string, unknown>>()).results;
    const segmentOneRequests = fixture.requestEvents.filter((row) => row.type === "request" && row.method === "POST" && row.path === "/bzz" && row.name === "segment-1.m4s");
    const segmentTwoRequests = fixture.requestEvents.filter((row) => row.type === "request" && row.method === "POST" && row.path === "/bzz" && row.name === "segment-2.m4s");
    assert.equal(segmentOneRequests.length, 2);
    assert.equal(segmentTwoRequests.length, 1);
    assert.equal(segmentOneRequests[0]?.bytes, segmentOneRequests[1]?.bytes);
    assert.equal(rows.filter((row) => row.path === "segment-1.m4s").length, 1);
    assert.equal(rows.find((row) => row.path === "segment-2.m4s")?.attempts, 1);
    const directory = ".local/live-broadcast-product-20261128";
    await mkdir(directory, { recursive: true });
    await writeFile(`${directory}/live-upload-retry.json`, JSON.stringify({
      schema: "pirate.live-upload-retry/1",
      rows,
      segmentOneLogicalRows: rows.filter((row) => row.path === "segment-1.m4s").length,
      segmentOneRequestBytes: segmentOneRequests.map((row) => row.bytes),
      segmentTwoRequestBytes: segmentTwoRequests.map((row) => row.bytes),
      feedWrites: fixture.requests.filter((row) => row.startsWith("POST /soc/")).length,
    }, null, 2));
// Authenticated owner authority and anonymous public readback for the local
// live service. D1, R2, cookies, CSRF and owner-message cryptography are real;
// funding progression and media publication remain local fixtures.
import test from "node:test";
import http from "node:http";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { keccak256, type Hex } from "viem";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { CommunityError, hashJson } from "../packages/community/common.ts";
import { validateConfig } from "../packages/community/config-manifest.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { communityLiveApi, liveFeedPosts } from "../services/community-live.ts";
import { communityScheduled } from "../services/community-application.ts";
import { createSwarmLiveTransport, swarmConfiguration } from "../services/community-live-swarm.ts";
import { communityRuntime } from "./community-runtime.ts";
import {
  configuration as baselineConfiguration,
  publisher,
} from "./fixtures/release-admission.ts";
import { ownerController } from "./fixtures/owner-song-job.ts";

const learner = privateKeyToAccount(`0x${"33".repeat(32)}`);

test("live publication requires the authorized community owner and the post URL reads live then replay anonymously", async () => {
  const community = await communityRuntime();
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
    const ownerHeaders = await signIn(publisher),
      learnerHeaders = await signIn(learner);
    const authority = async () => ({
      config: configuration,
      ports: { ownerAuthorization },
    });
    const call = async (
      path: string,
      method = "GET",
      body?: BodyInit,
      headers: Record<string, string> = {},
    ) => {
      try {
        return await communityLiveApi(
          new Request(context.origin + path, { method, headers, body }),
          { DB: community.db, MEDIA: community.media },
          context,
          (value, status = 200) => Response.json(value, { status }),
          authority,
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
    assert.deepEqual(await learnerResponse!.json(), { error: "owner_publication_only" });
    const created = await call(
      "/api/live/setup",
      "POST",
      createBody,
      jsonHeaders(ownerHeaders),
    );
    assert.equal(created!.status, 201);
    const createdBody = await created!.json() as { setup: { id: string; phase: string } };
    assert.equal(createdBody.setup.phase, "waiting");

    const setupKey = `live/${configuration.communityId}/setup/${createdBody.setup.id}.json`,
      storedObject = await community.media.get(setupKey);
    assert.ok(storedObject);
    const stored = JSON.parse(await storedObject.text()) as { createdAtMs: number };
    stored.createdAtMs -= 9_000;
    await community.media.put(setupKey, JSON.stringify(stored));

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

    const failedCreate = await call(
      "/api/live/setup",
      "POST",
      JSON.stringify({ requestId: "fixture-live-create-unplayable", title: "Unplayable live" }),
      jsonHeaders(ownerHeaders),
    );
    assert.equal(failedCreate!.status, 201);
    const failedSetup = (await failedCreate!.json() as { setup: { id: string } }).setup;
    const failedSetupKey = `live/${configuration.communityId}/setup/${failedSetup.id}.json`;
    const failedSetupObject = JSON.parse(await (await community.media.get(failedSetupKey))!.text()) as { createdAtMs: number };
    failedSetupObject.createdAtMs -= 9_000;
    await community.media.put(failedSetupKey, JSON.stringify(failedSetupObject));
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
    };
    const swarm = swarmConfiguration({
      LIVE_SWARM_NODE_URL: `http://127.0.0.1:${(bee.address() as { port: number }).port}`,
      LIVE_SWARM_GATEWAY_URL: "https://gateway.fixture",
      LIVE_SWARM_POSTAGE_BATCH_ID: "22".repeat(32),
      LIVE_SWARM_FEED_PRIVATE_KEY: "11".repeat(32),
    })!;
    const liveTransport = createSwarmLiveTransport(community.db, community.media, swarm);
    const authority = async () => ({ config: configuration, ports: { ownerAuthorization, liveTransport } });
    const call = async (path: string, method = "GET", body?: BodyInit, headers: Record<string, string> = {}) => {
      try {
        return await communityLiveApi(
          new Request(context.origin + path, { method, headers, body }),
          { DB: community.db, MEDIA: community.media }, context,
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
    const setupKey = `live/${configuration.communityId}/setup/${setup.id}.json`;
    const storedObject = await community.media.get(setupKey);
    const storedSetup = JSON.parse(await storedObject!.text()) as { createdAtMs: number };
    storedSetup.createdAtMs -= 9_000;
    await community.media.put(setupKey, JSON.stringify(storedSetup));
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
    await community.dispose();
    bee.closeAllConnections();
    await new Promise<void>((resolve) => bee.close(() => resolve()));
  }
});

interface SwarmFixtureControls {
  readonly port: number;
  readonly requests: string[];
  readonly requestEvents: Array<Record<string, unknown>>;
  readonly feeds: Map<string, { payload: Buffer; index: number }>;
  setFailSoc(value: boolean): void;
  holdSoc(value: boolean): void;
  holdBzz(value: boolean): void;
  releaseBzz(count: number): void;
  loseBzzAck(name: string): void;
  dropHeldSoc(): void;
  acceptHeldSocAndLoseAck(): void;
  close(): Promise<void>;
}
async function startSwarmFixture(): Promise<SwarmFixtureControls> {
  const uploads = new Map<string, Buffer>(), socChunks = new Map<string, Buffer>(),
    feeds = new Map<string, { payload: Buffer; index: number }>(), requests: string[] = [],
    requestEvents: Array<Record<string, unknown>> = [];
  let failSoc = false, holdSoc = false, holdBzzUploads = false, loseAcceptedSoc = false;
  const held: Array<() => void> = [], heldBzz: Array<() => void> = [], lostBzzNames = new Set<string>();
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
        requestEvents.push({
          type: "request", atMs: Date.now(), method: request.method, path: url.pathname,
          name: url.searchParams.get("name") ?? undefined, bytes: body.byteLength,
        });
        if (request.method === "POST" && url.pathname === "/bzz") {
          if (holdBzzUploads) await new Promise<void>((resolve) => heldBzz.push(resolve));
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
          requestEvents.push({
            type: "public-fetch", atMs: Date.now(), method: request.method, path: url.pathname,
            reference, status: data ? 200 : 404, bytes: data?.byteLength ?? 0,
          });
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
          else send();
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
    setFailSoc(value) { failSoc = value; },
    holdSoc(value) { holdSoc = value; },
    holdBzz(value) {
      holdBzzUploads = value;
      if (!value) while (heldBzz.length) heldBzz.shift()!();
    },
    releaseBzz(count) {
      for (let index = 0; index < count && heldBzz.length; index++) heldBzz.shift()!();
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
      while (heldBzz.length) heldBzz.shift()!();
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
async function swarmServiceHarness(fixture: SwarmFixtureControls) {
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
  const ownerHeaders = {
    cookie: login.cookie.split(";")[0]!,
    "x-csrf-token": login.csrf,
    origin: context.origin,
  };
  const swarm = swarmConfiguration({
    LIVE_SWARM_NODE_URL: `http://127.0.0.1:${fixture.port}`,
    LIVE_SWARM_GATEWAY_URL: "https://gateway.fixture",
    LIVE_SWARM_POSTAGE_BATCH_ID: "22".repeat(32),
    LIVE_SWARM_FEED_PRIVATE_KEY: "11".repeat(32),
  })!;
  let liveTransport = createSwarmLiveTransport(community.db, community.media, swarm), transportEnabled = true;
  const authority = async () => ({ config: configuration, ports: { ownerAuthorization, liveTransport: transportEnabled ? liveTransport : undefined } });
  const call = async (path: string, method = "GET", body?: BodyInit, headers: Record<string, string> = {}) => {
    try {
      return await communityLiveApi(
        new Request(context.origin + path, { method, headers, body }),
        { DB: community.db, MEDIA: community.media }, context,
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
    const setupKey = `live/${configuration.communityId}/setup/${setup.id}.json`;
    const storedObject = await community.media.get(setupKey);
    const storedSetup = JSON.parse(await storedObject!.text()) as { createdAtMs: number };
    storedSetup.createdAtMs -= 9_000;
    await community.media.put(setupKey, JSON.stringify(storedSetup));
    return setup;
  };
  const startBroadcast = async (requestId: string) => {
    const setup = await createSetup(requestId);
    const started = await call(`/api/live/setup/${setup.id}/go-live`, "POST", undefined, ownerHeaders);
    assert.equal(started!.status, 201);
    return (await started!.json() as { broadcast: { id: string; postId: string } }).broadcast;
  };
  const upload = async (broadcast: { id: string }, path: string, body: string) => {
    const bytes = new TextEncoder().encode(body);
    const response = await call(`/api/live/broadcast/${broadcast.id}/file/${path}`, "PUT", bytes, {
      ...ownerHeaders, "content-type": "application/octet-stream", "content-length": String(bytes.byteLength),
    });
    assert.equal(response!.status, 201);
  };
  const end = async (broadcast: { id: string }) => call(
    `/api/live/broadcast/${broadcast.id}/end`, "POST", "{}",
    { ...ownerHeaders, "content-type": "application/json" },
  );
  return {
    community, configuration, swarm, call, createSetup, startBroadcast, upload, end, ownerHeaders,
    replaceTransport() {
      liveTransport.close();
      liveTransport = createSwarmLiveTransport(community.db, community.media, swarm);
    },
    closeTransport() {
      liveTransport.close();
    },
    setTransportEnabled(value: boolean) {
      transportEnabled = value;
    },
  };
}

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
    await harness.community.dispose();
    await fixture.close();
  }
});

test("one active broadcast is enforced and an empty unpublished start releases the community", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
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
    const directory = ".local/live-broadcast-product-20261128";
    await mkdir(directory, { recursive: true });
    await writeFile(`${directory}/live-scheduler-lease-recovery.json`, JSON.stringify({
      schema: "pirate.live-scheduler-lease-recovery/1",
      before,
      after,
      schedulerOwnedRecoveryMs: schedulerReturnedAtMs - schedulerStartedAtMs,
      nodeMediaRequests: fixture.requests.filter((row) => row === "POST /bzz").length,
      feedWrites,
      publicStatus: publicResponse!.status,
    }, null, 2));
  } finally {
    fixture.holdBzz(false);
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
    await harness.community.dispose();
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
    await harness.community.dispose();
    await fixture.close();
  }
});

test("enabling Swarm later preserves playback for a broadcast created in local storage mode", async () => {
  const fixture = await startSwarmFixture();
  const harness = await swarmServiceHarness(fixture);
  try {
    harness.setTransportEnabled(false);
    const broadcast = await harness.startBroadcast("fixture-live-local-preserved");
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
    await waitFor(() => fixture.requests.filter((row) => row === "POST /bzz").length >= 2, "initial media uploads did not reach the node fixture");
    fixture.releaseBzz(2);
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
  } finally {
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
    await harness.upload(broadcast, "live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n#EXTINF:1.0,\nsegment-2.m4s\n');
    await waitFor(async () => {
      const rows = (await harness.community.db.prepare(
        `SELECT path,status,attempts FROM live_swarm_publication_events
         WHERE community_id=? AND broadcast_id=? AND kind='media' ORDER BY sequence`,
      ).bind(harness.configuration.communityId, broadcast.id).all<Record<string, unknown>>()).results;
      return rows.length === 3 && rows.every((row) => row.status === "confirmed");
    }, "lost ordinary upload acknowledgement was not retried");
    const rows = (await harness.community.db.prepare(
      `SELECT path,status,attempts,reference,byte_length FROM live_swarm_publication_events
       WHERE community_id=? AND broadcast_id=? AND kind='media' ORDER BY sequence`,
    ).bind(harness.configuration.communityId, broadcast.id).all<Record<string, unknown>>()).results;
    const segmentOneRequests = fixture.requestEvents.filter((row) => row.type === "request" && row.method === "POST" && row.path === "/bzz" && row.name === "segment-1.m4s");
    const segmentTwoRequests = fixture.requestEvents.filter((row) => row.type === "request" && row.method === "POST" && row.path === "/bzz" && row.name === "segment-2.m4s");
    assert.equal(segmentOneRequests.length, 2);
    assert.equal(segmentTwoRequests.length, 1);
    assert.equal(segmentOneRequests[0]?.bytes, segmentOneRequests[1]?.bytes);
    assert.equal(rows.filter((row) => row.path === "segment-1.m4s").length, 1);
    assert.equal(rows.find((row) => row.path === "segment-2.m4s")?.attempts, 1);
    const directory = ".local/live-broadcast-product-20261128";
    await mkdir(directory, { recursive: true });
    await writeFile(`${directory}/live-upload-retry.json`, JSON.stringify({
      schema: "pirate.live-upload-retry/1",
      rows,
      segmentOneLogicalRows: rows.filter((row) => row.path === "segment-1.m4s").length,
      segmentOneRequestBytes: segmentOneRequests.map((row) => row.bytes),
      segmentTwoRequestBytes: segmentTwoRequests.map((row) => row.bytes),
      feedWrites: fixture.requests.filter((row) => row.startsWith("POST /soc/")).length,
    }, null, 2));
  } finally {
    await harness.community.dispose();
    await fixture.close();
  }
});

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
    await harness.community.dispose();
    await fixture.close();
  }
});
