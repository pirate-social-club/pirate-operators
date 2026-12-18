import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { keccak256, type Hex } from "viem";
import type { NativeGraph } from "../deploy/linux/full-native-config.ts";
import {
  inspectInstalledLiveReadiness,
  inspectSwarmNodeAndPostage,
  verifyLiveBroadcastReadback,
} from "../deploy/linux/web2-live-preflight.ts";
import { parseLivePreflightCliArgs } from "../deploy/linux/web2-live-preflight-cli.ts";
import { CommunityError } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { LIVE_BROADCAST_VERSION, type LiveBroadcastView } from "../packages/community/live.ts";
import { communityLiveApi } from "../services/community-live.ts";
import { createSwarmLiveTransport, swarmConfiguration } from "../services/community-live-swarm.ts";
import { communityRuntime } from "./community-runtime.ts";

const CLI_PATH = fileURLToPath(new URL("../deploy/linux/web2-live-preflight-cli.ts", import.meta.url));
const SYNTHETIC_FEED_KEY = "11".repeat(32);
const SYNTHETIC_BATCH_ID = "22".repeat(32);
const SYNTHETIC_POST_ID = "0x" + "33".repeat(32);
const SYNTHETIC_WALLET = "0x" + "44".repeat(20);
const SYNTHETIC_SCOPE = "55".repeat(32);
const SYNTHETIC_AUTH_TOKEN = "synthetic-bee-bearer-token-value";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "web2-live-preflight-")));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withHttpServer<T>(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}

function makeNativeGraph(
  dir: string,
  feedKeyFile: string,
  options: {
    includeLive?: boolean;
    allowedOrigins?: string[];
    intervalSeconds?: number;
    migrationPlanFile?: string;
  } = {},
): NativeGraph {
  const includeLive = options.includeLive !== false;
  return {
    installationId: "inst-live-preflight-test",
    durableScope: SYNTHETIC_SCOPE,
    releaseRoot: dir,
    schemaPath: join(dir, "schema.sql"),
    stateRoots: { database: dir, objects: dir, jobs: dir, scheduler: dir },
    socket: join(dir, "control.sock"),
    applicationBindings: includeLive
      ? [
          { name: "LIVE_HOST_WALLET", text: SYNTHETIC_WALLET },
          { name: "LIVE_SWARM_NODE_URL", text: "https://bee.live.example" },
          { name: "LIVE_SWARM_GATEWAY_URL", text: "https://gateway.live.example" },
          { name: "LIVE_SWARM_POSTAGE_BATCH_ID", text: SYNTHETIC_BATCH_ID },
        ]
      : [],
    actors: [],
    requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
    queueConfiguration: { scope: SYNTHETIC_SCOPE },
    maintenanceConfiguration: {
      scope: SYNTHETIC_SCOPE,
      name: "default",
      intervalSeconds: options.intervalSeconds ?? 30,
      retryDelaySeconds: 10,
      leaseMs: 60_000,
    },
    directoryRuntimeBinding: "https://directory.live.example",
    allowedOrigins: options.allowedOrigins ?? ["https://bee.live.example"],
    secretBindings: includeLive ? [{ name: "LIVE_SWARM_FEED_PRIVATE_KEY", path: feedKeyFile }] : [],
    listenAddress: "127.0.0.1:8443",
    tls: { keyFile: join(dir, "tls.key"), certificateFile: join(dir, "tls.crt") },
    migrationPlanFile: options.migrationPlanFile ?? join(dir, "migration-plan.json"),
    probePlanFile: join(dir, "probe-plan.json"),
    readbackKeyFile: join(dir, "readback.key"),
  };
}

test("inspectInstalledLiveReadiness passes for 0029_live.sql and 0025-0027 without leaking paths or secrets", async () => {
  await withTempDir(async (dir) => {
    const keyFile = join(dir, "live-feed.key");
    const graphFile = join(dir, "native-graph.json");
    const migrationFile = join(dir, "migration-plan.json");
    const releaseFile = join(dir, "release.json");

    await writeFile(keyFile, SYNTHETIC_FEED_KEY + "\n", { mode: 0o600 });
    await chmod(keyFile, 0o600);
    await writeFile(
      migrationFile,
      JSON.stringify({
        migrations: [
          { name: "0028_study_grader_v5.sql", sha256: "aa".repeat(32) },
          { name: "0029_live.sql", sha256: "bb".repeat(32) },
        ],
      }),
    );
    await writeFile(graphFile, JSON.stringify(makeNativeGraph(dir, keyFile, { intervalSeconds: 30 })));

    const report = await inspectInstalledLiveReadiness({ graphFile });
    assert.equal(report.ok, true);
    assert.equal(report.liveConfigured, true);
    assert.equal(report.allowedOriginsIncludesSwarmNode, true);
    assert.equal(report.secretCustodyVerified, true);
    assert.equal(report.maintenance.intervalSeconds, 30);
    assert.equal(report.maintenance.worstCaseGraceExpirySeconds, 70);
    assert.equal(report.migrations.ok, true);
    assert.equal(report.migrations.mode, "0029_live.sql");
    const text = JSON.stringify(report);
    assert(!text.includes(SYNTHETIC_FEED_KEY), "report must not echo feed key bytes");
    assert(!text.includes(dir), "report must not echo private file paths");

    await writeFile(
      releaseFile,
      JSON.stringify({
        files: {
          "sql/0025_live_swarm_publication.sql": "a",
          "sql/0026_live_broadcast_admission.sql": "b",
          "sql/0027_live_ingest_identity.sql": "c",
        },
      }),
    );
    const legacyReport = await inspectInstalledLiveReadiness({
      graphFile,
      releaseManifestFile: releaseFile,
    });
    assert.equal(legacyReport.ok, true);
    assert.equal(legacyReport.migrations.mode, "0025-0027");
  });
});

