import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare, type Request as MiniflareRequest } from "../harness/local-miniflare.ts";
import { keccak256, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { NativeGraph } from "../deploy/linux/full-native-config.ts";
import {
  applyWeb2LiveToGraph,
  validateWeb2LivePolicy,
  verifyWeb2LiveSecretCustody,
  type Web2LivePolicySelection,
} from "../deploy/linux/web2-live-release.ts";
import {
  LIVE_BROADCAST_VERSION,
  type LiveBroadcastView,
} from "../packages/community/live.ts";
import {
  createSwarmLiveTransport,
  inspectLiveConfiguration,
  swarmConfiguration,
} from "../services/community-live-swarm.ts";
import type { FirstSongRuntimeEnv } from "../services/first-song-runtime.ts";
import { communityRuntime } from "./community-runtime.ts";

const DESIGNATED_HOST_KEY = ("0x" + "31".repeat(32)) as Hex;
const FEED_PRIVATE_KEY = "11".repeat(32);
const POSTAGE_BATCH_ID = "22".repeat(32);
const PUBLISHER_PRIVATE_KEY = "0x" + "55".repeat(32);
const NODE_AUTH_TOKEN = "pirate-synthetic-node-bearer-token-01";

interface RecordedRequest {
  method: string;
  pathname: string;
  authorization: string | undefined;
}

function makeBaseGraph(dir: string, publisherKeyFile: string): NativeGraph {
  return {
    installationId: "inst-live-node-auth-unit",
    durableScope: "a".repeat(64),
    releaseRoot: "/opt/pirate/release",
    schemaPath: "/opt/pirate/release/workerd.capnp",
    stateRoots: {
      configuration: join(dir, "cfg"),
      database: join(dir, "db"),
      objects: join(dir, "obj"),
      jobs: join(dir, "jobs"),
      scheduler: join(dir, "sched"),
      readiness: join(dir, "ready"),
    },
    socket: "/run/user/1000/live-node-auth.sock",
    applicationBindings: [],
    actors: [],
    requiredRoles: [
      "application",
      "database",
      "objects",
      "jobs",
      "scheduler",
      "assets",
    ],
    queueConfiguration: { scope: "a".repeat(64) },
    maintenanceConfiguration: { scope: "a".repeat(64) },
    directoryRuntimeBinding: "{}",
    allowedOrigins: ["https://swarm-node.fixture.test"],
    secretBindings: [
      { name: "COMMUNITY_PUBLISHER_PRIVATE_KEY", path: publisherKeyFile },
    ],
    listenAddress: "127.0.0.1:8443",
    tls: { keyFile: "/etc/ssl/key.pem", certificateFile: "/etc/ssl/cert.pem" },
    migrationPlanFile: "/opt/pirate/release/migration-plan.json",
    probePlanFile: "/etc/pirate/probe.json",
    readbackKeyFile: "/etc/pirate/readback.key",
  };
}

function makeBroadcast(id: string): LiveBroadcastView {
  const now = Date.now();
  return {
    schema: LIVE_BROADCAST_VERSION,
    id,
    setupId: `setup-${id}`,
    communityId: "community-live-node-auth-fixture",
    accountId: "account-host-1",
    postId: `post-${id}`,
    slug: `live-${id}`,
    postPath: `/posts/live-${id}`,
    title: "Synthetic live node auth broadcast",
    state: "live",
    startedAtMs: now,
    replayUntilMs: now + 72 * 3600 * 1000,
    playlistPath: "live.m3u8",
    mediaTransport: "swarm",
    createdAtMs: now,
    updatedAtMs: now,
  };
}

function makeIndirectClosingPlaylist(): string {
  const padding = Array.from(
    { length: 64 },
    (_, index) =>
      `#EXT-X-FIXTURE-PAD-${String(index + 1).padStart(2, "0")}:${"p".repeat(56)}`,
  ).join("\n");
  return [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:2",
    padding,
    '#EXT-X-MAP:URI="init.m4s"',
    "#EXTINF:2.0,",
    "segment-1.m4s",
    "#EXT-X-ENDLIST",
    "",
  ].join("\n");
}

function createSyntheticSwarmServers(options: { expectedToken?: string }) {
  const uploads = new Map<string, Buffer>();
  const socChunks = new Map<string, Buffer>();
  const feeds = new Map<string, { payload: Buffer; index: number }>();
  const nodeRequests: RecordedRequest[] = [];
  const gatewayRequests: RecordedRequest[] = [];
  let redirectGetBzzTo: string | undefined;

  const nodeServer = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://bee-node.fixture");
      const body = Buffer.concat(chunks);
      const authorization = request.headers.authorization;
      nodeRequests.push({
        method: request.method ?? "GET",
        pathname: url.pathname,
        authorization,
      });

      if (
        options.expectedToken !== undefined &&
        authorization !== `Bearer ${options.expectedToken}`
      ) {
        response
          .writeHead(401, { "content-type": "application/json" })
          .end(JSON.stringify({ message: "unauthorized", code: 401 }));
        return;
      }

      if (request.method === "POST" && url.pathname === "/bzz") {
        const reference = createHash("sha256").update(body).digest("hex");
        uploads.set(reference, body);
        response
          .writeHead(201, { "content-type": "application/json" })
          .end(JSON.stringify({ reference }));
        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/bzz/")) {
        if (redirectGetBzzTo) {
          response
            .writeHead(302, {
              location: `${redirectGetBzzTo}${url.pathname}`,
            })
            .end();
          return;
        }
        const data = uploads.get(url.pathname.split("/")[2]!);
        response
          .writeHead(data ? 200 : 404, {
            "content-type": "application/octet-stream",
          })
          .end(data);
        return;
      }
      if (request.method === "POST" && url.pathname.startsWith("/soc/")) {
        const owner = url.pathname.split("/")[2]!;
        const identifier = url.pathname.split("/")[3]!;
        const signature = (url.searchParams.get("sig") ?? "").replace(
          /^0x/,
          "",
        );
        const prior = feeds.get(owner);
        const index = prior ? prior.index + 1 : 0;
        feeds.set(owner, { payload: body.subarray(8), index });
        if (
          /^[0-9a-fA-F]{64}$/.test(identifier) &&
          /^[0-9a-fA-F]{40}$/.test(owner) &&
          /^[0-9a-fA-F]{130}$/.test(signature)
        ) {
          const address = keccak256(`0x${identifier}${owner}` as Hex).slice(2);
          socChunks.set(
            address,
            Buffer.concat([
              Buffer.from(identifier, "hex"),
              Buffer.from(signature, "hex"),
              body,
            ]),
          );
        }
        response
          .writeHead(201, { "content-type": "application/json" })
          .end(
            JSON.stringify({
              reference: createHash("sha256").update(body).digest("hex"),
            }),
          );
        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/chunks/")) {
        const data = socChunks.get(url.pathname.split("/")[2]!);
        response
          .writeHead(data ? 200 : 404, {
            "content-type": "application/octet-stream",
          })
          .end(data);
        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/feeds/")) {
        const feed = feeds.get(url.pathname.split("/")[2]!);
        if (!feed) {
          response
            .writeHead(404, { "content-type": "application/json" })
            .end(JSON.stringify({ message: "not found", code: 404 }));
          return;
        }
        response
          .writeHead(200, {
            "content-type": "application/octet-stream",
            "swarm-feed-index": feed.index.toString(16).padStart(16, "0"),
            "swarm-feed-index-next": (feed.index + 1)
              .toString(16)
              .padStart(16, "0"),
          })
          .end(feed.payload);
        return;
      }
      response.writeHead(404).end();
    });
  });

  const gatewayServer = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://bee-gateway.fixture");
    gatewayRequests.push({
      method: request.method ?? "GET",
      pathname: url.pathname,
      authorization: request.headers.authorization,
    });
    if (request.method === "GET" && url.pathname.startsWith("/bzz/")) {
      const data = uploads.get(url.pathname.split("/")[2]!);
      response
        .writeHead(data ? 200 : 404, {
          "content-type": "application/octet-stream",
        })
        .end(data);
      return;
    }
    response.writeHead(404).end();
  });

  return {
    nodeServer,
    gatewayServer,
    nodeRequests,
    gatewayRequests,
    setRedirectGetBzzTo(targetUrl: string | undefined) {
      redirectGetBzzTo = targetUrl;
    },
    async listen() {
      await new Promise<void>((resolve) =>
        nodeServer.listen(0, "127.0.0.1", resolve),
      );
      await new Promise<void>((resolve) =>
        gatewayServer.listen(0, "127.0.0.1", resolve),
      );
      return {
        nodeUrl: `http://127.0.0.1:${(nodeServer.address() as { port: number }).port}`,
        gatewayUrl: `http://127.0.0.1:${(gatewayServer.address() as { port: number }).port}`,
      };
    },
    async close() {
      await new Promise<void>((resolve) => nodeServer.close(() => resolve()));
      await new Promise<void>((resolve) =>
        gatewayServer.close(() => resolve()),
      );
    },
  };
}

