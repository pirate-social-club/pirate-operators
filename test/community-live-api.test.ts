// Authenticated owner authority and anonymous public readback for the local
// live service. D1, R2, cookies, CSRF and owner-message cryptography are real;
// funding progression and media publication remain local fixtures.
import test from "node:test";
import http from "node:http";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { CommunityError, hashJson } from "../packages/community/common.ts";
import { validateConfig } from "../packages/community/config-manifest.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { communityLiveApi } from "../services/community-live.ts";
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
    const mediaBytes = new TextEncoder().encode("fixture-cmaf-segment");
    const upload = await call(
      `/api/live/broadcast/${startedBody.broadcast.id}/file/segment-1.m4s`,
      "PUT",
      mediaBytes,
      {
        ...ownerHeaders,
        "content-type": "application/octet-stream",
        "content-length": String(mediaBytes.byteLength),
      },
    );
    assert.equal(upload!.status, 201);
    const publicLive = await call(`/api/public/live/${startedBody.broadcast.postId}`);
    assert.equal(publicLive!.status, 200);
    assert.equal(
      (await publicLive!.json() as { broadcast: { state: string } }).broadcast.state,
      "live",
    );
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
  } finally {
    await community.dispose();
  }
});

test("Swarm transport publishes ordered immutable media and serves the feed playlist through the same post", async () => {
  const uploads = new Map<string, Buffer>(), feeds = new Map<string, { payload: Buffer; index: number }>(), requests: string[] = [];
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
        const owner = url.pathname.split("/")[2]!, prior = feeds.get(owner), index = prior ? prior.index + 1 : 0;
        feeds.set(owner, { payload: body.subarray(8), index });
        response.writeHead(201, { "content-type": "application/json" })
          .end(JSON.stringify({ reference: createHash("sha256").update(body).digest("hex") }));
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
    const liveTransport = createSwarmLiveTransport(community.media, swarm);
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
    await upload("init.m4s", "fixture-init");
    await upload("segment-1.m4s", "fixture-segment");
    await upload("live.m3u8", '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n#EXT-X-ENDLIST\n');
    const ended = await call(`/api/live/broadcast/${broadcast.id}/end`, "POST", "{}", jsonHeaders);
    assert.equal(ended!.status, 200);
    const endedBody = await ended!.json() as { broadcast: { publication?: Record<string, number | string> } };
    assert.equal(endedBody.broadcast.publication?.mode, "swarm");
    assert.equal(endedBody.broadcast.publication?.confirmedFiles, 2);
    assert.equal(endedBody.broadcast.publication?.confirmedPlaylistUpdates, 1);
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