test("inspectInstalledLiveReadiness fails closed on 0644 key, symlink key, missing origin, slow maintenance, and missing migrations", async () => {
  await withTempDir(async (dir) => {
    const keyFile = join(dir, "live-feed.key");
    const symlinkKey = join(dir, "live-feed-link.key");
    const graphFile = join(dir, "native-graph.json");
    const migrationFile = join(dir, "migration-plan.json");

    await writeFile(keyFile, SYNTHETIC_FEED_KEY + "\n", { mode: 0o644 });
    await chmod(keyFile, 0o644);
    await writeFile(
      migrationFile,
      JSON.stringify({
        migrations: [
          { name: "0028_study_grader_v5.sql", sha256: "aa".repeat(32) },
          { name: "0029_live.sql", sha256: "bb".repeat(32) },
        ],
      }),
    );
    await writeFile(graphFile, JSON.stringify(makeNativeGraph(dir, keyFile)));

    const badMode = await inspectInstalledLiveReadiness({ graphFile });
    assert.equal(badMode.ok, false);
    assert.equal(badMode.secretCustodyVerified, false);
    assert(!JSON.stringify(badMode).includes(SYNTHETIC_FEED_KEY));
    assert(!JSON.stringify(badMode).includes(dir));

    await chmod(keyFile, 0o600);
    await symlink(keyFile, symlinkKey);
    await writeFile(graphFile, JSON.stringify(makeNativeGraph(dir, symlinkKey)));
    const symlinkReport = await inspectInstalledLiveReadiness({ graphFile });
    assert.equal(symlinkReport.ok, false);
    assert.equal(symlinkReport.secretCustodyVerified, false);

    await writeFile(
      graphFile,
      JSON.stringify(makeNativeGraph(dir, keyFile, { allowedOrigins: [], intervalSeconds: 90 })),
    );
    const badOriginAndMaintenance = await inspectInstalledLiveReadiness({ graphFile });
    assert.equal(badOriginAndMaintenance.ok, false);
    assert.equal(badOriginAndMaintenance.allowedOriginsIncludesSwarmNode, false);
    assert.equal(badOriginAndMaintenance.maintenance.worstCaseGraceExpirySeconds, 130);
    assert.equal(
      badOriginAndMaintenance.checks.find((c) => c.name === "maintenance_interval")?.code,
      "maintenance_interval_too_high",
    );

    await writeFile(migrationFile, JSON.stringify({ migrations: [{ name: "0028_study_grader_v5.sql" }] }));
    await writeFile(graphFile, JSON.stringify(makeNativeGraph(dir, keyFile)));
    const missingMig = await inspectInstalledLiveReadiness({ graphFile });
    assert.equal(missingMig.ok, false);
    assert.equal(missingMig.migrations.ok, false);

    await writeFile(graphFile, JSON.stringify(makeNativeGraph(dir, keyFile, { includeLive: false })));
    const noLive = await inspectInstalledLiveReadiness({ graphFile });
    assert.equal(noLive.ok, false);
    assert.equal(noLive.liveConfigured, false);
  });
});