test("web2-live-release wires optional nodeAuthTokenFile only as a secret binding and enforces custody", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pw2-live-node-auth-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o700);

  const hostWallet = privateKeyToAccount(DESIGNATED_HOST_KEY).address;
  const feedKeyFile = join(dir, "live-feed.key");
  const publisherKeyFile = join(dir, "publisher.key");
  const nodeAuthTokenFile = join(dir, "live-node-auth.token");
  await writeFile(feedKeyFile, `${FEED_PRIVATE_KEY}\n`, { mode: 0o600 });
  await writeFile(publisherKeyFile, `${PUBLISHER_PRIVATE_KEY}\n`, {
    mode: 0o600,
  });
  await writeFile(nodeAuthTokenFile, `${NODE_AUTH_TOKEN}\n`, { mode: 0o600 });

  const baseGraph = makeBaseGraph(dir, publisherKeyFile);
  const policyWithoutAuth: Web2LivePolicySelection = {
    schema: "pirate.web2-live-policy/1",
    enabled: true,
    hostWallet,
    swarmNodeUrl: "https://swarm-node.fixture.test",
    swarmGatewayUrl: "https://swarm-gateway.fixture.test",
    postageBatchId: POSTAGE_BATCH_ID,
    feedKeyFile,
  };
  const policyWithAuth: Web2LivePolicySelection = {
    ...policyWithoutAuth,
    nodeAuthTokenFile,
  };

  // Backward compatibility when nodeAuthTokenFile is omitted.
  validateWeb2LivePolicy(policyWithoutAuth);
  const withoutAuth = applyWeb2LiveToGraph(baseGraph, policyWithoutAuth);
  assert.equal(withoutAuth.liveEnabled, true);
  assert.equal(
    withoutAuth.graph.secretBindings.some(
      (entry) => entry.name === "LIVE_SWARM_NODE_AUTH_TOKEN",
    ),
    false,
  );
  await verifyWeb2LiveSecretCustody(withoutAuth.graph);

  // Enabled policy with optional nodeAuthTokenFile wires ONLY into secretBindings.
  validateWeb2LivePolicy(policyWithAuth);
  const withAuth = applyWeb2LiveToGraph(baseGraph, policyWithAuth);
  assert.equal(withAuth.liveEnabled, true);
  assert.equal(
    withAuth.graph.applicationBindings.some(
      (entry) => entry.name === "LIVE_SWARM_NODE_AUTH_TOKEN",
    ),
    false,
  );
  assert.deepEqual(
    withAuth.graph.secretBindings.find(
      (entry) => entry.name === "LIVE_SWARM_NODE_AUTH_TOKEN",
    ),
    { name: "LIVE_SWARM_NODE_AUTH_TOKEN", path: nodeAuthTokenFile },
  );
  await verifyWeb2LiveSecretCustody(withAuth.graph);

  // Disabled policy refuses nodeAuthTokenFile.
  assert.throws(
    () =>
      validateWeb2LivePolicy({
        schema: "pirate.web2-live-policy/1",
        enabled: false,
        nodeAuthTokenFile,
      } as unknown as Web2LivePolicySelection),
    /web2_live_policy_unknown_field:nodeAuthTokenFile/,
  );

  // Inline secret literal fields are refused.
  for (const literalField of [
    "nodeAuthToken",
    "nodeAuth",
    "authorization",
    "authHeader",
  ]) {
    assert.throws(
      () =>
        validateWeb2LivePolicy({
          ...policyWithoutAuth,
          [literalField]: NODE_AUTH_TOKEN,
        } as unknown as Web2LivePolicySelection),
      /web2_live_policy_secret_literal_refused/,
    );
  }

  // Invalid nodeAuthTokenFile paths are refused.
  for (const badPath of [
    "",
    "relative/live-node-auth.token",
    "/tmp/../live-node-auth.token",
    "/tmp/live-node-auth\n.token",
  ]) {
    assert.throws(
      () =>
        validateWeb2LivePolicy({
          ...policyWithoutAuth,
          nodeAuthTokenFile: badPath,
        }),
      /web2_live_node_auth_token_file_invalid/,
    );
  }

  // Distinct path enforcement against feedKeyFile and existing secretBindings.
  assert.throws(
    () =>
      validateWeb2LivePolicy({
        ...policyWithoutAuth,
        nodeAuthTokenFile: feedKeyFile,
      }),
    /web2_live_secret_files_must_be_distinct/,
  );
  assert.throws(
    () =>
      applyWeb2LiveToGraph(baseGraph, {
        ...policyWithoutAuth,
        nodeAuthTokenFile: publisherKeyFile,
      }),
    /web2_live_secret_files_must_be_distinct/,
  );

  // Custody refuses LIVE_SWARM_NODE_AUTH_TOKEN in applicationBindings.
  await assert.rejects(
    () =>
      verifyWeb2LiveSecretCustody({
        ...withoutAuth.graph,
        applicationBindings: [
          ...withoutAuth.graph.applicationBindings,
          { name: "LIVE_SWARM_NODE_AUTH_TOKEN", text: NODE_AUTH_TOKEN },
        ],
      }),
    /web2_live_node_auth_must_be_secret_binding/,
  );

  // Custody refuses duplicate LIVE_SWARM_NODE_AUTH_TOKEN secretBindings.
  const secondTokenFile = join(dir, "live-node-auth-2.token");
  await writeFile(secondTokenFile, `${NODE_AUTH_TOKEN}\n`, { mode: 0o600 });
  await assert.rejects(
    () =>
      verifyWeb2LiveSecretCustody({
        ...withAuth.graph,
        secretBindings: [
          ...withAuth.graph.secretBindings,
          { name: "LIVE_SWARM_NODE_AUTH_TOKEN", path: secondTokenFile },
        ],
      }),
    /web2_live_duplicate_binding/,
  );

  // Custody refuses LIVE_SWARM_NODE_AUTH_TOKEN alone when required bindings are absent.
  await assert.rejects(
    () =>
      verifyWeb2LiveSecretCustody({
        ...baseGraph,
        secretBindings: [
          ...baseGraph.secretBindings,
          { name: "LIVE_SWARM_NODE_AUTH_TOKEN", path: nodeAuthTokenFile },
        ],
      }),
    /web2_live_configuration_incomplete:/,
  );

  // Custody refuses shared secret file path in graph.
  await assert.rejects(
    () =>
      verifyWeb2LiveSecretCustody({
        ...withoutAuth.graph,
        secretBindings: [
          ...withoutAuth.graph.secretBindings,
          { name: "LIVE_SWARM_NODE_AUTH_TOKEN", path: feedKeyFile },
        ],
      }),
    /web2_live_secret_files_must_be_distinct/,
  );

  // Custody refuses symlinked token file without echoing path or token bytes.
  const symlinkPath = join(dir, "canary-symlink-node-auth.token");
  await symlink(nodeAuthTokenFile, symlinkPath);
  const symlinkGraph = applyWeb2LiveToGraph(baseGraph, {
    ...policyWithoutAuth,
    nodeAuthTokenFile: symlinkPath,
  }).graph;
  await assert.rejects(
    () => verifyWeb2LiveSecretCustody(symlinkGraph),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /backend_file_not_canonical/);
      assert.doesNotMatch(error.message, /canary-symlink-node-auth/);
      assert.doesNotMatch(error.message, new RegExp(NODE_AUTH_TOKEN));
      return true;
    },
  );

  // Custody refuses world/group-readable token file (0644) without echoing path or bytes.
  const looseTokenFile = join(dir, "canary-loose-node-auth.token");
  await writeFile(looseTokenFile, `${NODE_AUTH_TOKEN}\n`, { mode: 0o644 });
  await chmod(looseTokenFile, 0o644);
  const looseGraph = applyWeb2LiveToGraph(baseGraph, {
    ...policyWithoutAuth,
    nodeAuthTokenFile: looseTokenFile,
  }).graph;
  await assert.rejects(
    () => verifyWeb2LiveSecretCustody(looseGraph),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /backend_private_file_required/);
      assert.doesNotMatch(error.message, /canary-loose-node-auth/);
      assert.doesNotMatch(error.message, new RegExp(NODE_AUTH_TOKEN));
      return true;
    },
  );

  // Custody refuses invalid token contents without echoing path or bytes.
  const invalidPayloads = [
    "",
    "\n",
    "bad token-canary-space\n",
    " leading-canary-space\n",
    "trailing-canary-space \n",
    "line-one-canary\nline-two-canary\n",
    "ctrl-\x07-canary\n",
    "nonascii-\u00e9-canary\n",
    `${"x".repeat(1025)}\n`,
  ];
  for (const [index, payload] of invalidPayloads.entries()) {
    const badFile = join(dir, `canary-bad-token-${index}.token`);
    await writeFile(badFile, payload, { mode: 0o600 });
    const badGraph = applyWeb2LiveToGraph(baseGraph, {
      ...policyWithoutAuth,
      nodeAuthTokenFile: badFile,
    }).graph;
    await assert.rejects(
      () => verifyWeb2LiveSecretCustody(badGraph),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /web2_live_node_auth_token_invalid/);
        assert.doesNotMatch(error.message, /canary/);
        return true;
      },
    );
  }

  // Exact 1024-byte single-line printable ASCII token with trailing newline succeeds.
  const maxTokenFile = join(dir, "max-node-auth.token");
  await writeFile(maxTokenFile, `${"t".repeat(1024)}\n`, { mode: 0o600 });
  const maxGraph = applyWeb2LiveToGraph(baseGraph, {
    ...policyWithoutAuth,
    nodeAuthTokenFile: maxTokenFile,
  }).graph;
  await verifyWeb2LiveSecretCustody(maxGraph);
});