test("inspectSwarmNodeAndPostage enforces HTTPS, node-only auth, 0600 token custody, and postage thresholds", async () => {
  await withTempDir(async (dir) => {
    const tokenFile = join(dir, "bee-auth.token");
    const symlinkToken = join(dir, "bee-auth-link.token");
    await writeFile(tokenFile, SYNTHETIC_AUTH_TOKEN + "\n", { mode: 0o600 });
    await chmod(tokenFile, 0o600);
    await symlink(tokenFile, symlinkToken);

    const healthyStamp = {
      batchID: SYNTHETIC_BATCH_ID,
      usable: true,
      exists: true,
      depth: 22,
      batchTTL: 700_000,
      bucketDepth: 16,
      utilization: 29,
      utilizationRatio: 0.453125,
    };
    let stampPayload: Record<string, unknown> = healthyStamp;
    let peersPayload: Record<string, unknown> = { peers: [{ address: "peer-1" }, { address: "peer-2" }] };
    const seenAuthHeaders: Array<string | undefined> = [];

    await withHttpServer(
      (req, res) => {
        seenAuthHeaders.push(req.headers.authorization);
        res.setHeader("content-type", "application/json");
        if (req.url === "/health") {
          res.end(JSON.stringify({ status: "ok" }));
        } else if (req.url === "/peers") {
          res.end(JSON.stringify(peersPayload));
        } else if (req.url === `/stamps/${SYNTHETIC_BATCH_ID}`) {
          res.end(JSON.stringify(stampPayload));
        } else {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: "not_found" }));
        }
      },
      async (beeUrl) => {
        const rejectedHttp = await inspectSwarmNodeAndPostage({
          nodeUrl: beeUrl,
          postageBatchId: SYNTHETIC_BATCH_ID,
        });
        assert.equal(rejectedHttp.ok, false);
        assert.equal(rejectedHttp.checks.find((c) => c.name === "swarm_node_url")?.code, "swarm_node_url_invalid");

        const rejectedRemoteHttp = await inspectSwarmNodeAndPostage({
          nodeUrl: "http://bee.remote.example",
          postageBatchId: SYNTHETIC_BATCH_ID,
          allowLoopbackHttpForTest: true,
        });
        assert.equal(rejectedRemoteHttp.ok, false);

        const passReport = await inspectSwarmNodeAndPostage({
          nodeUrl: beeUrl,
          gatewayUrl: "https://gateway.live.example",
          postageBatchId: SYNTHETIC_BATCH_ID,
          authTokenFile: tokenFile,
          allowLoopbackHttpForTest: true,
        });
        assert.equal(passReport.ok, true);
        assert.equal(passReport.peerCount, 2);
        assert.equal(passReport.postage.usable, true);
        assert.equal(passReport.postage.depth, 22);
        assert.equal(passReport.postage.utilization, 0.453125);
        assert.deepEqual(passReport.postage.thresholds, {
          minDepth: 21, minTtlSeconds: 604_800, maxUtilization: 0.9,
        });
        assert.equal("authHeaderSentToNodeOnly" in passReport, false);
        assert.deepEqual(seenAuthHeaders, [
          `Bearer ${SYNTHETIC_AUTH_TOKEN}`,
          `Bearer ${SYNTHETIC_AUTH_TOKEN}`,
          `Bearer ${SYNTHETIC_AUTH_TOKEN}`,
        ]);
        const serialized = JSON.stringify(passReport);
        assert(!serialized.includes(SYNTHETIC_AUTH_TOKEN));
        assert(!serialized.includes(dir));

        await chmod(tokenFile, 0o644);
        const badModeToken = await inspectSwarmNodeAndPostage({
          nodeUrl: beeUrl,
          postageBatchId: SYNTHETIC_BATCH_ID,
          authTokenFile: tokenFile,
          allowLoopbackHttpForTest: true,
        });
        assert.equal(badModeToken.ok, false);
        assert(!JSON.stringify(badModeToken).includes(SYNTHETIC_AUTH_TOKEN));
        await chmod(tokenFile, 0o600);

        const symlinkTokenRes = await inspectSwarmNodeAndPostage({
          nodeUrl: beeUrl,
          postageBatchId: SYNTHETIC_BATCH_ID,
          authTokenFile: symlinkToken,
          allowLoopbackHttpForTest: true,
        });
        assert.equal(symlinkTokenRes.ok, false);

        // Exercise the same HTTP check with Bee v2.8.5 count and ratio pairs.
        const probe = async (fields: Record<string, unknown>, maxUtilization = 0.9) => {
          stampPayload = { ...healthyStamp, ...fields };
          return inspectSwarmNodeAndPostage({
            nodeUrl: beeUrl, postageBatchId: SYNTHETIC_BATCH_ID, maxUtilization,
            authTokenFile: tokenFile, allowLoopbackHttpForTest: true,
          });
        };
        assert.equal((await probe({ utilization: 0, utilizationRatio: 0 }, 0)).ok, true);
        assert.equal((await probe({ utilization: 1, utilizationRatio: 0.015625 })).ok, true);
        assert.equal((await probe({ utilization: 57, utilizationRatio: 0.890625 })).ok, true);
        assert.equal((await probe({}, 0.453125)).ok, true);
        assert.equal((await probe({}, 0.45)).ok, false);
        const high = await probe({ utilization: 58, utilizationRatio: 0.90625 });
        assert.equal(high.ok, false);
        assert.equal(high.postage.utilization, 0.90625);
        assert.equal(high.checks.find(c => c.name === "stamp_utilization")?.code, "stamp_utilization_too_high");

        for (const fields of [
          // Historical fractional fixtures were not Bee counts, even in [0, 1].
          ...[0.45, 0.5, 0.95].map(utilization => ({ utilization, utilizationRatio: undefined, bucketDepth: undefined })),
          { utilization: 0.5, utilizationRatio: 0.0078125 },
          { utilization: undefined }, { utilization: "29" }, { utilization: -1 },
          { utilization: 65, utilizationRatio: 1.015625 },
          { utilizationRatio: undefined }, { utilizationRatio: null }, { utilizationRatio: "0.453125" },
          { utilizationRatio: -1 }, { utilizationRatio: 1.1 }, { utilizationRatio: 0.45312499999999994 },
          { utilization: 64, utilizationRatio: 0 }, { utilization: 0, utilizationRatio: 0.5 },
          { bucketDepth: undefined }, { bucketDepth: "16" }, { bucketDepth: 16.5 },
          { bucketDepth: -1 }, { bucketDepth: 22, utilization: 0, utilizationRatio: 0 },
          { bucketDepth: 23, utilization: 0, utilizationRatio: 0 },
          { bucketDepth: 0, utilization: 0, utilizationRatio: 0 },
          { depth: 40, bucketDepth: 33, utilization: 0, utilizationRatio: 0 },
          { depth: 48, bucketDepth: 16, utilization: 0, utilizationRatio: 0 },
          { depth: 22.5 }, { depth: 256, utilization: 0, utilizationRatio: 0 },
          { bucketUpperBound: 32 },
        ]) {
          const invalid = await probe(fields);
          assert.equal(invalid.ok, false, JSON.stringify(fields));
          assert.equal(invalid.postage.utilization, null);
          assert.equal(invalid.checks.find(c => c.name === "stamp_utilization")?.code, "stamp_utilization_invalid");
        }
        for (const batchID of [undefined, "bad", "33".repeat(32)]) {
          assert.equal((await probe({ batchID })).ok, false);
        }
        assert.equal((await probe({ batchTTL: 604_800.5 })).ok, false);
        assert.equal((await probe({ batchTTL: 604_799 })).ok, false);
        assert.equal((await probe({}, 1.01)).ok, false);

        stampPayload = { ...healthyStamp, usable: false, exists: false, depth: 20, batchTTL: 1000,
          utilization: 15, utilizationRatio: 0.9375 };
        peersPayload = { peers: [] };
        const failStamp = await inspectSwarmNodeAndPostage({
          nodeUrl: beeUrl,
          postageBatchId: SYNTHETIC_BATCH_ID,
          authorizationHeader: `Bearer ${SYNTHETIC_AUTH_TOKEN}`,
          allowLoopbackHttpForTest: true,
        });
        assert.equal(failStamp.ok, false);
        for (const name of ["swarm_peers", "stamp_usable", "stamp_exists", "stamp_depth", "stamp_ttl", "stamp_utilization"]) {
          assert.equal(failStamp.checks.find((c) => c.name === name)?.ok, false, `expected ${name} to fail`);
        }
      },
    );
  });
});

test("verifyLiveBroadcastReadback verifies live, ended, expired, anonymous headers, and public JSON hygiene", async () => {
  const seenPublicHeaders: Array<{ auth?: string; cookie?: string }> = [];
  const seenGatewayHeaders: Array<{ auth?: string; cookie?: string }> = [];
  let gatewayRequests = 0;
  let gatewayMissingSeg = false;

  await withHttpServer(
    (req, res) => {
      gatewayRequests += 1;
      seenGatewayHeaders.push({ auth: req.headers.authorization, cookie: req.headers.cookie });
      if (gatewayMissingSeg && req.url?.includes("seg-2.m4s")) {
        res.statusCode = 404;
        res.end("missing");
        return;
      }
      res.setHeader("content-type", "video/iso.segment");
      res.end(Buffer.from("synthetic-segment-bytes"));
    },
    async (gatewayUrl) => {
      let mode: "live" | "ended" | "expired" | "leak" = "live";
      await withHttpServer(
        (req, res) => {
          seenPublicHeaders.push({ auth: req.headers.authorization, cookie: req.headers.cookie });
          if (req.url === `/api/public/live/${SYNTHETIC_POST_ID}`) {
            res.setHeader("content-type", "application/json");
            const broadcast: Record<string, unknown> = {
              postId: SYNTHETIC_POST_ID,
              state: mode === "live" || mode === "leak" ? "live" : "ended",
              title: "Synthetic Broadcast",
            };
            if (mode === "leak") broadcast.hostCapture = { id: "cap-1", lastAtMs: 123 };
            res.end(JSON.stringify({ broadcast }));
          } else if (req.url === `/api/public/live/${SYNTHETIC_POST_ID}/live.m3u8`) {
            if (mode === "expired") {
              res.statusCode = 410;
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify({ error: "live_replay_expired" }));
              return;
            }
            const lines = [
              "#EXTM3U",
              "#EXT-X-VERSION:7",
              `#EXT-X-MAP:URI="${gatewayUrl}/bzz/init.m4s"`,
              "#EXTINF:2.0,",
              `${gatewayUrl}/bzz/seg-1.m4s`,
              "#EXTINF:2.0,",
              `${gatewayUrl}/bzz/seg-2.m4s`,
              ...(mode === "ended" ? ["#EXT-X-ENDLIST"] : []),
            ];
            res.setHeader("content-type", "application/vnd.apple.mpegurl");
            res.end(lines.join("\n") + "\n");
          } else {
            res.statusCode = 404;
            res.end("not_found");
          }
        },
        async (publicBaseUrl) => {
          const liveA = await verifyLiveBroadcastReadback({
            publicBaseUrl,
            gatewayUrl,
            postId: SYNTHETIC_POST_ID,
            expectedState: "live",
            allowLoopbackHttpForTest: true,
          });
          const liveB = await verifyLiveBroadcastReadback({
            publicBaseUrl,
            gatewayUrl,
            postId: SYNTHETIC_POST_ID,
            expectedState: "live",
            allowLoopbackHttpForTest: true,
          });
          assert.equal(liveA.ok, true);
          assert.equal(liveA.endlistPresent, false);
          assert.equal(liveA.segmentsVerified, 3);
          assert.equal(liveA.publicJsonClean, true);
          assert.equal("anonymousHeadersEnforced" in liveA, false);
          assert.equal(JSON.stringify(liveA), JSON.stringify(liveB), "verification artifact must be deterministic");

          mode = "ended";
          const endedOk = await verifyLiveBroadcastReadback({
            publicBaseUrl,
            gatewayUrl,
            postId: SYNTHETIC_POST_ID,
            expectedState: "ended",
            allowLoopbackHttpForTest: true,
          });
          assert.equal(endedOk.ok, true);
          assert.equal(endedOk.endlistPresent, true);

          const endedMismatch = await verifyLiveBroadcastReadback({
            publicBaseUrl,
            gatewayUrl,
            postId: SYNTHETIC_POST_ID,
            expectedState: "live",
            allowLoopbackHttpForTest: true,
          });
          assert.equal(endedMismatch.ok, false);

          mode = "expired";
          const beforeExpiredGw = gatewayRequests;
          const expiredOk = await verifyLiveBroadcastReadback({
            publicBaseUrl,
            gatewayUrl,
            postId: SYNTHETIC_POST_ID,
            expectedState: "expired",
            allowLoopbackHttpForTest: true,
          });
          assert.equal(expiredOk.ok, true);
          assert.equal(gatewayRequests, beforeExpiredGw, "expired check must not fetch segments");

          mode = "leak";
          const leaked = await verifyLiveBroadcastReadback({
            publicBaseUrl,
            gatewayUrl,
            postId: SYNTHETIC_POST_ID,
            expectedState: "live",
            allowLoopbackHttpForTest: true,
          });
          assert.equal(leaked.ok, false);
          assert.equal(leaked.publicJsonClean, false);

          mode = "live";
          gatewayMissingSeg = true;
          const missingSeg = await verifyLiveBroadcastReadback({
            publicBaseUrl,
            gatewayUrl,
            postId: SYNTHETIC_POST_ID,
            expectedState: "live",
            allowLoopbackHttpForTest: true,
          });
          assert.equal(missingSeg.ok, false);
          assert.equal(missingSeg.checks.find((c) => c.name === "gateway_segments")?.ok, false);

          for (const h of [...seenPublicHeaders, ...seenGatewayHeaders]) {
            assert.equal(h.auth, undefined, "anonymous readback must never send Authorization");
            assert.equal(h.cookie, undefined, "anonymous readback must never send Cookie");
          }
        },
      );
    },
  );
});