test("inspectLiveConfiguration and swarmConfiguration validate optional LIVE_SWARM_NODE_AUTH_TOKEN without echoing value", () => {
  const hostWallet = privateKeyToAccount(DESIGNATED_HOST_KEY).address;
  const baseEnv: Pick<
    FirstSongRuntimeEnv,
    | "LIVE_SWARM_NODE_URL"
    | "LIVE_SWARM_GATEWAY_URL"
    | "LIVE_SWARM_POSTAGE_BATCH_ID"
    | "LIVE_SWARM_FEED_PRIVATE_KEY"
    | "LIVE_SWARM_NODE_AUTH_TOKEN"
  > & { LIVE_HOST_WALLET: string } = {
    LIVE_HOST_WALLET: hostWallet,
    LIVE_SWARM_NODE_URL: "https://swarm-node.fixture.test",
    LIVE_SWARM_GATEWAY_URL: "https://swarm-gateway.fixture.test",
    LIVE_SWARM_POSTAGE_BATCH_ID: POSTAGE_BATCH_ID,
    LIVE_SWARM_FEED_PRIVATE_KEY: FEED_PRIVATE_KEY,
  };

  // Missing token stays valid and omits nodeAuthToken.
  const withoutAuth = inspectLiveConfiguration(baseEnv);
  assert.equal(withoutAuth.status, "configured");
  assert.equal("nodeAuthToken" in withoutAuth.swarm, false);
  assert.equal(swarmConfiguration(baseEnv)?.nodeAuthToken, undefined);

  // Valid token with trailing CRLF/LF is trimmed and accepted.
  const withAuthEnv = {
    ...baseEnv,
    LIVE_SWARM_NODE_AUTH_TOKEN: `${NODE_AUTH_TOKEN}\r\n`,
  };
  const withAuth = inspectLiveConfiguration(withAuthEnv);
  assert.equal(withAuth.status, "configured");
  assert.equal(withAuth.swarm.nodeAuthToken, NODE_AUTH_TOKEN);
  assert.equal(swarmConfiguration(withAuthEnv)?.nodeAuthToken, NODE_AUTH_TOKEN);

  // Invalid values report LIVE_SWARM_NODE_AUTH_TOKEN in invalid[] without echoing value.
  const originalConsoleError = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    for (const badToken of [
      "   ",
      "\n",
      "bad token-canary-01",
      "line1-canary\nline2-canary",
      "ctrl-\x00-canary",
      "nonascii-\u00e9-canary",
      "k".repeat(1025),
    ]) {
      const env = { ...baseEnv, LIVE_SWARM_NODE_AUTH_TOKEN: badToken };
      const state = inspectLiveConfiguration(env);
      assert.equal(state.status, "incomplete");
      assert.equal(state.code, "live_configuration_invalid");
      assert.deepEqual(state.missing, []);
      assert.deepEqual(state.invalid, ["LIVE_SWARM_NODE_AUTH_TOKEN"]);
      assert.equal(swarmConfiguration(env), null);
    }
  } finally {
    console.error = originalConsoleError;
  }
  assert.ok(logged.length >= 1);
  for (const line of logged) {
    assert.doesNotMatch(line, /canary/);
    assert.doesNotMatch(line, /kkkkk/);
  }

  // Only LIVE_SWARM_NODE_AUTH_TOKEN set reports missing required keys.
  const tokenOnly = inspectLiveConfiguration({
    LIVE_SWARM_NODE_AUTH_TOKEN: NODE_AUTH_TOKEN,
  });
  assert.equal(tokenOnly.status, "incomplete");
  assert.equal(tokenOnly.code, "live_configuration_incomplete");
  assert.deepEqual(tokenOnly.missing, [
    "LIVE_HOST_WALLET",
    "LIVE_SWARM_NODE_URL",
    "LIVE_SWARM_GATEWAY_URL",
    "LIVE_SWARM_POSTAGE_BATCH_ID",
    "LIVE_SWARM_FEED_PRIVATE_KEY",
  ]);
  assert.deepEqual(tokenOnly.invalid, []);
});