test("verifyLiveBroadcastReadback rejects protocol-relative HLS URI escaping gatewayUrl.origin without fetching it", async () => {
  let foreignHits = 0;
  await withHttpServer(
    (_req, res) => {
      foreignHits += 1;
      res.setHeader("content-type", "video/iso.segment");
      res.end(Buffer.from("foreign-bytes"));
    },
    async (foreignUrl) => {
      const foreignHostPort = new URL(foreignUrl).host;
      await withHttpServer(
        (_req, res) => {
          res.setHeader("content-type", "video/iso.segment");
          res.end(Buffer.from("gateway-bytes"));
        },
        async (gatewayUrl) => {
          await withHttpServer(
            (req, res) => {
              if (req.url === `/api/public/live/${SYNTHETIC_POST_ID}`) {
                res.setHeader("content-type", "application/json");
                res.end(JSON.stringify({ broadcast: { postId: SYNTHETIC_POST_ID, state: "live" } }));
              } else if (req.url === `/api/public/live/${SYNTHETIC_POST_ID}/live.m3u8`) {
                res.setHeader("content-type", "application/vnd.apple.mpegurl");
                res.end(
                  [
                    "#EXTM3U",
                    `#EXT-X-MAP:URI="${gatewayUrl}/bzz/init.m4s"`,
                    "#EXTINF:2.0,",
                    `${gatewayUrl}/bzz/seg-1.m4s`,
                    "#EXTINF:2.0,",
                    `//${foreignHostPort}/bzz/seg-2.m4s`,
                  ].join("\n") + "\n",
                );
              } else {
                res.statusCode = 404;
                res.end("not_found");
              }
            },
            async (publicBaseUrl) => {
              const report = await verifyLiveBroadcastReadback({
                publicBaseUrl,
                gatewayUrl,
                postId: SYNTHETIC_POST_ID,
                expectedState: "live",
                allowLoopbackHttpForTest: true,
              });
              assert.equal(report.ok, false);
              assert.equal(report.checks.find((c) => c.name === "gateway_segments")?.ok, false);
              assert.equal(foreignHits, 0, "protocol-relative off-origin URI must never be fetched");
            },
          );
        },
      );
    },
  );
});

test("verifyLiveBroadcastReadback pins real communityLiveApi and createSwarmLiveTransport playlist output with and without a separate gateway", async (t) => {
  const LOCAL_COMMUNITY_ID = ("0x" + "66".repeat(32)) as Hex;
  const SWARM_COMMUNITY_ID = ("0x" + "99".repeat(32)) as Hex;
  const LOCAL_POST_ID = ("0x" + "77".repeat(32)) as Hex;
  const SWARM_POST_ID = ("0x" + "88".repeat(32)) as Hex;
  const INIT_BYTES = new TextEncoder().encode("real-product-init-bytes");
  const SEG1_BYTES = new TextEncoder().encode("real-product-segment-1-bytes");
  const PLAYLIST_TEXT = '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n';
  const expectedInitRef = createHash("sha256").update(INIT_BYTES).digest("hex");
  const expectedSeg1Ref = createHash("sha256").update(SEG1_BYTES).digest("hex");

  const uploads = new Map<string, Buffer>();
  const socChunks = new Map<string, Buffer>();
  const feeds = new Map<string, { payload: Buffer; index: number }>();
  const fetchedPublicSegments: string[] = [];
  const fetchedGatewaySegments: string[] = [];

  const community = await communityRuntime();
  let transport: ReturnType<typeof createSwarmLiveTransport> | undefined;
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    transport?.close();
    await community.dispose();
  };
  t.after(cleanup);

  await withHttpServer(
    (req, res) => {
      const url = new URL(req.url ?? "/", "http://gateway.fixture");
      if (req.method === "GET" && url.pathname.startsWith("/bzz/")) {
        const ref = url.pathname.split("/")[2]!;
        const data = uploads.get(ref);
        if (data) {
          fetchedGatewaySegments.push(url.pathname);
          res.setHeader("content-type", "video/iso.segment");
          res.end(data);
          return;
        }
      }
      res.statusCode = 404;
      res.end("not_found");
    },
    async (gatewayUrl) => {
      await withHttpServer(
        (req, res) => {
          const chunks: Buffer[] = [];
          req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
          req.on("end", () => {
            const url = new URL(req.url ?? "/", "http://bee-node.fixture");
            const body = Buffer.concat(chunks);
            if (req.method === "POST" && url.pathname === "/bzz") {
              const reference = createHash("sha256").update(body).digest("hex");
              uploads.set(reference, body);
              res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ reference }));
              return;
            }
            if (req.method === "GET" && url.pathname.startsWith("/bzz/")) {
              const data = uploads.get(url.pathname.split("/")[2]!);
              res.writeHead(data ? 200 : 404, { "content-type": "application/octet-stream" }).end(data);
              return;
            }
            if (req.method === "POST" && url.pathname.startsWith("/soc/")) {
              const owner = url.pathname.split("/")[2]!;
              const identifier = url.pathname.split("/")[3]!;
              const signature = (url.searchParams.get("sig") ?? "").replace(/^0x/, "");
              const prior = feeds.get(owner);
              const index = prior ? prior.index + 1 : 0;
              feeds.set(owner, { payload: body.subarray(8), index });
              if (/^[0-9a-fA-F]{64}$/.test(identifier) && /^[0-9a-fA-F]{40}$/.test(owner) && /^[0-9a-fA-F]{130}$/.test(signature)) {
                const address = keccak256(`0x${identifier}${owner}` as Hex).slice(2);
                socChunks.set(address, Buffer.concat([Buffer.from(identifier, "hex"), Buffer.from(signature, "hex"), body]));
              }
              res.writeHead(201, { "content-type": "application/json" }).end(
                JSON.stringify({ reference: createHash("sha256").update(body).digest("hex") }),
              );
              return;
            }
            if (req.method === "GET" && url.pathname.startsWith("/chunks/")) {
              const data = socChunks.get(url.pathname.split("/")[2]!);
              res.writeHead(data ? 200 : 404, { "content-type": "application/octet-stream" }).end(data);
              return;
            }
            if (req.method === "GET" && url.pathname.startsWith("/feeds/")) {
              const feed = feeds.get(url.pathname.split("/")[2]!);
              if (!feed) { res.writeHead(404).end(); return; }
              res.writeHead(200, {
                "content-type": "application/octet-stream",
                "swarm-feed-index": feed.index.toString(16).padStart(16, "0"),
                "swarm-feed-index-next": (feed.index + 1).toString(16).padStart(16, "0"),
              }).end(feed.payload);
              return;
            }
            res.writeHead(404).end();
          });
        },
        async (nodeUrl) => {
          const swarmCfg = swarmConfiguration(
            {
              LIVE_HOST_WALLET: SYNTHETIC_WALLET,
              LIVE_SWARM_NODE_URL: nodeUrl,
              LIVE_SWARM_GATEWAY_URL: gatewayUrl,
              LIVE_SWARM_POSTAGE_BATCH_ID: SYNTHETIC_BATCH_ID,
              LIVE_SWARM_FEED_PRIVATE_KEY: SYNTHETIC_FEED_KEY,
            },
            { allowLoopbackHttp: true },
          );
          assert(swarmCfg, "expected valid Swarm transport configuration");
          transport = createSwarmLiveTransport(community.db, community.media, swarmCfg, { recoverOnStart: false });

          const now = Date.now();
          const insertBroadcast = async (broadcast: LiveBroadcastView) => {
            await community.db.prepare(
              `INSERT INTO live_broadcasts
               (community_id,broadcast_id,setup_id,account_id,author_id,post_id,slug,admission_state,broadcast_json,revision,admitted_at_ms,created_at_ms,updated_at_ms)
               VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?)`,
            ).bind(
              broadcast.communityId, broadcast.id, broadcast.setupId, broadcast.accountId, null,
              broadcast.postId, broadcast.slug, "live", JSON.stringify(broadcast),
              broadcast.startedAtMs, broadcast.createdAtMs, broadcast.updatedAtMs,
            ).run();
          };

          const localBroadcast: LiveBroadcastView = {
            schema: LIVE_BROADCAST_VERSION,
            id: "11111111-1111-4111-8111-111111111111",
            setupId: "22222222-2222-4222-8222-222222222222",
            communityId: LOCAL_COMMUNITY_ID,
            accountId: "account-host-1",
            postId: LOCAL_POST_ID,
            slug: "live-local-product",
            postPath: "/posts/live-local-product",
            title: "Real local-service broadcast",
            state: "live",
            startedAtMs: now,
            replayUntilMs: now + 72 * 3600 * 1000,
            playlistPath: "live.m3u8",
            mediaTransport: "local-service",
            createdAtMs: now,
            updatedAtMs: now,
          };
          await community.media.put(`live/${LOCAL_COMMUNITY_ID}/broadcast/${localBroadcast.id}/media/init.m4s`, INIT_BYTES);
          await community.media.put(`live/${LOCAL_COMMUNITY_ID}/broadcast/${localBroadcast.id}/media/segment-1.m4s`, SEG1_BYTES);
          await community.media.put(`live/${LOCAL_COMMUNITY_ID}/broadcast/${localBroadcast.id}/media/live.m3u8`, PLAYLIST_TEXT);
          await insertBroadcast(localBroadcast);

          const swarmBroadcast: LiveBroadcastView = {
            schema: LIVE_BROADCAST_VERSION,
            id: "33333333-3333-4333-8333-333333333333",
            setupId: "44444444-4444-4444-8444-444444444444",
            communityId: SWARM_COMMUNITY_ID,
            accountId: "account-host-1",
            postId: SWARM_POST_ID,
            slug: "live-swarm-product",
            postPath: "/posts/live-swarm-product",
            title: "Real Swarm broadcast",
            state: "live",
            startedAtMs: now,
            replayUntilMs: now + 72 * 3600 * 1000,
            playlistPath: "live.m3u8",
            mediaTransport: "swarm",
            createdAtMs: now,
            updatedAtMs: now,
          };
          await insertBroadcast(swarmBroadcast);
          await transport.accept({ broadcast: swarmBroadcast, path: "init.m4s", bytes: INIT_BYTES, contentType: "video/mp4" });
          await transport.accept({ broadcast: swarmBroadcast, path: "segment-1.m4s", bytes: SEG1_BYTES, contentType: "video/mp4" });
          await transport.accept({
            broadcast: swarmBroadcast,
            path: "live.m3u8",
            bytes: new TextEncoder().encode(PLAYLIST_TEXT),
            contentType: "application/vnd.apple.mpegurl",
          });
          await transport.drain(swarmBroadcast);

          let publicOrigin = "";
          await withHttpServer(
            (req, res) => {
              const pathname = new URL(req.url ?? "/", publicOrigin).pathname;
              if (pathname.endsWith(".m4s")) fetchedPublicSegments.push(pathname);
              void (async () => {
                try {
                  const apiRes = await communityLiveApi(
                    new Request(`${publicOrigin}${pathname}`, { method: req.method ?? "GET" }),
                    { DB: community.db, MEDIA: community.media },
                    { communityId: pathname.includes(SWARM_POST_ID) ? SWARM_COMMUNITY_ID : LOCAL_COMMUNITY_ID, origin: publicOrigin },
                    (body, status = 200) => Response.json(body, { status }),
                    async () => ({ config: {} as CommunityConfig, ports: { liveTransport: transport, allowLocalDiskFixture: true } }),
                  );
                  if (!apiRes) { res.writeHead(404).end("not_found"); return; }
                  const outHeaders: Record<string, string> = {};
                  apiRes.headers.forEach((v, k) => { outHeaders[k] = v; });
                  res.writeHead(apiRes.status, outHeaders).end(Buffer.from(await apiRes.arrayBuffer()));
                } catch (err) {
                  if (err instanceof CommunityError) {
                    res.writeHead(err.status, { "content-type": "application/json" }).end(JSON.stringify({ error: err.code }));
                  } else {
                    res.writeHead(500).end("internal_error");
                  }
                }
              })();
            },
            async (publicBaseUrl) => {
              publicOrigin = publicBaseUrl;

              // 1. Real local-service relative playlist without separate gatewayUrl: resolves against playlistUrl on publicBaseUrl.
              const relNoGw = await verifyLiveBroadcastReadback({
                publicBaseUrl,
                postId: LOCAL_POST_ID,
                expectedState: "live",
                allowLoopbackHttpForTest: true,
              });
              assert.equal(relNoGw.ok, true);
              assert.equal(relNoGw.segmentsVerified, 2);
              assert.equal(relNoGw.publicJsonClean, true);
              assert.deepEqual(fetchedPublicSegments, [
                `/api/public/live/${LOCAL_POST_ID}/init.m4s`,
                `/api/public/live/${LOCAL_POST_ID}/segment-1.m4s`,
              ]);
              assert.equal(fetchedGatewaySegments.length, 0);

              // 2. Real local-service relative playlist with separate gatewayUrl: resolves against playlistUrl (publicBaseUrl) and fails gateway pinning.
              const pubBefore = fetchedPublicSegments.length;
              const relWithGw = await verifyLiveBroadcastReadback({
                publicBaseUrl,
                gatewayUrl,
                postId: LOCAL_POST_ID,
                expectedState: "live",
                allowLoopbackHttpForTest: true,
              });
              assert.equal(relWithGw.ok, false);
              assert.equal(relWithGw.checks.find((c) => c.name === "gateway_segments")?.ok, false);
              assert.equal(fetchedGatewaySegments.length, 0, "relative playlist URIs must not be rewritten onto gatewayUrl");
              assert.equal(fetchedPublicSegments.length, pubBefore, "off-gateway relative URIs must not be fetched");

              // 3. Real Swarm-rewritten absolute playlist with separate gatewayUrl: matches gatewayUrl.origin and fetches real /bzz/<ref>/.
              const absWithGw = await verifyLiveBroadcastReadback({
                publicBaseUrl,
                gatewayUrl,
                postId: SWARM_POST_ID,
                expectedState: "live",
                allowLoopbackHttpForTest: true,
              });
              assert.equal(absWithGw.ok, true);
              assert.equal(absWithGw.segmentsVerified, 2);
              assert.equal(absWithGw.publicJsonClean, true);
              assert.deepEqual(fetchedGatewaySegments, [`/bzz/${expectedInitRef}/`, `/bzz/${expectedSeg1Ref}/`]);

              // 4. Real Swarm-rewritten absolute playlist without separate gatewayUrl: fetches real absolute /bzz/<ref>/ URIs directly.
              const gwBefore = fetchedGatewaySegments.length;
              const absNoGw = await verifyLiveBroadcastReadback({
                publicBaseUrl,
                postId: SWARM_POST_ID,
                expectedState: "live",
                allowLoopbackHttpForTest: true,
              });
              assert.equal(absNoGw.ok, true);
              assert.equal(absNoGw.segmentsVerified, 2);
              assert.equal(absNoGw.publicJsonClean, true);
              assert.equal(fetchedGatewaySegments.length, gwBefore + 2);
            },
          );
        },
      );
    },
  );
  await cleanup();
});