test("workerd publishes a signed feed and reads a referenced playlist and media without following redirects", async t => {
  const servers = createSyntheticSwarmServers({ expectedToken: NODE_AUTH_TOKEN });
  const { nodeUrl } = await servers.listen();
  t.after(() => servers.close());
  const writer = "https://writer.invalid", gatewayUrl = "https://playback.invalid";
  const config = {
    nodeUrl: writer, gatewayUrl, postageBatchId: POSTAGE_BATCH_ID,
    feedPrivateKey: FEED_PRIVATE_KEY, nodeAuthToken: NODE_AUTH_TOKEN,
  };
  const { outputFiles } = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import { createSwarmLiveTransport } from "./services/community-live-swarm.ts";
        const broadcast = ${JSON.stringify(makeBroadcast("worker-wire"))};
        export default { async fetch(req, env) {
          const transport = createSwarmLiveTransport(env.DB, env.MEDIA, ${JSON.stringify(config)}, { recoverOnStart: false });
          try {
            const path = new URL(req.url).pathname;
            if (path === "/publish") {
              for (const [path, data] of Object.entries(await req.json())) {
                await transport.accept({
                  broadcast, path, bytes: new TextEncoder().encode(data),
                  contentType: path.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp4",
                });
              }
              await transport.drain(broadcast);
              return new Response(null, { status: 204 });
            }
            const data = path === "/playlist" ? await transport.readPlaylist(broadcast)
              : await transport.readMedia(broadcast, "segment-1.m4s");
            return new Response(data, { status: data ? 200 : 404 });
          } catch (e) { return new Response(e.message, { status: 503 }); }
          finally { transport.close(); }
        } };
      `,
    },
    bundle: true, write: false, platform: "browser", format: "esm", target: "es2024", external: ["node:*"],
  });
  const unexpected: string[] = [];
  const runtime = new Miniflare({
    modules: true, script: outputFiles[0]!.text,
    compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    d1Databases: ["DB"], r2Buckets: ["MEDIA"],
    outboundService: async (req: MiniflareRequest) => {
      const url = new URL(req.url);
      if (url.origin !== writer) {
        unexpected.push(url.origin);
        return new Response(null, { status: 403 });
      }
      return fetch(nodeUrl + url.pathname + url.search, {
        method: req.method, headers: Object.fromEntries(req.headers), redirect: "manual",
        body: req.method === "POST" ? await req.arrayBuffer() : undefined,
      });
    },
  });
  const community = await communityRuntime({ runtime });
  t.after(() => community.dispose());
  const call = (path: string, data?: Record<string, string>) => runtime.dispatchFetch(
    "https://local.invalid/" + path, data && { method: "POST", body: JSON.stringify(data) },
  );
  const published = await call("publish", {
    "init.m4s": "initialization", "segment-1.m4s": "first segment", "live.m3u8": makeIndirectClosingPlaylist(),
  });
  assert.equal(published.status, 204, await published.text());
  const [playlist, media] = await Promise.all([call("playlist"), call("media")]);
  const text = await playlist.text(), segment = await media.text();
  assert.deepEqual([playlist.status, media.status], [200, 200], text + " " + segment);
  assert.ok(text.includes(gatewayUrl + "/bzz/") && text.includes("#EXT-X-ENDLIST"));
  assert.ok(!text.includes(writer) && !text.includes(NODE_AUTH_TOKEN));
  assert.equal(segment, "first segment");
  assert.ok(servers.nodeRequests.some(r => r.method === "POST" && r.pathname.startsWith("/soc/")));
  assert.ok(servers.nodeRequests.some(r => r.method === "GET" && r.pathname.startsWith("/feeds/")));
  servers.setRedirectGetBzzTo("https://unexpected.invalid");
  for (const path of ["playlist", "media"]) {
    const response = await call(path);
    assert.equal(response.status, 503);
    assert.equal(await response.text(), "live_" + path + "_unavailable");
  }
  assert.ok(servers.nodeRequests.every(req => req.authorization === "Bearer " + NODE_AUTH_TOKEN));
  assert.deepEqual(unexpected, []);
});

test("createSwarmLiveTransport sends Bearer auth to every node endpoint and never to gateway or rewritten playlists", async () => {
  const servers = createSyntheticSwarmServers({
    expectedToken: NODE_AUTH_TOKEN,
  });
  const { nodeUrl, gatewayUrl } = await servers.listen();
  const community = await communityRuntime();
  let transport: ReturnType<typeof createSwarmLiveTransport> | undefined;
  let unauthTransport: ReturnType<typeof createSwarmLiveTransport> | undefined;
  try {
    const hostWallet = privateKeyToAccount(DESIGNATED_HOST_KEY).address;
    const configured = swarmConfiguration({
      LIVE_HOST_WALLET: hostWallet,
      LIVE_SWARM_NODE_URL: nodeUrl,
      LIVE_SWARM_GATEWAY_URL: gatewayUrl,
      LIVE_SWARM_POSTAGE_BATCH_ID: POSTAGE_BATCH_ID,
      LIVE_SWARM_FEED_PRIVATE_KEY: FEED_PRIVATE_KEY,
      LIVE_SWARM_NODE_AUTH_TOKEN: `${NODE_AUTH_TOKEN}\n`,
    });
    assert(configured, "expected valid swarm configuration");
    assert.equal(configured.nodeAuthToken, NODE_AUTH_TOKEN);

    // Direct transport rejects invalid token without echoing it.
    assert.throws(
      () =>
        createSwarmLiveTransport(
          community.db,
          community.media,
          { ...configured, nodeAuthToken: "bad token-canary" },
          { recoverOnStart: false },
        ),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /invalid_swarm_node_auth_token/);
        assert.doesNotMatch(error.message, /canary/);
        return true;
      },
    );

    transport = createSwarmLiveTransport(
      community.db,
      community.media,
      configured,
      { recoverOnStart: false },
    );

    const broadcast = makeBroadcast("auth-01");
    const initBytes = new TextEncoder().encode("synthetic-init-bytes");
    const segmentBytes = new TextEncoder().encode("synthetic-segment-1-bytes");
    const playlistText = makeIndirectClosingPlaylist();

    await transport.accept({
      broadcast,
      path: "init.m4s",
      bytes: initBytes,
      contentType: "video/mp4",
    });
    await transport.accept({
      broadcast,
      path: "segment-1.m4s",
      bytes: segmentBytes,
      contentType: "video/mp4",
    });
    await transport.accept({
      broadcast,
      path: "live.m3u8",
      bytes: new TextEncoder().encode(playlistText),
      contentType: "application/vnd.apple.mpegurl",
    });
    await transport.drain(broadcast);

    const playlistBytes = await transport.readPlaylist(broadcast);
    assert(playlistBytes, "expected indirect playlist readback");
    const rewrittenPlaylist = new TextDecoder().decode(playlistBytes);
    assert.ok(rewrittenPlaylist.includes(`${gatewayUrl}/bzz/`));
    assert.ok(!rewrittenPlaylist.includes(nodeUrl));
    assert.ok(!rewrittenPlaylist.includes(NODE_AUTH_TOKEN));
    assert.ok(!rewrittenPlaylist.includes("Bearer"));
    assert.ok(!rewrittenPlaylist.includes("Authorization"));

    const proxiedMedia = await transport.readMedia(broadcast, "segment-1.m4s");
    assert(proxiedMedia, "expected proxied media readback");
    assert.equal(
      new TextDecoder().decode(proxiedMedia),
      "synthetic-segment-1-bytes",
    );

    // Finalize exercises GET /chunks/* for exact-index SOC verification plus indirect playlist readback.
    await transport.finalize(broadcast);

    const expectedHeader = `Bearer ${NODE_AUTH_TOKEN}`;
    assert.ok(servers.nodeRequests.length > 0);
    for (const req of servers.nodeRequests) {
      assert.equal(
        req.authorization,
        expectedHeader,
        `expected Bearer auth on ${req.method} ${req.pathname}`,
      );
    }

    const journal = await transport.journal!(broadcast);
    const segmentRef = journal.events.find(
      (event) => event.kind === "media" && event.path === "segment-1.m4s",
    )?.reference;
    const playlistRef = journal.events.find(
      (event) => event.kind === "playlist" && event.status === "confirmed",
    )?.reference;
    assert(segmentRef, "expected confirmed media reference");
    assert(playlistRef, "expected confirmed indirect playlist reference");

    assert.ok(
      servers.nodeRequests.some(
        (req) => req.method === "POST" && req.pathname === "/bzz",
      ),
      "expected authenticated POST /bzz",
    );
    assert.ok(
      servers.nodeRequests.some(
        (req) => req.method === "POST" && req.pathname.startsWith("/soc/"),
      ),
      "expected authenticated POST /soc/*",
    );
    assert.ok(
      servers.nodeRequests.some(
        (req) => req.method === "GET" && req.pathname.startsWith("/feeds/"),
      ),
      "expected authenticated GET /feeds/*",
    );
    assert.ok(
      servers.nodeRequests.some(
        (req) => req.method === "GET" && req.pathname.startsWith("/chunks/"),
      ),
      "expected authenticated GET /chunks/*",
    );
    assert.ok(
      servers.nodeRequests.some(
        (req) =>
          req.method === "GET" && req.pathname === `/bzz/${playlistRef}/`,
      ),
      "expected authenticated indirect playlist GET /bzz/*",
    );
    assert.ok(
      servers.nodeRequests.some(
        (req) => req.method === "GET" && req.pathname === `/bzz/${segmentRef}/`,
      ),
      "expected authenticated readMedia GET /bzz/*",
    );

    // Separate gateway server never receives any request or Authorization header from transport.
    assert.equal(servers.gatewayRequests.length, 0);

    // Public viewer fetch of a rewritten gateway URL works with no Authorization header.
    const gatewaySegmentUrl = rewrittenPlaylist
      .split(/\r?\n/)
      .find((line) => line.startsWith(`${gatewayUrl}/bzz/`));
    assert(gatewaySegmentUrl, "expected rewritten gateway segment URL");
    const viewerResponse = await fetch(gatewaySegmentUrl);
    assert.equal(viewerResponse.status, 200);
    assert.equal(await viewerResponse.text(), "synthetic-segment-1-bytes");
    assert.equal(servers.gatewayRequests.length, 1);
    assert.equal(servers.gatewayRequests[0]!.authorization, undefined);

    // Negative control: transport without nodeAuthToken fails against an auth-requiring node.
    unauthTransport = createSwarmLiveTransport(
      community.db,
      community.media,
      {
        nodeUrl,
        gatewayUrl,
        postageBatchId: POSTAGE_BATCH_ID,
        feedPrivateKey: FEED_PRIVATE_KEY,
      },
      { recoverOnStart: false },
    );
    await assert.rejects(
      () => unauthTransport!.readMedia(broadcast, "segment-1.m4s"),
      /live_media_unavailable/,
    );
  } finally {
    transport?.close();
    unauthTransport?.close();
    await community.dispose();
    await servers.close();
  }
});

test("createSwarmLiveTransport omits Authorization header when nodeAuthToken is not configured", async () => {
  const servers = createSyntheticSwarmServers({});
  const { nodeUrl, gatewayUrl } = await servers.listen();
  const community = await communityRuntime();
  let transport: ReturnType<typeof createSwarmLiveTransport> | undefined;
  try {
    transport = createSwarmLiveTransport(
      community.db,
      community.media,
      {
        nodeUrl,
        gatewayUrl,
        postageBatchId: POSTAGE_BATCH_ID,
        feedPrivateKey: FEED_PRIVATE_KEY,
      },
      { recoverOnStart: false },
    );
    const broadcast = makeBroadcast("no-auth-01");
    await transport.accept({
      broadcast,
      path: "init.m4s",
      bytes: new TextEncoder().encode("init-no-auth"),
      contentType: "video/mp4",
    });
    await transport.accept({
      broadcast,
      path: "segment-1.m4s",
      bytes: new TextEncoder().encode("seg-no-auth"),
      contentType: "video/mp4",
    });
    await transport.accept({
      broadcast,
      path: "live.m3u8",
      bytes: new TextEncoder().encode(
        '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2.0,\nsegment-1.m4s\n#EXT-X-ENDLIST\n',
      ),
      contentType: "application/vnd.apple.mpegurl",
    });
    await transport.drain(broadcast);
    const media = await transport.readMedia(broadcast, "segment-1.m4s");
    assert(media);
    assert.equal(new TextDecoder().decode(media), "seg-no-auth");
    assert.ok(servers.nodeRequests.length > 0);
    for (const req of servers.nodeRequests) {
      assert.equal(req.authorization, undefined);
    }
    assert.equal(servers.gatewayRequests.length, 0);
  } finally {
    transport?.close();
    await community.dispose();
    await servers.close();
  }
});

test("createSwarmLiveTransport refuses node 302 redirects on indirect readPlaylist and readMedia without leaking Authorization", async () => {
  const servers = createSyntheticSwarmServers({
    expectedToken: NODE_AUTH_TOKEN,
  });
  const redirectTargetRequests: RecordedRequest[] = [];
  const redirectTarget = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://redirect-target.fixture");
    redirectTargetRequests.push({
      method: request.method ?? "GET",
      pathname: url.pathname,
      authorization: request.headers.authorization,
    });
    response.writeHead(200, { "content-type": "application/octet-stream" }).end("redirected");
  });
  await new Promise<void>((resolve) =>
    redirectTarget.listen(0, "127.0.0.1", resolve),
  );
  const redirectTargetUrl = `http://127.0.0.1:${(redirectTarget.address() as { port: number }).port}`;
  const { nodeUrl, gatewayUrl } = await servers.listen();
  const community = await communityRuntime();
  let transport: ReturnType<typeof createSwarmLiveTransport> | undefined;
  try {
    transport = createSwarmLiveTransport(
      community.db,
      community.media,
      {
        nodeUrl,
        gatewayUrl,
        postageBatchId: POSTAGE_BATCH_ID,
        feedPrivateKey: FEED_PRIVATE_KEY,
        nodeAuthToken: NODE_AUTH_TOKEN,
      },
      { recoverOnStart: false },
    );
    const broadcast = makeBroadcast("redirect-01");
    await transport.accept({
      broadcast,
      path: "init.m4s",
      bytes: new TextEncoder().encode("redirect-init-bytes"),
      contentType: "video/mp4",
    });
    await transport.accept({
      broadcast,
      path: "segment-1.m4s",
      bytes: new TextEncoder().encode("redirect-segment-1-bytes"),
      contentType: "video/mp4",
    });
    await transport.accept({
      broadcast,
      path: "live.m3u8",
      bytes: new TextEncoder().encode(makeIndirectClosingPlaylist()),
      contentType: "application/vnd.apple.mpegurl",
    });
    await transport.drain(broadcast);

    const journal = await transport.journal!(broadcast);
    const segmentRef = journal.events.find(
      (event) => event.kind === "media" && event.path === "segment-1.m4s",
    )?.reference;
    const playlistRef = journal.events.find(
      (event) => event.kind === "playlist" && event.status === "confirmed",
    )?.reference;
    assert(segmentRef, "expected confirmed media reference");
    assert(playlistRef, "expected confirmed indirect playlist reference");

    servers.setRedirectGetBzzTo(redirectTargetUrl);

    await assert.rejects(
      () => transport!.readPlaylist(broadcast),
      /live_playlist_unavailable/,
    );
    await assert.rejects(
      () => transport!.readMedia(broadcast, "segment-1.m4s"),
      /live_media_unavailable/,
    );

    assert.equal(redirectTargetRequests.length, 0);
    assert.ok(
      servers.nodeRequests.some(
        (req) =>
          req.method === "GET" &&
          req.pathname === `/bzz/${playlistRef}/` &&
          req.authorization === `Bearer ${NODE_AUTH_TOKEN}`,
      ),
      "expected indirect playlist GET /bzz/* to hit redirecting node",
    );
    assert.ok(
      servers.nodeRequests.some(
        (req) =>
          req.method === "GET" &&
          req.pathname === `/bzz/${segmentRef}/` &&
          req.authorization === `Bearer ${NODE_AUTH_TOKEN}`,
      ),
      "expected readMedia GET /bzz/* to hit redirecting node",
    );
  } finally {
    transport?.close();
    await community.dispose();
    await servers.close();
    await new Promise<void>((resolve) =>
      redirectTarget.close(() => resolve()),
    );
  }
});