test("CLI enforces modes, exit codes, 0600 O_EXCL|O_NOFOLLOW --output, and zero secret/path echoes", async () => {
  assert.throws(() => parseLivePreflightCliArgs(["--mode", "unknown"]), /invalid_cli_arguments/);
  assert.throws(() => parseLivePreflightCliArgs(["--mode", "install-check", "--node-url", "https://a.example"]), /invalid_cli_arguments/);

  await withTempDir(async (dir) => {
    const keyFile = join(dir, "live-feed.key");
    const graphFile = join(dir, "native-graph.json");
    const migrationFile = join(dir, "migration-plan.json");
    const outFile = join(dir, "report.json");
    const symlinkOut = join(dir, "report-link.json");

    await writeFile(keyFile, SYNTHETIC_FEED_KEY + "\n", { mode: 0o600 });
    await chmod(keyFile, 0o600);
    await writeFile(
      migrationFile,
      JSON.stringify({
        migrations: [
          { name: "0028_study_grader_v5.sql", sha256: "aa".repeat(32) },
          { name: "0029_live.sql", sha256: "bb".repeat(32) },
        ],
      }),
    );
    await writeFile(graphFile, JSON.stringify(makeNativeGraph(dir, keyFile)));

    const runCli = (args: string[]): Promise<{ status: number; stdout: string; stderr: string }> =>
      new Promise((resolveRun) => {
        execFile(
          process.execPath,
          [CLI_PATH, ...args],
          { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
          (err, stdout, stderr) => {
            const status =
              err && typeof err.code === "number" ? err.code : err ? 1 : 0;
            resolveRun({ status, stdout: String(stdout), stderr: String(stderr) });
          },
        );
      });

    const okRun = await runCli(["--mode", "install-check", "--graph", graphFile, "--output", outFile]);
    assert.equal(okRun.status, 0);
    assert.equal(JSON.parse(okRun.stdout).ok, true);
    assert(!okRun.stdout.includes(SYNTHETIC_FEED_KEY));
    assert(!okRun.stdout.includes(dir));
    const stat = await lstat(outFile);
    assert.equal(stat.mode & 0o777, 0o600);
    assert.equal(await readFile(outFile, "utf8"), okRun.stdout);

    const existingOutRun = await runCli(["--mode", "install-check", "--graph", graphFile, "--output", outFile]);
    assert.equal(existingOutRun.status, 1, "O_EXCL must refuse existing --output file");

    await symlink(join(dir, "target.json"), symlinkOut);
    const symlinkOutRun = await runCli(["--mode", "install-check", "--graph", graphFile, "--output", symlinkOut]);
    assert.equal(symlinkOutRun.status, 1, "O_NOFOLLOW must refuse symlink --output");

    const invalidFlagRun = await runCli(["--mode", "swarm-check", "--bogus"]);
    assert.equal(invalidFlagRun.status, 1);
    assert.equal(JSON.parse(invalidFlagRun.stdout).code, "invalid_cli_arguments");

    await chmod(keyFile, 0o644);
    const failCheckRun = await runCli(["--mode", "install-check", "--graph", graphFile]);
    assert.equal(failCheckRun.status, 1);
    assert.equal(JSON.parse(failCheckRun.stdout).ok, false);
    assert(!failCheckRun.stdout.includes(SYNTHETIC_FEED_KEY));
    assert(!failCheckRun.stdout.includes(dir));

    await withHttpServer(
      (req, res) => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/health") res.end(JSON.stringify({ status: "ok" }));
        else if (req.url === "/peers") res.end(JSON.stringify({ peers: [{ address: "p1" }] }));
        else if (req.url === `/stamps/${SYNTHETIC_BATCH_ID}`) {
          res.end(JSON.stringify({
            batchID: SYNTHETIC_BATCH_ID, usable: true, exists: true, depth: 21, batchTTL: 604_800,
            bucketDepth: 16, bucketUpperBound: 32, utilization: 16, utilizationRatio: 0.5,
          }));
        } else if (req.url === `/api/public/live/${SYNTHETIC_POST_ID}`) {
          res.end(JSON.stringify({ broadcast: { postId: SYNTHETIC_POST_ID, state: "ended" } }));
        } else if (req.url === `/api/public/live/${SYNTHETIC_POST_ID}/live.m3u8`) {
          res.statusCode = 410;
          res.end(JSON.stringify({ error: "live_replay_expired" }));
        } else {
          res.statusCode = 404;
          res.end("{}");
        }
      },
      async (serverUrl) => {
        const swarmOk = await runCli([
          "--mode", "swarm-check",
          "--node-url", serverUrl,
          "--postage-batch-id", SYNTHETIC_BATCH_ID,
          "--allow-loopback-http-for-test",
        ]);
        assert.equal(swarmOk.status, 0);
        assert.equal(JSON.parse(swarmOk.stdout).ok, true);
        assert.equal(JSON.parse(swarmOk.stdout).postage.utilization, 0.5);

        const readbackOk = await runCli([
          "--mode", "readback-check",
          "--public-url", serverUrl,
          "--post-id", SYNTHETIC_POST_ID,
          "--expected-state", "expired",
          "--allow-loopback-http-for-test",
        ]);
        assert.equal(readbackOk.status, 0);
        assert.equal(JSON.parse(readbackOk.stdout).ok, true);

        const readbackFail = await runCli([
          "--mode", "readback-check",
          "--public-url", serverUrl,
          "--post-id", SYNTHETIC_POST_ID,
          "--expected-state", "live",
          "--allow-loopback-http-for-test",
        ]);
        assert.equal(readbackFail.status, 1);
        assert.equal(JSON.parse(readbackFail.stdout).ok, false);
      },
    );
  });
});
